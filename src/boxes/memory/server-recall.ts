import { sliceByTokens } from "tokenx";
import {
	effectiveRecord,
	largestFittingBatch,
	packDecisions,
	decisionRequest,
	readActiveVariantIds,
	readBoxDecision,
	sha256,
	slotStatus,
	tokenxEstimator,
	type BoxContext,
	type CaptureRead,
	type DecisionAnswer,
} from "@/box-sdk/server";
import { automaticStatus, isStale, projectImageAnchors, type SlotStatus } from "@/box-sdk/shared";
import type { MemoryActivationRecord, MemoryRecallCandidateRecord, MemoryRecord } from "./contract";
import { compareMemoryCandidates, renderMemoryClaim, renderRecalledClaim } from "./shared";
import { isExcludedAuthor, readMemoryChatSettings, readMemoryLabelState } from "./server-chat";
import { memoryRecordFingerprint } from "./server-sources";
import { readMemorySettings } from "./server-settings";

export type RecallCandidate = MemoryRecallCandidateRecord & { claim: string; attribution: string };
export type RecallActivation = Omit<MemoryActivationRecord, "candidates"> & { candidates: RecallCandidate[] };

export type MemoryRecallSnapshot = {
	readonly freshnessFingerprint: string;
	readonly activation: MemoryActivationRecord;
	readonly decision: ReturnType<typeof readBoxDecision>["status"];
	readonly selection: { readonly model: string; readonly stateTokenLimit: number };
	readonly claims: readonly RecalledClaim[];
};

type RecalledClaim = Omit<RecallCandidate, "relevance" | "relevanceScore" | "admission">;

const SCENE_TOKEN_LIMIT = 4_000;
/** The most Memories one Generation gets. More than this mostly adds claims the scene has no use for. */
const RECALLED_CLAIMS = 8;
/** How many of the best claims are compared with each other, so that dropping a repeat leaves another to take its place. */
const FINALISTS = 12;
const TRACED_CANDIDATES = 64;
const CLAIMS_PER_REQUEST = 100;
const CONCURRENT_REQUESTS = 6;

const fitToTokenBudget = (text: string, limit: number) => {
	for (let keep = limit; keep > 0;) {
		const fitted = sliceByTokens(text, -keep);
		const over = tokenxEstimator(fitted) - limit;
		if (over <= 0) return fitted;
		keep -= over;
	}
	return "";
};

const sceneTextFor = (read: CaptureRead<MemoryRecord>, limit: number) => {
	const { messages, pending, human } = read;
	const pendingAlreadySelected = pending !== undefined && messages.at(-1)?.role === "human" && messages.at(-1)?.content === pending;
	const scene = messages.slice(-(pending !== undefined && !pendingAlreadySelected ? 3 : 4)).map((message) => ({
		messageId: message.messageId,
		text: `${message.speaker ?? (message.role === "human" ? human.name : "Story")}: ${projectImageAnchors(message.content)}`,
	}));
	if (pending !== undefined && !pendingAlreadySelected) {
		scene.push({ messageId: 0, text: `${human.name}: ${projectImageAnchors(pending)}` });
	}
	let truncated = false;
	const render = () => scene.map((message) => message.text).join("\n\n");
	while (scene.length > 1 && tokenxEstimator(JSON.stringify({ scene: render() })) > limit) {
		scene.shift();
		truncated = true;
	}
	const [only] = scene;
	if (only && scene.length === 1 && tokenxEstimator(JSON.stringify({ scene: only.text })) > limit) {
		for (let keep = limit; keep > 0; keep--) {
			only.text = fitToTokenBudget(only.text, keep);
			if (tokenxEstimator(JSON.stringify({ scene: only.text })) <= limit) break;
		}
		truncated = true;
	}
	return {
		text: render(),
		messageIds: scene.filter((message) => message.messageId !== 0).map((message) => message.messageId),
		truncated,
	};
};

const scoreLabels = ["irrelevant", "incidental", "useful", "central"] as const;
const relevanceQuestion = (candidate: RecalledClaim) => ({
	type: "score",
	instructions: {
		memory: { claim: candidate.claim, attribution: candidate.attribution },
		question: "How much does `memory` help write the next reply to `scene`?",
	},
	criteria: [
		"Irrelevant: the next reply would be the same without it",
		"Incidental: loosely connected, such as background detail about someone present",
		"Useful: a fact, relationship, or earlier event the next reply should stay consistent with",
		"Central: the next reply depends on it, such as a promise, secret, or event being discussed",
	],
});

