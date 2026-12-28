import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { initializeConnectionSecretKey } from "../connection-secrets";
import { configureDecisionModels } from "../contract/decision-model-test-fixtures";
import type { ModelFetch } from "../model-client/types";
import { settled } from "../test-fixtures/settled";
import { insertPassage, insertBox, openObservedDatabase, setBoxState, pairChat } from "../test-fixtures/conversation";
import { cancelBoxCatchUp, queueBoxDigest, prepareBoxDigests, readBoxCatchUp, startBoxCatchUp, startBoxDigests } from "./digest";
import { settledWithin } from "./settled";
import { readRecordSlots } from "./records";
import { executeConversationCommand, observeConversationWrites, readConversationSummary, readSelectedPassages } from "../conversation";
import memoryBox from "../../boxes/memory/server";
import worldClockBox from "../../boxes/world-clock/server";
import { worldClockRecord } from "../../boxes/world-clock/contract";
import type { DigestWindow } from "./contract";
import { boxRecordSchema, boxDescriptor } from "../../shared/contract/box";
import { subscribeDatabaseChanges, watchDatabaseChanges } from "../database/changes";
import { writeVersionedBox } from "../test-fixtures/versioned-box";
import { boxAt, builtInBoxes, loadBoxes, loadBoxVersion } from "./registry";
import { pinBoxVersion } from "./version-pin";

const masterKey = new Uint8Array(32).fill(3);

interface StubQuestion {
	readonly criteria?: Readonly<Record<string, string>>;
}
interface StubDecisionRequest {
	readonly questions: Readonly<Record<string, StubQuestion>>;
}

const decisionResponse = (request: StubDecisionRequest): Response => {
	const answers = Object.fromEntries(
		Object.entries(request.questions).map(([id, question]) => {
			const options = Object.keys(question.criteria ?? {});
			const choice = id === "elapsed" ? "overnight" : id === "mood" ? "tense" : "storm";
			return [
				id,
				{
					type: "choice",
					choice,
					probabilities: Object.fromEntries(options.map((option) => [option, option === choice ? 0.9 : 0.1 / (options.length - 1)])),
				},
			];
		}),
	);
	return Response.json({ answers });
};

// @approved
//  A controllable Decision Model stub: every request parks until the test
//  releases it, so worker ordering, progress and cancellation are observable.
//  A request released with a `failure` answers with it.
const heldDecisionFetch = () => {
	const releases: ((failure: Response | undefined) => void)[] = [];
	const contents: string[] = [];
	const signals: (AbortSignal | null | undefined)[] = [];
	return {
		fetch: ((_input, init) =>
			new Promise<Response>((resolve) => {
				const request: StubDecisionRequest = JSON.parse(String(init?.body));
				contents.push(String(init?.body));
				signals.push(init?.signal);
				releases.push((failure) => resolve(failure ?? decisionResponse(request)));
			})) satisfies ModelFetch,
		release: (failure?: Response) => {
			releases.shift()?.(failure);
		},
		pending: () => releases.length,
		contents: () => contents,
		signals: () => signals,
	};
};

const rejected = () => new Response("", { status: 422 });

let database: Database;
let stopDigests: (() => Promise<void>) | undefined;
let restoreConcurrency: (() => void) | undefined;
beforeEach(() => {
	database = openObservedDatabase();
	initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.from(masterKey).toString("base64") } });
});
afterEach(async () => {
	await stopDigests?.();
	stopDigests = undefined;
	restoreConcurrency?.();
	restoreConcurrency = undefined;
	database.close();
});

// @approved
//  A Clock Chat without Memory, so only the World Clock digests its passages.
const createChat = () => {
	const chat = pairChat(database, "Clock Chat");
	setBoxState(database, chat.id, "memory", "absent");
	return chat;
};

const addPassage = (conversationId: number, position: number, content: string) =>
	insertPassage(database, conversationId, { position, content, timestamp: "2026-01-01" }).variantId;

const enableDecision = () => configureDecisionModels(database, masterKey);

const waitFor = (condition: () => boolean) => settled(condition, 400, 1);

// The queue's backoff without a clock: each wait parks until the test elapses it, and ends when its job is dropped.
const heldBackoff = () => {
	const waits: { readonly ms: number; readonly elapse: () => void }[] = [];
	return {
		waits,
		wait: (ms: number, signal: AbortSignal) =>
			new Promise<void>((resolve, reject) => {
				const parked = {
					ms,
					elapse: () => {
						waits.splice(waits.indexOf(parked), 1);
						resolve();
					},
				};
				waits.push(parked);
				signal.addEventListener("abort", () => {
					waits.splice(waits.indexOf(parked), 1);
					reject(signal.reason);
				});
			}),
	};
};

