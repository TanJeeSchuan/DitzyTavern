import { setTimeout as delay } from "node:timers/promises";
import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { boxRecordSchema, boxReference, type BoxId } from "../../shared/contract/box";
import { automaticStatus, type BoxCatchUp, type DelegateRead } from "../../shared/contract/box-digest";
import type { ConversationWriteChange } from "../../shared/contract/conversation-write-change";
import {
	readParticipants,
	readConversationData,
	readConversationSummaryFromConnection,
	readSelectedPassages,
	readSelectedVariantIdsFromConnection,
	readChatVariants,
	runConversationReadTransaction,
} from "../conversation";
import { sha256 } from "../hash";
import { DecisionModelError } from "../decision-model";
import { ModelClientGenerationError } from "../model-client";
import type { TransientFailure } from "../model-client/errors";
import type { ModelFetch } from "../model-client/types";
import { resolveBoxDecision } from "./decision-settings";
import {
	clearAutomaticRecord,
	effectiveRecord,
	readBoxFold,
	readRecordSlots,
	variantSeed,
	slotStatus,
	writeAutomaticRecord,
	writeDigestError,
} from "./records";
import { otherBoxTags } from "../../shared/contract/box";
import { delegateRequest } from "../../shared/delegate-request";
import { runDelegateAgent } from "./delegate";
import { readEffectiveBoxDelegateSettings, resolveBoxDelegate } from "./delegate-settings";
import { withBoxOperations, boxAt, chatBox, chatBoxes, type LoadedBox } from "./registry";
import { boxServices } from "./services";
import { isHostChatKey, readBoxLifecycles, readBoxSetups, type BoxLifecycles } from "./setup";
import { boxSeed } from "./seed";
import { readBoxWindow, type HostWindowRead } from "./window";
import { announceChange } from "../database/changes";
import { settledWithin } from "./settled";

// @approved
//  The host digest queue (ADR-0050). Selected passages are digested in the
// background, each Box's as many at once as it asks for and its provider
// bears; Generations never wait for them. Each
// Variant and Box has at most one current job, and only the current job's
// result lands: a newer job replaces it and aborts it. A catch-up run queues
// one Box's selected Variants without a record behind live work and reports
// its progress to the Box's window. A digest that meets a transient failure of
// its model or Decision Model is tried again a few times, holding no worker
// while it waits. Any other failed digest writes its error to the record slot;
// live work skips text that already failed, and a catch-up run retries it. A delegating Box's tagged passages run its delegate in the
// same queue, under the same landing rules, one at a time per Chat and Box in
// passage order, so each sees the record of every earlier passage that ran.
// Jobs live in memory: work lost on restart is picked up when the passage is
// next selected, resolved or edited, or by another catch-up run.

interface CatchUpRun {
	readonly key: string;
	readonly total: number;
	/** @approved The run's jobs still current and unsettled; leaving twice is harmless. */
	readonly members: Set<DigestJob>;
	failed: number;
}

interface DigestJob {
	readonly kind: JobKind;
	readonly key: string;
	readonly conversationId: number;
	readonly messageId: number;
	/** @approved The Message's position, which orders a Chat and Box's delegate jobs. */
	readonly position: number;
	readonly variantId: number;
	readonly box: BoxId;
	/** @approved The Box instance the job writes its record for, and the version it digests with, read when it was queued. */
	readonly instance: string;
	readonly version: string | undefined;
	readonly source: string;
	readonly catchUp: CatchUpRun | null;
	readonly controller: AbortController;
	/** Attempts that ended in a transient failure and were tried again. */
	retries: number;
	/** Where this attempt falls among all the attempts the queue has started. */
	started: number;
}

interface DigestQueue {
	readonly fetch: ModelFetch | undefined;
	/** @approved How long a delegate's `delegate.apply` may take before its run fails, and an abort that ends that wait when the queue stops. */
	readonly applyMs: number;
	readonly stopping: AbortController;
	/** @approved Tells open windows a catch-up run moved: no row records its start, progress or end. */
	readonly announce: () => void;
	/** @approved The current job of each Variant and Box; a job whose result may land is the one held here. */
	readonly current: Map<string, DigestJob>;
	/** @approved FIFO queues of job references; a reference no longer current is skipped. Live work drains first. */
	readonly live: DigestJob[];
	readonly catchUp: DigestJob[];
	readonly catchUps: Map<string, CatchUpRun>;
	/** @approved Running requests, an aborted one included until it settles. */
	readonly workers: Set<Promise<void>>;
	/** @approved The jobs those workers run, so a Chat and Box's next delegate job waits for the one running. */
	readonly running: Set<DigestJob>;
	/** Digests waiting out a transient failure. Each is still current, so it can be dropped, but holds no worker. */
	readonly backingOff: Map<DigestJob, TransientFailure>;
	/** The Boxes a rate limit slowed, until they are back at the number they ask for. */
	readonly slowed: Map<BoxId, SlowedBox>;
	/** How many attempts the queue has started. */
	started: number;
	/** Resolves after `ms`, or rejects once `signal` aborts. */
	readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
	stopped: boolean;
}