const parseScore = (answer: DecisionAnswer | undefined) => {
	if (answer?.type !== "score" || !(answer.score >= 0 && answer.score <= scoreLabels.length - 1)) {
		throw new Error("Decision Model returned a missing or malformed Memory relevance score.");
	}
	if (
		scoreLabels.some((_, index) => {
			const probability = answer.probabilities[String(index)];
			return probability === undefined || !(probability >= 0 && probability <= 1);
		})
	) {
		throw new Error("Decision Model returned incomplete Memory relevance probabilities.");
	}
	/** @approved The score was checked within the labels' range above, so its rounding names a label. */
	return { score: answer.score, label: scoreLabels[Math.round(answer.score)]! };
};

/** Scores every claim against the scene, several requests at a time. The first failure cancels the rest. */
export async function judgeMemoryRecallCandidates({
	claims,
	scene,
	relevanceMinimum,
	selection,
	decide,
}: {
	claims: readonly RecalledClaim[];
	scene: string;
	relevanceMinimum: number;
	selection: MemoryRecallSnapshot["selection"];
	decide: BoxContext["decide"];
}): Promise<RecallCandidate[]> {
	const batches = packDecisions(
		claims,
		(batch) =>
			decisionRequest(
				selection,
				{ scene },
				Object.fromEntries(batch.map((claim) => [`candidate_${claim.identity}_relevance`, relevanceQuestion(claim)])),
			),
		"Required Memory recall evidence exceeds the bounded Decision Model request.",
		CLAIMS_PER_REQUEST,
	);
	const failed = new AbortController();
	const waiting = batches.entries();
	const judged: RecallCandidate[][] = [];
	const work = async () => {
		for (const [index, { questions, items }] of waiting) {
			const answers = await decide({ scene }, questions, { signal: failed.signal });
			judged[index] = items.map((claim) => {
				const { label, score } = parseScore(answers.get(`candidate_${claim.identity}_relevance`));
				return { ...claim, relevance: label, relevanceScore: score, admission: score >= relevanceMinimum ? "admitted" : "not-retained" };
			});
		}
	};
	try {
		await Promise.all(Array.from({ length: CONCURRENT_REQUESTS }, work));
	} catch (error) {
		failed.abort();
		throw error;
	}
	return judged.flat();
}

const standingCriteria = {
	stands:
		"Still worth telling beside the later claims. This covers someone disputing it, two people giving different accounts, and a promise, oath or feeling that a later event strains or breaks",
	repeated: "A later claim in `claims` states the same fact, so this one adds nothing",
	outdated:
		"A later claim in `claims` establishes that this state of affairs has ended, such as a thing that moved, a wound that healed or a debt that was paid",
};
/** Leaving out a claim that stands costs the story more than sending a stale one, whose Message number shows its age. */
const DROP_PROBABILITY_MINIMUM = 0.75;

const inStoryOrder = (candidates: readonly RecallCandidate[]) =>
	[...candidates].sort((left, right) => left.sourcePosition - right.sourcePosition || left.claimIndex - right.claimIndex);

const standingRequest = (selection: MemoryRecallSnapshot["selection"], candidates: readonly RecallCandidate[]) => {
	const claims = inStoryOrder(candidates).map(({ claim, attribution }, index) => ({ number: index + 1, claim, attribution }));
	const questions = Object.fromEntries(
		claims.slice(0, -1).map((claim) => [
			`claim_${claim.number}`,
			{
				type: "choice",
				instructions: {
					claim,
					question: "`claims` are in story order, and a higher `number` is later. Does `claim` still stand beside the later ones?",
				},
				criteria: standingCriteria,
			},
		]),
	);
	return { state: { claims }, ...decisionRequest(selection, { claims }, questions) };
};