const heldClock = (first: string, ...rest: string[]) => {
	const chat = createChat();
	const passages = [addPassage(chat.id, 1, first), ...rest.map((text, index) => addPassage(chat.id, index + 2, text))] as const;
	const clock = insertBox(database, chat.id, "world-clock");
	enableDecision();
	const stub = heldDecisionFetch();
	const backoff = heldBackoff();
	stopDigests = startBoxDigests(database, { fetch: stub.fetch, wait: backoff.wait });
	const slot = (id: number) => readRecordSlots(drizzle(database), "world-clock", worldClockRecord, clock, [id]).get(id);
	return { chat, passages, clock, stub, backoff, slot, stop: stopDigests };
};

test("catch-up digests every selected Variant without a record and reports its progress", async () => {
	const { chat, stub, passages, slot } = heldClock("The storm breaks over the tower.", "Snow drifts against the shutters.");

	startBoxCatchUp(database, chat.id, "world-clock");
	expect(readBoxCatchUp(database, chat.id, "world-clock")).toEqual({ total: 2, remaining: 2, failed: 0 });
	await waitFor(() => stub.pending() === 2);
	stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock")?.remaining === 1);
	stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock") === null);

	for (const variantId of passages) {
		const record = slot(variantId)?.automatic;
		expect(record?.weather).toBe("storm");
		expect(record?.minutes).toBeGreaterThanOrEqual(540);
		expect(record?.minutes).toBeLessThanOrEqual(720);
	}
});

test("cancelling a catch-up run discards its in-flight results", async () => {
	const {
		chat,
		stub,
		passages: [passage],
		clock,
		stop,
	} = heldClock("The storm breaks over the tower.");

	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 1);
	cancelBoxCatchUp(database, chat.id, "world-clock");
	expect(readBoxCatchUp(database, chat.id, "world-clock")).toBeNull();
	stub.release();
	await stop();
	stopDigests = undefined;
	expect(readRecordSlots(drizzle(database), "world-clock", worldClockRecord, clock, [passage]).size).toBe(0);
});

test("a catch-up run announces its start and its cancellation, which no row records", async () => {
	const { chat, stub } = heldClock("The storm breaks over the tower.");
	// @approved A ticker that never ticks during the test, so only announcements are heard.
	const stopWatch = watchDatabaseChanges(database, 60_000);
	const heard: number[] = [];
	subscribeDatabaseChanges(
		database,
		(seq) => heard.push(seq),
		() => {},
	);
	try {
		startBoxCatchUp(database, chat.id, "world-clock");
		expect(heard).toEqual([0, 1]);
		await waitFor(() => stub.pending() === 1);
		cancelBoxCatchUp(database, chat.id, "world-clock");
		expect(heard).toEqual([0, 1, 2]);
	} finally {
		stopWatch();
		stub.release();
	}
});

// @approved
//  The same valid Mood answer lands when its job runs to the end, and is
// dropped when the job is dropped while its request is pending.
for (const dropped of [false, true]) {
	test(`a sandboxed Box's pending decide ${dropped ? "aborts and writes nothing once its job is dropped" : "lands its answer when its job is not dropped"}`, async () => {
		const chat = createChat();
		const passage = addPassage(chat.id, 1, "The storm breaks over the tower.");
		const mood = insertBox(database, chat.id, "mood");
		enableDecision();
		const stub = heldDecisionFetch();
		stopDigests = startBoxDigests(database, { fetch: stub.fetch });
		const record = () =>
			readRecordSlots(drizzle(database), "mood", boxRecordSchema(boxDescriptor("mood")), mood, [passage]).get(passage)?.automatic;

		prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [passage], removedVariantIds: [] })();
		await waitFor(() => stub.pending() === 1);
		if (dropped)
			prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [], removedVariantIds: [], stoppedBox: "mood" })();
		expect(stub.signals()[0]?.aborted).toBe(dropped);
		stub.release();
		if (!dropped) await waitFor(() => record() !== undefined);
		await stopDigests();
		stopDigests = undefined;
		expect(record()).toEqual(dropped ? undefined : { mood: "tense" });
	});
}