// A digest that meets a transient failure is tried again after 5, 10, 20 and
// 40 s, each up to half as long again so jobs that failed together spread
// out: past a per-minute rate limit in all. A longer `Retry-After` replaces
// the wait; one past the limit fails the digest instead of parking it.
const MAX_RETRIES = 4;
const RETRY_BASE_MS = 5_000;
const RETRY_AFTER_LIMIT_MS = 10 * 60_000;
const retryWait = (retries: number, { retryAfterMs = 0 }: TransientFailure): number | undefined =>
	retries >= MAX_RETRIES || retryAfterMs > RETRY_AFTER_LIMIT_MS
		? undefined
		: Math.max(RETRY_BASE_MS * 2 ** retries, retryAfterMs) * (1 + Math.random() / 2);

type HostServiceError = ModelClientGenerationError | DecisionModelError;
const isHostServiceError = (error: ErrorOptions["cause"]): error is HostServiceError =>
	error instanceof ModelClientGenerationError || error instanceof DecisionModelError;
/** The host service failure a digest ended on, thrown as it was or as the cause of the Box's own error. */
const hostServiceError = (error: Error): HostServiceError | undefined => [error, error.cause].find(isHostServiceError);

/** The most of a failure's text a record slot keeps, the provider's own included. */
const DIGEST_ERROR_LENGTH = 4_096;
// The provider's response is already bounded and stripped of the connection's
// credential and header values; `message` alone holds only its status.
const failureText = (error: Error): string => {
	const service = hostServiceError(error);
	const response = service instanceof ModelClientGenerationError ? service.responseBody?.trim() : undefined;
	return (response ? `${error.message}\n${response}` : error.message).slice(0, DIGEST_ERROR_LENGTH);
};

/** How many passages a Box that states no number has worked on at once. */
const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 64;

interface SlowedBox {
	readonly limit: number;
	/** Attempts started up to here ran at the earlier number: their rate limits are the one already answered, and their landing says nothing of this number. */
	readonly since: number;
	/** Digests that landed since the limit last changed. */
	readonly landed: number;
}

/** The number a Box asks for. A Box that throws or answers nonsense gets the default. */
const askedConcurrency = (database: Database, { box, version }: DigestJob): number => {
	try {
		const asked = boxAt(box, version)?.box.records?.digest?.concurrency?.(database);
		return Number.isSafeInteger(asked) ? Math.min(Math.max(asked!, 1), MAX_CONCURRENCY) : DEFAULT_CONCURRENCY;
	} catch {
		return DEFAULT_CONCURRENCY;
	}
};
const concurrencyOf = (database: Database, queue: DigestQueue, job: DigestJob): number =>
	Math.min(askedConcurrency(database, job), queue.slowed.get(job.box)?.limit ?? MAX_CONCURRENCY);

// A rate limit halves how many of the Box's digests run at once. Those already
// running then usually meet the same limit, and count as that one. As many
// digests landing as the number allows raise it by one again.
const slowDown = (database: Database, queue: DigestQueue, job: DigestJob): void => {
	if (job.started <= (queue.slowed.get(job.box)?.since ?? 0)) return;
	const limit = Math.max(1, Math.floor(concurrencyOf(database, queue, job) / 2));
	queue.slowed.set(job.box, { limit, since: queue.started, landed: 0 });
};
const speedUp = (database: Database, queue: DigestQueue, job: DigestJob): void => {
	const { box } = job;
	const slowed = queue.slowed.get(box);
	if (slowed === undefined || job.started <= slowed.since) return;
	const landed = slowed.landed + 1;
	if (landed < slowed.limit) queue.slowed.set(box, { ...slowed, landed });
	else if (slowed.limit + 1 >= askedConcurrency(database, job)) queue.slowed.delete(box);
	else queue.slowed.set(box, { ...slowed, limit: slowed.limit + 1, landed: 0 });
};