/** Asks which finalists a later finalist repeats or makes untrue, and marks those. Stored Memories are unchanged. It compares as many of the best as one request holds; the rest stand. */
const settleFinalists = async (
	finalists: readonly RecallCandidate[],
	selection: MemoryRecallSnapshot["selection"],
	decide: BoxContext["decide"],
): Promise<RecallCandidate[]> => {
	const compared = largestFittingBatch(finalists, (batch) => standingRequest(selection, batch))?.items ?? [];
	if (compared.length < 2) return [...finalists];
	const { state, questions } = standingRequest(selection, compared);
	const answers = await decide(state, questions);
	const told = inStoryOrder(compared);
	const settled = told.map((candidate, index) => {
		if (index === told.length - 1) return candidate;
		const answer = answers.get(`claim_${index + 1}`);
		if (answer?.type !== "choice") throw new Error("Decision Model returned a missing or malformed Memory comparison.");
		const dropped = (["repeated", "outdated"] as const).find((verdict) => (answer.probabilities[verdict] ?? 0) >= DROP_PROBABILITY_MINIMUM);
		return dropped === undefined ? candidate : { ...candidate, admission: dropped };
	});
	return [...settled, ...finalists.slice(compared.length)];
};

/** The claims to recall, best first, then the rest in relevance order, each with why it was left out. A claim the allowance has no room for is still offered, so the host records that, but takes no other claim's place. */
const selectMemories = async (
	judged: readonly RecallCandidate[],
	{ allowance, selection, decide }: { allowance: number; selection: MemoryRecallSnapshot["selection"]; decide: BoxContext["decide"] },
): Promise<RecallCandidate[]> => {
	const seen = new Set<string>();
	const ranked = [...judged].sort(compareMemoryCandidates).map((candidate): RecallCandidate => {
		if (candidate.admission !== "admitted") return candidate;
		const text = renderMemoryClaim(candidate);
		if (seen.has(text)) return { ...candidate, admission: "duplicate-rendering" };
		seen.add(text);
		return candidate;
	});
	const cost = (candidate: RecallCandidate) => tokenxEstimator(renderRecalledClaim(candidate));
	const relevant = ranked.filter(({ admission }) => admission === "admitted");
	const finalists: RecallCandidate[] = [];
	const others: RecallCandidate[] = ranked.filter(({ admission }) => admission !== "admitted");
	for (const candidate of relevant) {
		if (finalists.length === FINALISTS) others.push({ ...candidate, admission: "not-selected" });
		else (cost(candidate) > allowance ? others : finalists).push(candidate);
	}
	const recalled: RecallCandidate[] = [];
	let room = allowance;
	for (const candidate of (await settleFinalists(finalists, selection, decide)).sort(compareMemoryCandidates)) {
		if (candidate.admission !== "admitted") others.push(candidate);
		else if (recalled.length === RECALLED_CLAIMS) others.push({ ...candidate, admission: "not-selected" });
		else if (cost(candidate) > room) others.push(candidate);
		else {
			room -= cost(candidate);
			recalled.push(candidate);
		}
	}
	return [...recalled, ...others.sort(compareMemoryCandidates)];
};

const activationState = (input: {
	allowance: number;
	ready: number;
	pendingSourceCount: number;
	failedSourceCount: number;
}): MemoryActivationRecord["state"] => {
	if (input.allowance === 0) return "allowance-zero";
	if (input.ready > 0) return input.pendingSourceCount > 0 || input.failedSourceCount > 0 ? "partial" : "ready";
	if (input.pendingSourceCount > 0) return "rebuilding";
	return input.failedSourceCount > 0 ? "source-failed" : "empty";
};

// @approved
//  One pass over the selected path's Memory records. A Writer override
//  settles a passage. Otherwise it counts as failed when its digest failed on
//  its current text, and as pending when it has no record for that text; a stale record
//  stays recallable until its new digest lands, as every effective record
//  does. `writers` are the overrides, the only records whose change marks an
//  inspected plan stale: a digest landing in the background does not.
const scanMemorySources = (read: CaptureRead<MemoryRecord>) => {
	const active = readActiveVariantIds(read.database, read.conversationId);
	const labels = readMemoryLabelState(read.database, read.conversationId);
	const messages = read.messages.filter(
		(message) => !active.has(message.variantId) && !isExcludedAuthor(labels, message.authorId) && message.prose.trim() !== "",
	);
	const sources: { readonly variantId: number; readonly record: string | null; readonly status: SlotStatus }[] = [];
	const writers: { readonly variantId: number; readonly record: string }[] = [];
	const claims: RecalledClaim[] = [];
	let inHistoryCount = 0;
	const counts = { pendingSourceCount: 0, failedSourceCount: 0 };
	for (const message of messages) {
		const { slot } = message;
		const record = effectiveRecord(slot);
		const status = slotStatus(slot, message.prose);
		const hash = record === undefined ? null : memoryRecordFingerprint(record);
		if (status.kind === "failed") counts.failedSourceCount += 1;
		else if (status.kind === "missing" || status.kind === "stale") counts.pendingSourceCount += 1;
		sources.push({ variantId: message.variantId, record: hash, status });
		if (slot?.writer !== undefined) writers.push({ variantId: message.variantId, record: sha256(JSON.stringify(slot.writer)) });
		if (record === undefined || hash === null) continue;
		// The prompt already holds this passage. A Writer override stays, since the prose does not say what the Writer corrected.
		if (message.inHistory && status.kind !== "overridden") {
			inHistoryCount += record.claims.length;
			continue;
		}
		for (const [claimIndex, claim] of record.claims.entries())
			claims.push({
				identity: `${message.messageId}:${message.variantId}:${claimIndex}:${hash}`,
				messageId: message.messageId,
				variantId: message.variantId,
				writer: status.kind === "overridden",
				sourceChanged: isStale(automaticStatus(status)),
				claimIndex,
				claim: claim.claim,
				attribution: claim.attribution,
				sourcePosition: message.position,
			});
	}
	return { sources, writers, claims, inHistoryCount, counts, labelRevision: labels.revision, eligibleSourceCount: messages.length };
};