test("a cancelled run can be restarted for the same Variants before the aborted job settles", async () => {
	const {
		chat,
		stub,
		passages: [passage],
		slot,
	} = heldClock("The storm breaks over the tower.");

	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 1);
	cancelBoxCatchUp(database, chat.id, "world-clock");
	stub.release();
	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 1);
	stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock") === null);
	expect(slot(passage)?.automatic?.weather).toBe("storm");
});

test("a live digest takes over a running catch-up job for the same Variant", async () => {
	const {
		chat,
		stub,
		passages: [passage],
		slot,
	} = heldClock("The storm breaks over the tower.");

	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 1);
	prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [passage], removedVariantIds: [] })();
	await waitFor(() => stub.contents().length === 2);
	stub.release();
	stub.release();
	await waitFor(() => slot(passage)?.automatic !== undefined);
});

test("a live digest runs before the catch-up jobs still queued behind it", async () => {
	const { chat, stub } = heldClock("The storm breaks over the tower.", "Snow drifts against the shutters.", "She lights the lamp.");

	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 2);
	const live = addPassage(chat.id, 4, "The lantern gutters.");
	prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [live], removedVariantIds: [] })();
	stub.release();
	await waitFor(() => stub.pending() === 2);
	expect(stub.contents()[2]).toContain("The lantern gutters.");
});

test("a digest window reads exactly the preceding Messages it declares", () => {
	const chat = createChat();
	const last =
		["One.", "Two.", "Three.", "Four.", "Five.", "Six."].map((content, index) => addPassage(chat.id, index + 1, content)).at(-1) ?? 0;
	const source = database.query<{ id: number }, [number]>("SELECT message_id AS id FROM message_variant WHERE id = ?").get(last)?.id ?? 0;
	const read = (preceding: number) =>
		readSelectedPassages(database, chat.id, { messageId: source, preceding })?.map((message) => message.variant?.content);
	expect(read(0)).toEqual(["Six."]);
	expect(read(5)).toEqual(["One.", "Two.", "Three.", "Four.", "Five.", "Six."]);
});

test("a failed digest keeps its error, live work skips that text, and catch-up retries it", async () => {
	const {
		chat,
		stub,
		passages: [passage],
		slot,
	} = heldClock("The storm breaks over the tower.");

	prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [passage], removedVariantIds: [] })();
	await waitFor(() => stub.pending() === 1);
	stub.release(rejected());
	await waitFor(() => slot(passage)?.error !== undefined);
	expect(slot(passage)?.error?.message).toBe("Decision Model request failed with HTTP 422.");

	// @approved
	//  Had live work queued the failed text again, catch-up would find it
	//  already queued and start no run.
	prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [passage], removedVariantIds: [] })();
	startBoxCatchUp(database, chat.id, "world-clock");
	expect(readBoxCatchUp(database, chat.id, "world-clock")).toEqual({ total: 1, remaining: 1, failed: 0 });
	await waitFor(() => stub.pending() === 1);
	stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock") === null);
	expect(slot(passage)?.automatic?.weather).toBe("storm");
	expect(slot(passage)?.error).toBeUndefined();
});

test("digesting one passage retries text whose digest failed and leaves digested text alone", async () => {
	const {
		chat,
		stub,
		passages: [passage],
		slot,
	} = heldClock("The storm breaks over the tower.");

	prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [passage], removedVariantIds: [] })();
	await waitFor(() => stub.pending() === 1);
	stub.release(rejected());
	await waitFor(() => slot(passage)?.error !== undefined);
	queueBoxDigest(database, chat.id, "world-clock", { variantId: passage });
	await waitFor(() => stub.pending() === 1);
	stub.release();
	await waitFor(() => slot(passage)?.automatic !== undefined);
	queueBoxDigest(database, chat.id, "world-clock", { variantId: passage });
	await Bun.sleep(5);
	expect(stub.contents()).toHaveLength(2);
});

test("a catch-up run reports how many of its passages failed", async () => {
	const { chat, stub } = heldClock("The storm breaks over the tower.", "Snow drifts against the shutters.");

	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 2);
	stub.release(rejected());
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock")?.remaining === 1);
	expect(readBoxCatchUp(database, chat.id, "world-clock")).toEqual({ total: 2, remaining: 1, failed: 1 });
	stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock") === null);
});

const unavailable = () => new Response("", { status: 503 });