const queues = new WeakMap<Database, DigestQueue>();
const keyOf = (variantId: number, box: BoxId) => `${variantId}:${box}`;
const catchUpKey = (conversationId: number, box: BoxId) => `${conversationId}:${box}`;

const leaveCatchUp = (queue: DigestQueue, job: DigestJob): void => {
	const run = job.catchUp;
	if (run === null || !run.members.delete(job) || queue.catchUps.get(run.key) !== run) return;
	if (run.members.size === 0) queue.catchUps.delete(run.key);
	queue.announce();
};

/** @approved Drops the job as current: it is aborted, its result can no longer land, and it leaves its catch-up run. */
const drop = (queue: DigestQueue, job: DigestJob): void => {
	if (queue.current.get(job.key) === job) queue.current.delete(job.key);
	job.controller.abort();
	leaveCatchUp(queue, job);
};

const dropKey = (queue: DigestQueue, key: string): void => {
	const job = queue.current.get(key);
	if (job !== undefined) drop(queue, job);
};

/** @approved Whether live or catch-up work already digests this text. */
const queuedFor = (queue: DigestQueue, key: string, source: string, catchUp: boolean): boolean => {
	const job = queue.current.get(key);
	return job !== undefined && job.source === source && (catchUp || job.catchUp === null);
};

const enqueue = (queue: DigestQueue, job: DigestJob): void => {
	if (queue.stopped) return;
	dropKey(queue, job.key);
	queue.current.set(job.key, job);
	job.catchUp?.members.add(job);
	(job.catchUp === null ? queue.live : queue.catchUp).push(job);
};

/** @approved A digest job's record for its passage, or undefined when the passage no longer holds the text it was queued for. */
const digestRecord = async (database: Database, queue: DigestQueue, job: DigestJob, loaded: LoadedBox) => {
	const digest = loaded.box.records?.digest;
	if (digest === undefined) throw new Error(`The ${job.box} Box does not digest.`);
	const path = readSelectedPassages(database, job.conversationId, { messageId: job.messageId, preceding: digest.window }) ?? [];
	const index = path.findIndex((message) => message.variant?.variantId === job.variantId);
	const variant = path[index]?.variant;
	if (variant === undefined || variant === null || variant.active || sha256(variant.content) !== job.source) return undefined;
	const preceding = path
		.slice(0, index)
		.flatMap(({ messageId, author, authorParticipantId, variant }) =>
			variant === null ? [] : [{ messageId, speaker: author, authorId: authorParticipantId, content: variant.content }],
		);
	const seed = boxSeed(variantSeed(drizzle(database), job.variantId), job.box);
	const services = boxServices(database, queue.fetch, job.controller.signal)(job.box, resolveBoxDecision(database, job.box));
	const data = (readConversationData(database, job.conversationId, { namespace: boxReference(job.box) })?.entries ?? []).filter(
		({ key }) => !isHostChatKey(key),
	);
	return await digest.run(
		{
			passage: { messageId: variant.messageId, speaker: variant.speaker, authorId: variant.authorParticipantId, content: variant.content },
			preceding,
			seed,
			cast: readParticipants(database, job.conversationId),
			data: Object.fromEntries(data.map(({ key, value }) => [key, value])),
		},
		{ ...services, database },
	);
};

// @approved
//  A delegate job's record for its passage: the passage's request, joined
// from its tags, turned by the delegate's agent into one batch of the Box's
// operations, which `delegate.apply` reduces from the state folded from the
// selected records strictly before the passage, never its own earlier
// record or a later one, so a retry cannot apply its request twice. A broken
// delegate setting fails the run with its reason.
const delegateRecord = async (database: Database, queue: DigestQueue, job: DigestJob, loaded: LoadedBox) => {
	const { delegate } = loaded.descriptor;
	const apply = loaded.box.delegate;
	if (delegate === undefined || apply === undefined) throw new Error(`The ${job.box} Box does not delegate.`);
	const path = readSelectedPassages(database, job.conversationId) ?? [];
	const index = path.findIndex((message) => message.variant?.variantId === job.variantId);
	const variant = path[index]?.variant;
	if (variant === undefined || variant === null || variant.active || sha256(variant.content) !== job.source) return undefined;
	const request = delegateRequest(variant.content, delegate.tag, otherBoxTags(delegate.tag));
	if (request === undefined) return undefined;
	const db = drizzle(database);
	const setup = readBoxSetups(db, job.conversationId)[job.box];
	const before = path.slice(0, index).flatMap(({ variant }) => (variant === null ? [] : [variant.variantId]));
	const { state } = readBoxFold(db, loaded, job.instance, setup, before);
	const setting = resolveBoxDelegate(database, job.box);
	if (setting.kind !== "ready") throw new Error(setting.kind === "broken" ? setting.reason : "The delegate is off.");
	const { label, summary } = loaded.descriptor;
	const operations = await runDelegateAgent({
		options: setting.options,
		label,
		summary,
		operations: delegate.operations,
		passage: variant.content,
		request,
		state,
		signal: job.controller.signal,
	});
	const cast = readParticipants(database, job.conversationId).flatMap(({ id, name, removed }) => (removed ? [] : [{ id, name }]));
	const limits = { aborted: job.controller.signal, stopping: queue.stopping.signal, ms: queue.applyMs };
	return await settledWithin(
		() => apply.apply({ setup, state, operations, cast }),
		limits,
		`The ${job.box} Box's delegate.apply did not settle within ${queue.applyMs / 1000} s.`,
	);
};