export const captureMemoryRecallSnapshot = (read: CaptureRead<MemoryRecord>): MemoryRecallSnapshot => {
	const { allowance, revision: allowanceRevision } = readMemoryChatSettings(read.database, read.conversationId);
	const { recallRelevanceMinimum } = readMemorySettings(read.database);
	const { status, ...decision } = readBoxDecision(read.database, "memory");
	const scene = sceneTextFor(read, Math.min(SCENE_TOKEN_LIMIT, decision.decisionStateTokenLimit));
	const path = read.messages.map((message) => ({
		messageId: message.messageId,
		variantId: message.variantId,
		contentHash: sha256(message.content),
	}));
	const scan = scanMemorySources(read);
	const ready = scan.claims.length + scan.inHistoryCount;
	const activation: MemoryActivationRecord = {
		state: activationState({ allowance, ready, ...scan.counts }),
		allowance,
		eligibleSourceCount: scan.eligibleSourceCount,
		readyRecordCount: ready,
		inHistoryCount: scan.inHistoryCount,
		judgedCount: 0,
		decisionProfileName: status.kind === "ready" ? status.profileName : null,
		decisionModel: decision.decisionModel,
		decisionConfigured: status.kind === "ready",
		relevanceMinimum: recallRelevanceMinimum,
		...scan.counts,
		sourceSnapshotFingerprint: sha256(JSON.stringify({ path, sources: scan.sources })),
		scanMessageIds: scene.messageIds,
		scanTruncated: scene.truncated,
		scene: scene.text,
		candidates: [],
	};
	const freshnessFingerprint = sha256(
		JSON.stringify({
			recallRelevanceMinimum,
			allowanceRevision,
			labelRevision: scan.labelRevision,
			writers: scan.writers,
		}),
	);
	return {
		freshnessFingerprint,
		activation,
		claims: scan.claims,
		decision: status,
		selection: { model: decision.decisionModel, stateTokenLimit: decision.decisionStateTokenLimit },
	};
};

export const evaluateMemoryRecallSnapshot = async (snapshot: MemoryRecallSnapshot, ctx: BoxContext): Promise<RecallActivation> => {
	const { activation, claims, decision, selection } = snapshot;
	if (activation.allowance === 0 || claims.length === 0) return { ...activation, candidates: [] };
	switch (decision.kind) {
		case "off":
			throw new Error("Choose a Memory Decision Model in Connection Settings.");
		case "unavailable":
			throw new Error(`${decision.reason} Check the Memory Decision Model in Connection Settings.`);
		case "ready":
			break;
		default: {
			const _exhaustive: never = decision;
			throw new Error(`Unhandled Memory Decision state: ${JSON.stringify(_exhaustive)}`);
		}
	}
	const { scene, relevanceMinimum } = activation;
	const judged = await judgeMemoryRecallCandidates({ claims, scene, relevanceMinimum, selection, decide: ctx.decide });
	const candidates = (await selectMemories(judged, { allowance: activation.allowance, selection, decide: ctx.decide })).slice(
		0,
		TRACED_CANDIDATES,
	);
	return { ...activation, judgedCount: judged.length, candidates };
};