test("a digest that meets a transient failure is tried again without holding a worker, and its catch-up run counts it as remaining", async () => {
	const { chat, stub, backoff, passages, slot } = heldClock("The storm breaks.", "Snow drifts.", "Rain falls.");

	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 2);
	stub.release(unavailable());
	await waitFor(() => stub.pending() === 2 && stub.contents().length === 3);
	expect(stub.contents()[2]).toContain("Rain falls.");
	expect(backoff.waits).toHaveLength(1);
	expect(slot(passages[0])).toBeUndefined();
	stub.release();
	stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock")?.remaining === 1);
	expect(readBoxCatchUp(database, chat.id, "world-clock")).toEqual({ total: 3, remaining: 1, failed: 0 });

	backoff.waits[0]!.elapse();
	await waitFor(() => stub.pending() === 1);
	expect(stub.contents()[3]).toContain("The storm breaks.");
	stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock") === null);
	expect(slot(passages[0])?.automatic?.weather).toBe("storm");
});

test("each retry waits longer, never less than its backoff, and the last failure is stored", async () => {
	const { chat, stub, backoff, passages, slot } = heldClock("The storm breaks over the tower.");

	startBoxCatchUp(database, chat.id, "world-clock");
	for (const least of [5_000, 10_000, 20_000, 40_000]) {
		await waitFor(() => stub.pending() === 1);
		stub.release(unavailable());
		await waitFor(() => backoff.waits.length === 1);
		const { ms, elapse } = backoff.waits[0]!;
		expect(ms).toBeGreaterThanOrEqual(least);
		expect(ms).toBeLessThanOrEqual(least * 1.5);
		elapse();
	}
	await waitFor(() => stub.pending() === 1);
	stub.release(unavailable());
	await waitFor(() => slot(passages[0])?.error !== undefined);
	expect(slot(passages[0])?.error?.message).toBe("Decision Model request failed with HTTP 503.");
	expect(stub.contents()).toHaveLength(5);
	expect(backoff.waits).toEqual([]);
	expect(readBoxCatchUp(database, chat.id, "world-clock")).toBeNull();
});

test.each([400, 401, 403, 422])("HTTP %i fails the digest on its first attempt", async (status) => {
	const { chat, stub, backoff, passages, slot } = heldClock("The storm breaks over the tower.");
	queueBoxDigest(database, chat.id, "world-clock", { variantId: passages[0] });
	await waitFor(() => stub.pending() === 1);
	stub.release(new Response("", { status }));
	await waitFor(() => slot(passages[0])?.error !== undefined);
	expect(backoff.waits).toEqual([]);
	expect(stub.contents()).toHaveLength(1);
});

test("a retry waits as long as Retry-After asks, and one past the limit fails instead of waiting", async () => {
	const { chat, stub, backoff, passages, slot } = heldClock("The storm breaks over the tower.");
	const limited = (seconds: string) => new Response("", { status: 429, headers: { "retry-after": seconds } });
	queueBoxDigest(database, chat.id, "world-clock", { variantId: passages[0] });
	await waitFor(() => stub.pending() === 1);
	stub.release(limited("90"));
	await waitFor(() => backoff.waits.length === 1);
	expect(backoff.waits[0]!.ms).toBeGreaterThanOrEqual(90_000);
	backoff.waits[0]!.elapse();
	await waitFor(() => stub.pending() === 1);
	stub.release(limited("86400"));
	await waitFor(() => slot(passages[0])?.error !== undefined);
	expect(backoff.waits).toEqual([]);
});

const rateLimit = () => new Response("", { status: 429 });
/** Has the World Clock ask for `asked` digests at once until the test ends. */
const askFor = (asked: () => number) => {
	// SAFETY: the World Clock declares a digest, and its loaded copy belongs to this process's registry.
	const digest = boxAt("world-clock", undefined)!.box.records!.digest! as { concurrency?: () => number };
	digest.concurrency = asked;
	restoreConcurrency = () => delete digest.concurrency;
};