/** @approved The default deadline for a delegate's `delegate.apply`, well past what a reducer of one batch takes. */
const DELEGATE_APPLY_MS = 10_000;

// The job stays current while it waits, so its catch-up run still counts it as
// remaining, a newer job for the passage replaces it, and dropping it ends the
// wait. It then goes ahead of the work queued behind it.
const backOff = (database: Database, queue: DigestQueue, job: DigestJob, failure: TransientFailure, ms: number): void => {
	job.retries += 1;
	queue.backingOff.set(job, failure);
	void queue
		.wait(ms, job.controller.signal)
		.then(
			() => (job.catchUp === null ? queue.live : queue.catchUp).unshift(job),
			() => undefined,
		)
		.finally(() => {
			queue.backingOff.delete(job);
			pump(database, queue);
		});
};

const runJob = async (database: Database, queue: DigestQueue, job: DigestJob): Promise<void> => {
	const { signal } = job.controller;
	const loaded = boxAt(job.box, job.version);
	// @approved
	//  A result, or a failure, lands only for the current job while the Box
	// still runs, at the instance and version the job was queued for, and the
	// Variant still holds the digested text: it may have been edited back to
	// an already-digested version, the selection cleared, or the Chat moved to
	// another version, while the request ran; none replaces the job.
	const runs = (): boolean => {
		const target = jobTarget(database, job.conversationId, job.box);
		return target?.kind === job.kind && target.instance === job.instance && target.loaded.version === job.version;
	};
	const lands = (): boolean => {
		const current = readChatVariants(database, job.conversationId, { variantIds: [job.variantId], includeActive: true })[0];
		return queue.current.get(job.key) === job && runs() && current !== undefined && sha256(current.content) === job.source;
	};
	try {
		if (!runs()) return;
		if (loaded === undefined) throw new Error(`The ${job.box} Box's version ${job.version} is not loaded.`);
		const record = await withBoxOperations([loaded], () =>
			job.kind === "digest" ? digestRecord(database, queue, job, loaded) : delegateRecord(database, queue, job, loaded),
		);
		if (record !== undefined && lands()) {
			writeAutomaticRecord(drizzle(database), loaded.descriptor, job.instance, job.variantId, record, job.source);
			speedUp(database, queue, job);
		}
	} catch (thrown) {
		if (signal.aborted) return;
		const error = thrown instanceof Error ? thrown : new Error(String(thrown));
		const label = `${job.box} ${job.kind}`;
		const place = `Chat ${job.conversationId} · Message ${job.messageId} · Variant ${job.variantId}`;
		const transient = hostServiceError(error)?.transient;
		if (transient?.rateLimited === true) slowDown(database, queue, job);
		const wait = transient === undefined ? undefined : retryWait(job.retries, transient);
		if (transient !== undefined && wait !== undefined && lands()) {
			console.warn(`[box-digest] ${label} retries in ${Math.ceil(wait / 1000)} s · ${place}: ${failureText(error)}`);
			backOff(database, queue, job, transient, wait);
			return;
		}
		// @approved
		//  A plain Error is a failure the Box chose to report: its message and
		//  any cause are the whole story. Anything else is unexpected and keeps
		//  its stack.
		const reported = error.name === "Error" || isHostServiceError(error);
		console.error(
			`[box-digest] ${label} failed · ${place}:`,
			reported
				? `${failureText(error)}${error.cause === undefined || isHostServiceError(error.cause) ? "" : `\n${String(error.cause)}`}`
				: error,
		);
		if (!lands()) return;
		if (loaded !== undefined)
			writeDigestError(drizzle(database), loaded.descriptor, job.instance, job.variantId, job.source, failureText(error));
		if (job.catchUp !== null) job.catchUp.failed += 1;
	} finally {
		if (queue.backingOff.has(job)) return;
		if (queue.current.get(job.key) === job) queue.current.delete(job.key);
		leaveCatchUp(queue, job);
	}
};