test("a rate limit holds the Box's untried digests until the limited one is tried again, and an outage does not", async () => {
	const { chat, stub, backoff } = heldClock("One.", "Two.", "Three.", "Four.", "Five.", "Six.");
	// Halved by the limit, this still leaves room for two.
	askFor(() => 4);
	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 4);
	stub.release(rateLimit());
	await waitFor(() => backoff.waits.length === 1);
	for (let index = 0; index < 3; index++) stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock")?.remaining === 3);
	await Bun.sleep(5);
	expect(stub.contents()).toHaveLength(4);
	backoff.waits[0]!.elapse();
	await waitFor(() => stub.pending() === 2);
	const [again, next] = stub.contents().slice(4);
	expect(again).not.toContain("Two.");
	expect(next).toContain("Five.");
	stub.release(unavailable());
	await waitFor(() => stub.contents().length === 7);
	expect(backoff.waits).toHaveLength(1);
});

test("a Box's digests run as many at once as it asks for, read again as they finish", async () => {
	const { chat, stub } = heldClock("0.", ...Array.from({ length: 11 }, (_, index) => `${index + 1}.`));
	let asked = 5;
	askFor(() => asked);
	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 5);
	await Bun.sleep(5);
	expect(stub.pending()).toBe(5);
	asked = 7;
	stub.release();
	await waitFor(() => stub.pending() === 7);
	asked = 1;
	for (let left = 7; left > 1; left--) stub.release();
	await waitFor(() => readBoxCatchUp(database, chat.id, "world-clock")?.remaining === 5);
	await Bun.sleep(5);
	expect(stub.pending()).toBe(1);
});

test.each([Number.NaN, 0, 2.5])("a Box that asks for %p at once still digests", async (asked) => {
	const { chat, stub } = heldClock("One.", "Two.", "Three.");
	askFor(() => asked);
	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() > 0);
	expect(stub.pending()).toBeLessThanOrEqual(2);
});

test("a burst of rate limits halves how many run at once, once, and digests that land win it back", async () => {
	const { chat, stub, backoff } = heldClock("0.", ...Array.from({ length: 39 }, (_, index) => `${index + 1}.`));
	askFor(() => 8);
	startBoxCatchUp(database, chat.id, "world-clock");
	await waitFor(() => stub.pending() === 8);
	const elapse = async (count: number) => {
		await waitFor(() => backoff.waits.length === count);
		for (const { elapse } of [...backoff.waits]) elapse();
	};
	for (let index = 0; index < 8; index++) stub.release(rateLimit());
	await elapse(8);
	// Eight limits from one burst count once: 8 becomes 4, not 0.
	await waitFor(() => stub.pending() === 4);
	await Bun.sleep(5);
	expect(stub.pending()).toBe(4);

	// A limit met at the lower number halves it again.
	stub.release(rateLimit());
	for (let index = 0; index < 3; index++) stub.release();
	await waitFor(() => backoff.waits.length === 1);
	await waitFor(() => stub.pending() === 2);
	await elapse(1);

	// Two land and it is 3, three more and it is 4, and so on back to 8, and no further.
	const seen = [2];
	while (seen.at(-1)! < 8) {
		const running = seen.at(-1)!;
		await waitFor(() => stub.pending() === running);
		for (let index = 0; index < running; index++) stub.release();
		await waitFor(() => stub.pending() > running);
		seen.push(running + 1);
	}
	await waitFor(() => stub.pending() === 8);
	await Bun.sleep(5);
	expect(stub.pending()).toBe(8);
	expect(seen).toEqual([2, 3, 4, 5, 6, 7, 8]);
});

test("a retry waiting its turn is dropped when its text changes, its run is cancelled or the queue stops", async () => {
	const { chat, stub, backoff, passages, slot, stop } = heldClock("The storm breaks over the tower.");
	const parked = async () => {
		await waitFor(() => stub.pending() === 1);
		stub.release(unavailable());
		await waitFor(() => backoff.waits.length === 1);
	};
	startBoxCatchUp(database, chat.id, "world-clock");
	await parked();
	cancelBoxCatchUp(database, chat.id, "world-clock");
	expect(backoff.waits).toEqual([]);
	expect(readBoxCatchUp(database, chat.id, "world-clock")).toBeNull();

	queueBoxDigest(database, chat.id, "world-clock", { variantId: passages[0] });
	await parked();
	database.run("UPDATE message_variant SET content = 'Snow drifts.' WHERE id = ?", [passages[0]]);
	prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [passages[0]], removedVariantIds: [] })();
	expect(backoff.waits).toEqual([]);
	await waitFor(() => stub.pending() === 1);
	expect(stub.contents().at(-1)).toContain("Snow drifts.");

	await parked();
	await stop();
	expect(backoff.waits).toEqual([]);
	await Bun.sleep(5);
	expect(stub.contents()).toHaveLength(3);
	expect(slot(passages[0])).toBeUndefined();
});