// @approved
//  A Chat and Box's delegate jobs run one at a time, in passage order: one
// waits while another of its lane runs, a dropped one included until it
// settles, or while an earlier passage's is current, live or catch-up.
// Digests and other lanes go on around it.
const sameLane = (job: DigestJob) => (other: DigestJob) =>
	other !== job && other.kind === "delegate" && other.conversationId === job.conversationId && other.box === job.box;
// While a Box's digest waits out a rate limit, its untried digests wait too:
// they would spend their own attempts on the same limit.
const rateLimited = (queue: DigestQueue, job: DigestJob): boolean =>
	job.retries === 0 && [...queue.backingOff].some(([other, failure]) => failure.rateLimited && other.box === job.box);
const waits = (queue: DigestQueue, job: DigestJob): boolean =>
	rateLimited(queue, job) ||
	(job.kind === "delegate" &&
		([...queue.running].some(sameLane(job)) ||
			[...queue.current.values()].some((other) => sameLane(job)(other) && other.position < job.position)));

const nextJob = (database: Database, queue: DigestQueue): DigestJob | undefined => {
	const running = Map.groupBy(queue.running, ({ box }) => box);
	const full = new Map<BoxId, boolean>();
	const isFull = (job: DigestJob) => {
		const known = full.get(job.box) ?? (running.get(job.box)?.length ?? 0) >= concurrencyOf(database, queue, job);
		full.set(job.box, known);
		return known;
	};
	for (const pending of [queue.live, queue.catchUp]) {
		for (let index = 0; index < pending.length;) {
			const job = pending[index]!; // @approved The loop bound keeps the index inside.
			if (queue.current.get(job.key) !== job) pending.splice(index, 1);
			else if (isFull(job) || waits(queue, job)) index += 1;
			else return pending.splice(index, 1)[0];
		}
	}
	return undefined;
};

const pump = (database: Database, queue: DigestQueue): void => {
	while (!queue.stopped) {
		const job = nextJob(database, queue);
		if (job === undefined) return;
		job.started = ++queue.started;
		queue.running.add(job);
		const worker = runJob(database, queue, job).finally(() => {
			queue.running.delete(job);
			queue.workers.delete(worker);
			pump(database, queue);
		});
		queue.workers.add(worker);
	}
};

export function startBoxDigests(
	database: Database,
	options: { fetch?: ModelFetch | undefined; applyMs?: number; wait?: DigestQueue["wait"] } = {},
): () => Promise<void> {
	const queue: DigestQueue = {
		fetch: options.fetch,
		applyMs: options.applyMs ?? DELEGATE_APPLY_MS,
		stopping: new AbortController(),
		announce: () => announceChange(database),
		current: new Map(),
		live: [],
		catchUp: [],
		catchUps: new Map(),
		workers: new Set(),
		running: new Set(),
		backingOff: new Map(),
		slowed: new Map(),
		started: 0,
		wait: options.wait ?? ((ms, signal) => delay(ms, undefined, { signal })),
		stopped: false,
	};
	queues.set(database, queue);
	return async () => {
		queue.stopped = true;
		queue.stopping.abort();
		for (const job of queue.current.values()) job.controller.abort();
		queue.current.clear();
		queue.live.length = 0;
		queue.catchUp.length = 0;
		queue.catchUps.clear();
		await Promise.all(queue.workers);
		queues.delete(database);
	};
}

type JobKind = "digest" | "delegate";
// @approved
//  What a Box's queued work is in this Chat: the kind of job, the instance it
// writes for and the version the Chat runs it at, or undefined when it may
// not run. The Box must be enabled; a digesting version needs its Decision
// Model selected, and a delegating one a delegate setting, which runs and
// fails with its reason when it does not resolve.
const eligibleTarget = (
	database: Database,
	box: BoxId,
	lifecycles: BoxLifecycles,
	getBox: () => LoadedBox | undefined,
): { readonly kind: JobKind; readonly instance: string; readonly loaded: LoadedBox } | undefined => {
	const lifecycle = lifecycles[box];
	if (lifecycle?.state !== "enabled") return undefined;
	const loaded = getBox();
	if (loaded === undefined) return undefined;
	if (loaded.descriptor.decision !== undefined)
		return resolveBoxDecision(database, box).kind === "ready" ? { kind: "digest", instance: lifecycle.instance, loaded } : undefined;
	if (loaded.descriptor.delegate !== undefined)
		return readEffectiveBoxDelegateSettings(database, box).profileId !== null
			? { kind: "delegate", instance: lifecycle.instance, loaded }
			: undefined;
	return undefined;
};
const jobTarget = (database: Database, conversationId: number, box: BoxId) => {
	const db = drizzle(database);
	return eligibleTarget(database, box, readBoxLifecycles(db, conversationId), () => chatBox(db, conversationId, box));
};
type JobTarget = NonNullable<ReturnType<typeof jobTarget>>;

/** @approved Whether a passage is work for this kind of job: a digest reads every settled passage, a delegate only one holding its tag. */
const forKind =
	({ kind, loaded: { descriptor } }: JobTarget) =>
	(variant: { readonly content: string }): boolean =>
		kind === "digest" ||
		(descriptor.delegate !== undefined &&
			delegateRequest(variant.content, descriptor.delegate.tag, otherBoxTags(descriptor.delegate.tag)) !== undefined);

// @approved
//  A Box that stops running abandons its Chat's work: every current job is
// dropped, so requests in flight abort, no late result lands, and the same
// passages can queue again.
const abandon = (queue: DigestQueue, conversationId: number, box: BoxId): void => {
	for (const job of queue.current.values()) if (job.conversationId === conversationId && job.box === box) drop(queue, job);
	queue.catchUps.delete(catchUpKey(conversationId, box));
};

type Passage = ReturnType<typeof readChatVariants>[number];
const digestible = (variant: Passage): boolean => variant.selected && !variant.active && variant.content.trim() !== "";

// @approved
//  Prepares each passage without a record for its current text as live work;
//  `retry` also queues one whose digest failed on that text.
const prepareLive = (
	database: Database,
	queue: DigestQueue,
	conversationId: number,
	box: BoxId,
	target: JobTarget,
	candidates: readonly Passage[],
	retry: boolean,
): DigestJob[] => {
	const { kind, instance, loaded } = target;
	const variants = candidates.filter(forKind(target));
	const slots = readRecordSlots(
		drizzle(database),
		box,
		boxRecordSchema(loaded.descriptor),
		instance,
		variants.map((variant) => variant.variantId),
	);
	const jobs: DigestJob[] = [];
	for (const variant of variants) {
		const source = sha256(variant.content);
		const key = keyOf(variant.variantId, box);
		// @approved
		//  A live job counts only live work as already queued: a catch-up job
		//  for the same text is replaced, so live work keeps its place ahead
		//  of a catch-up run.
		const status = automaticStatus(slotStatus(slots.get(variant.variantId), variant.content)).kind;
		if (status === "fresh" || (!retry && status === "failed") || queuedFor(queue, key, source, false)) continue;
		jobs.push({
			kind,
			key,
			conversationId,
			messageId: variant.messageId,
			position: variant.position,
			variantId: variant.variantId,
			box,
			instance,
			version: loaded.version,
			source,
			catchUp: null,
			controller: new AbortController(),
			retries: 0,
			started: 0,
		});
	}
	return jobs;
};

// @approved
//  Prepare queue changes from the write transaction's coherent state.
// Publish only after commit: rejected writes must never abort current work.
export function prepareBoxDigests(database: Database, change: ConversationWriteChange): () => void {
	const queue = queues.get(database);
	if (queue === undefined) return () => {};
	const jobs: DigestJob[] = [];
	const removedKeys: string[] = [];
	const touched =
		change.touchedVariantIds.length === 0
			? []
			: readChatVariants(database, change.conversationId, { variantIds: change.touchedVariantIds, includeActive: true });
	const variants = touched.filter(digestible);
	// @approved
	//  A job whose passage no longer holds the text it was queued for can never
	// land, so it is dropped as soon as the change commits, even when the new
	// text queues nothing, such as a delegate's tag edited away: it stops its
	// request and no longer holds its Chat and Box's lane.
	const changed: (readonly [string, string])[] = [];
	const cancellationHashes: string[] = [];
	const db = drizzle(database);
	const lifecycles = readBoxLifecycles(db, change.conversationId);
	for (const [box, loaded] of chatBoxes(db, change.conversationId)) {
		const { descriptor } = loaded;
		if (descriptor.decision === undefined && descriptor.delegate === undefined) continue;
		for (const variantId of change.removedVariantIds) removedKeys.push(keyOf(variantId, box));
		for (const [index, variant] of touched.entries()) {
			cancellationHashes[index] ??= sha256(variant.content);
			changed.push([keyOf(variant.variantId, box), cancellationHashes[index]]);
		}
		// @approved
		//  A digest's stale record folds until its passage is digested again,
		// but a passage edited to hold no request has no delegate run coming,
		// so its record goes in the same write.
		const { delegate } = descriptor;
		const instance = lifecycles[box]?.instance;
		if (delegate !== undefined && instance !== undefined) {
			for (const variant of touched)
				if (delegateRequest(variant.content, delegate.tag, otherBoxTags(delegate.tag)) === undefined)
					clearAutomaticRecord(db, descriptor, instance, variant.variantId);
		}
		const target = change.touchedVariantIds.length === 0 ? undefined : eligibleTarget(database, box, lifecycles, () => loaded);
		if (target === undefined) continue;
		jobs.push(...prepareLive(database, queue, change.conversationId, box, target, variants, false));
	}
	const { conversationId, stoppedBox } = change;
	return () => {
		if (stoppedBox !== undefined) abandon(queue, conversationId, stoppedBox);
		for (const key of removedKeys) dropKey(queue, key);
		for (const [key, source] of changed) if (queue.current.get(key)?.source !== source) dropKey(queue, key);
		for (const job of jobs) enqueue(queue, job);
		queueMicrotask(() => pump(database, queue));
	};
}