test("a digest reads its passages' Message ids, the Cast and its own Chat values but none of the host's", async () => {
	const chat = createChat();
	addPassage(chat.id, 1, "The storm breaks over the tower.");
	const passage = addPassage(chat.id, 2, "Snow drifts against the shutters.");
	insertBox(database, chat.id, "world-clock");
	database
		.query("INSERT INTO conversation_data (conversation_id, namespace, key, value) VALUES (?, 'box:world-clock', 'tuning', ?)")
		.run(chat.id, JSON.stringify({ kept: true }));
	enableDecision();
	const windows: DigestWindow[] = [];
	const run = spyOn(worldClockBox.records.digest, "run").mockImplementation(async (window) => {
		windows.push(window);
		return { minutes: 0, weather: null };
	});
	try {
		stopDigests = startBoxDigests(database);
		prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [passage], removedVariantIds: [] })();
		await waitFor(() => windows.length === 1);
	} finally {
		run.mockRestore();
	}
	const messageIds = database
		.query<{ id: number }, [number]>("SELECT id FROM messages WHERE conversation_id = ? ORDER BY position")
		.all(chat.id)
		.map((row) => row.id);
	expect(windows[0]?.passage).toEqual({
		messageId: messageIds[1]!,
		speaker: null,
		authorId: null,
		content: "Snow drifts against the shutters.",
	});
	expect(windows[0]?.preceding.map((entry) => entry.messageId)).toEqual([messageIds[0]!]);
	expect(windows[0]?.cast.map(({ name, removed }) => ({ name, removed }))).toEqual([
		{ name: "Writer", removed: false },
		{ name: "Maren", removed: false },
	]);
	expect(windows[0]?.data).toEqual({ tuning: JSON.stringify({ kept: true }) });
});

test("a rejected edit leaves the running Memory catch-up intact", async () => {
	const chat = createChat();
	setBoxState(database, chat.id, "memory", "enabled");
	const passage = addPassage(chat.id, 1, "Original passage.");
	const clock = insertBox(database, chat.id, "world-clock");
	enableDecision();
	database
		.query("INSERT INTO message_variant_data (message_variant_id, namespace, key, value) VALUES (?, ?, ?, ?)")
		.run(passage, "box:world-clock", `record:${clock}`, '{"automatic":{"minutes":"bad","weather":null}}');
	let signal: AbortSignal | undefined;
	let release: (() => void) | undefined;
	const run = spyOn(memoryBox.records.digest, "run").mockImplementation(async (_window, services) => {
		signal = services.signal;
		await new Promise<void>((resolve) => {
			release = resolve;
		});
		return { claims: [] };
	});
	stopDigests = startBoxDigests(database);
	observeConversationWrites(database, prepareBoxDigests);
	try {
		startBoxCatchUp(database, chat.id, "memory");
		await waitFor(() => signal !== undefined);
		const revision = readConversationSummary(database, chat.id)!.revision;
		const messageId = database
			.query<{ id: number }, [number]>("SELECT message_id AS id FROM message_variant WHERE id = ?")
			.get(passage)!.id;
		expect(() =>
			executeConversationCommand(database, {
				conversationId: chat.id,
				expectedRevision: revision,
				action: { type: "edit-variant", messageId, variantId: passage, content: "Rejected edit." },
			}),
		).toThrow("does not match its schema");
		expect(readConversationSummary(database, chat.id)!.revision).toBe(revision);
		expect(readSelectedPassages(database, chat.id)![0]!.variant!.content).toBe("Original passage.");
		expect(signal!.aborted).toBe(false);
		expect(readBoxCatchUp(database, chat.id, "memory")).toEqual({ total: 1, remaining: 1, failed: 0 });
		release!();
		await waitFor(() => readBoxCatchUp(database, chat.id, "memory") === null);
		expect(
			database
				.query<{ value: string }, [number]>(
					"SELECT value FROM message_variant_data WHERE message_variant_id = ? AND namespace = 'box:memory'",
				)
				.get(passage)?.value,
		).toContain('"claims":[]');
	} finally {
		release?.();
		await stopDigests();
		stopDigests = undefined;
		run.mockRestore();
	}
});