/** @approved Queues one selected passage now as live work, retrying a digest that failed on its text; one already digested for its text is left alone. */
export function queueBoxDigest(database: Database, conversationId: number, box: BoxId, { variantId }: { variantId: number }): void {
	const queue = queues.get(database);
	const target = queue === undefined ? undefined : jobTarget(database, conversationId, box);
	if (queue === undefined || target === undefined) return;
	for (const job of prepareLive(
		database,
		queue,
		conversationId,
		box,
		target,
		readChatVariants(database, conversationId, { variantIds: [variantId] }).filter(digestible),
		true,
	))
		enqueue(queue, job);
	queueMicrotask(() => pump(database, queue));
}

/** @approved A Box window's live view of its catch-up run in one Conversation, or null when none runs. */
export function readBoxCatchUp(database: Database, conversationId: number, box: BoxId): BoxCatchUp | null {
	const run = queues.get(database)?.catchUps.get(catchUpKey(conversationId, box));
	return run === undefined ? null : { total: run.total, remaining: run.members.size, failed: run.failed };
}

// @approved
//  Starts one catch-up run of a Box over the Selected path: every selected
//  Variant without its record for the current text, a failed one included,
//  is queued behind live work. A run already in flight is left alone, so a
//  second request is a no-op.
export function startBoxCatchUp(database: Database, conversationId: number, box: BoxId): void {
	const queue = queues.get(database);
	const key = catchUpKey(conversationId, box);
	if (queue === undefined || queue.stopped || queue.catchUps.has(key)) return;
	const target = jobTarget(database, conversationId, box);
	const path = target === undefined ? undefined : readSelectedPassages(database, conversationId);
	if (path === undefined || target === undefined) return;
	const {
		kind,
		instance,
		loaded: { descriptor, version },
	} = target;
	const variants = path
		.flatMap((message) =>
			message.variant === null || message.variant.active || message.variant.content.trim() === "" ? [] : [message.variant],
		)
		.filter(forKind(target));
	const slots = readRecordSlots(
		drizzle(database),
		box,
		boxRecordSchema(descriptor),
		instance,
		variants.map((variant) => variant.variantId),
	);
	const missing = variants.filter(
		(variant) =>
			automaticStatus(slotStatus(slots.get(variant.variantId), variant.content)).kind !== "fresh" &&
			!queuedFor(queue, keyOf(variant.variantId, box), sha256(variant.content), true),
	);
	if (missing.length === 0) return;
	const run: CatchUpRun = { key, total: missing.length, members: new Set(), failed: 0 };
	queue.catchUps.set(key, run);
	for (const variant of missing) {
		enqueue(queue, {
			kind,
			key: keyOf(variant.variantId, box),
			conversationId,
			messageId: variant.messageId,
			position: variant.position,
			variantId: variant.variantId,
			box,
			instance,
			version,
			source: sha256(variant.content),
			catchUp: run,
			controller: new AbortController(),
			retries: 0,
			started: 0,
		});
	}
	queue.announce();
	queueMicrotask(() => pump(database, queue));
}

// @approved
//  Cancels one Box's catch-up run: its jobs are dropped, so queued ones never
//  start, in-flight requests abort, an aborted Variant can be queued again,
//  and no late result lands. Live digest work for the same Variants is
//  untouched.
export function cancelBoxCatchUp(database: Database, conversationId: number, box: BoxId): void {
	const queue = queues.get(database);
	const key = catchUpKey(conversationId, box);
	const run = queue?.catchUps.get(key);
	if (queue === undefined || run === undefined) return;
	queue.catchUps.delete(key);
	for (const job of run.members) drop(queue, job);
	queue.announce();
}

/** @approved A minimized digesting Box's dock read: the folded status from the selected Variant ids, loading no prose; a Box that does not digest in this Chat has none. */
export function readDigestStatus(database: Database, conversationId: number, box: BoxId) {
	return runConversationReadTransaction(database, (db) => {
		const loaded = chatBox(db, conversationId, box);
		const summary = loaded?.descriptor.decision === undefined ? undefined : readConversationSummaryFromConnection(db, conversationId);
		if (summary === undefined || loaded === undefined) return undefined;
		const setup = summary.boxSetups[box];
		const { state } = readBoxFold(
			db,
			loaded,
			readBoxLifecycles(db, conversationId)[box]?.instance,
			setup,
			readSelectedVariantIdsFromConnection(db, conversationId),
		);
		return { status: loaded.box.status?.(setup, state) ?? null };
	});
}

const EXCERPT_LENGTH = 240;
const excerpt = (content: string) =>
	content
		.replace(/<[^>]*>|[*_`~#>|]+|^-{3,}$/gm, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, EXCERPT_LENGTH);

/** @approved A digesting Box's window read over one folded Selected path state, without loading discarded Variants or arbitrary Variant data. */
export function digestView(
	database: Database,
	{ conversationId, summary, history, setup, state, slots }: HostWindowRead,
	id: BoxId,
	loaded: LoadedBox,
) {
	// @approved
	//  An empty Variant, such as an Active Generation's provisional one, has
	//  no settled prose to digest, so it is not listed as a passage.
	const passages = history.messages.flatMap(({ id: messageId, author, variant }) => {
		if (variant === null || variant.content.trim() === "") return [];
		const slot = slots.get(variant.id);
		return [
			{
				messageId,
				variantId: variant.id,
				author: author?.capturedName ?? null,
				excerpt: excerpt(variant.content),
				record: effectiveRecord(slot) ?? null,
				status: slotStatus(slot, variant.content),
			},
		];
	});
	return {
		conversationId,
		revision: summary.revision,
		status: loaded.box.status?.(setup, state) ?? null,
		digestReady: resolveBoxDecision(database, id).kind === "ready",
		catchUp: readBoxCatchUp(database, conversationId, id),
		passages,
	};
}

/** @approved A digesting Box's window read; a Box that does not digest in this Chat has none. */
export const readDigest = (database: Database, conversationId: number, box: BoxId) =>
	readBoxWindow(database, conversationId, box, (window, loaded) =>
		loaded.descriptor.decision === undefined ? undefined : digestView(database, window, box, loaded),
	);

/** @approved A delegating Box's notice read in this Chat; a Box that does not delegate in this Chat has none. */
export const readDelegate = (database: Database, conversationId: number, box: BoxId): DelegateRead | undefined =>
	readBoxWindow(database, conversationId, box, ({ history, slots }, loaded) => {
		if (loaded.descriptor.delegate === undefined) return undefined;
		const setting = resolveBoxDelegate(database, box);
		const statuses = history.messages.flatMap(({ id: messageId, variant }, index) =>
			variant === null
				? []
				: [
						{
							messageId,
							variantId: variant.id,
							number: index + 1,
							content: variant.content,
							status: slotStatus(slots.get(variant.id), variant.content),
						},
					],
		);
		const failed = statuses.flatMap(({ status, content: _content, ...passage }) =>
			status.kind === "failed" ? [{ ...passage, error: status.error }] : [],
		);
		const landed = statuses.filter(({ status }) => status.kind === "fresh").length;
		const { tag } = loaded.descriptor.delegate;
		const queue = queues.get(database);
		const pending = statuses.filter(
			({ variantId, content, status }) =>
				(status.kind === "missing" || status.kind === "stale") &&
				delegateRequest(content, tag, otherBoxTags(tag)) !== undefined &&
				(queue === undefined || !queuedFor(queue, keyOf(variantId, box), sha256(content), true)),
		).length;
		return {
			setting: setting.kind === "ready" ? { kind: "ready" } : setting,
			landed,
			pending,
			catchUp: readBoxCatchUp(database, conversationId, box),
			failed: failed[0] ?? null,
		};
	});