const omen = (marker: string) => ({
	"descriptor.json": JSON.stringify({
		id: "omen",
		sdk: 2,
		label: "Omen",
		summary: "Reads the scene's mood.",
		role: "system",
		startsEnabled: false,
		instructions: "",
		decision: { summary: "s", description: "d", off: "o", context: "c" },
		record: { type: "object", properties: { mood: { type: "string" } }, required: ["mood"], additionalProperties: false },
		window: { kind: "digest", icon: "drama", size: { width: 10, height: 10 } },
	}),
	"logic.js": `export default { records: { initial: null, fold: (_, { mood }) => mood, digest: { window: 0, run: async ({ passage }, { decide }) =>
		({ mood: new Map(await decide({ passage }, { mood: { type: "choice", criteria: { calm: "", tense: "" } } })).get("mood").choice }) } } }; /* ${marker} */`,
});

// @approved
//  Only the pin moves, as no command does, so the queue's own abandon on an
// upgrade cannot drop the job: what drops it is the version comparison. The
// control run lands the same answer.
for (const moved of [false, true]) {
	test(`a digest started under v1 ${moved ? "writes nothing once the Chat moved to v2 before it ended" : "lands while the Chat stays on v1"}`, async () => {
		const box = await writeVersionedBox("omen", [omen("v1"), omen("v2")]);
		try {
			await loadBoxes([builtInBoxes, box.plugins]);
			await loadBoxVersion("omen", box.versions[1]!); // @approved Two versions were written.
			const chat = createChat();
			const passage = addPassage(chat.id, 1, "The storm breaks over the tower.");
			setBoxState(database, chat.id, "omen", "enabled");
			enableDecision();
			const stub = heldDecisionFetch();
			stopDigests = startBoxDigests(database, { fetch: stub.fetch });
			const lifecycle = database
				.query<{ value: string }, [number]>(
					"SELECT value FROM conversation_data WHERE conversation_id = ? AND namespace = 'box:omen' AND key = 'instance'",
				)
				.get(chat.id)!.value;
			const record = () =>
				readRecordSlots(drizzle(database), "omen", boxRecordSchema(boxDescriptor("omen")), lifecycle, [passage]).get(passage)?.automatic;
			prepareBoxDigests(database, { conversationId: chat.id, touchedVariantIds: [passage], removedVariantIds: [] })();
			await waitFor(() => stub.pending() === 1);
			if (moved) pinBoxVersion(drizzle(database), chat.id, "omen", box.versions[1]!); // @approved Two versions were written.
			stub.release();
			if (!moved) await waitFor(() => record() !== undefined);
			await stopDigests();
			stopDigests = undefined;
			expect(record()).toEqual(moved ? undefined : { mood: "tense" });
		} finally {
			await loadBoxes([builtInBoxes]);
			box.remove();
		}
	});
}

// @approved
//  A delegate's reducer runs only for a job still current in a running
// queue, and its deadline must not outlive itself: a dropped job once still
// started its stale reducer, a queue already stopping waited out the whole
// deadline, and each timed-out reducer left a listener on the queue.
test("a reducer starts only for a live job in a running queue, and its deadline leaves no listener behind", async () => {
	const never = () => new Promise<never>(() => {});
	const ran: string[] = [];
	const live = () => new AbortController().signal;
	const dropped = AbortSignal.abort(new Error("Job dropped."));
	await expect(settledWithin(() => ran.push("dropped"), { aborted: dropped, stopping: live(), ms: 1_000 }, "late")).rejects.toThrow(
		"Job dropped.",
	);
	await expect(
		settledWithin(() => ran.push("stopping"), { aborted: live(), stopping: AbortSignal.abort(), ms: 1_000 }, "late"),
	).rejects.toThrow("late");
	expect(ran).toEqual([]);
	const dropping = new AbortController();
	queueMicrotask(() => dropping.abort());
	await settledWithin(
		() => ran.push(dropping.signal.aborted ? "after its drop" : "while live"),
		{ aborted: dropping.signal, stopping: live(), ms: 1_000 },
		"late",
	);
	expect(ran).toEqual(["while live"]);

	const stopping = live();
	const added = spyOn(stopping, "addEventListener");
	const removed = spyOn(stopping, "removeEventListener");
	await expect(settledWithin(never, { aborted: live(), stopping, ms: 5 }, "late")).rejects.toThrow("late");
	expect([added.mock.calls.length, removed.mock.calls.length]).toEqual([1, 1]);
	expect(await settledWithin(() => "done", { aborted: live(), stopping: live(), ms: 1_000 }, "late")).toBe("done");
});
