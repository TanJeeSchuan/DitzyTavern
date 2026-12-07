import { generationTarget as target } from "./test-fixtures/conversation";
import { describe, expect, test } from "bun:test";
import type { GenerationEvent, GenerationStatePayload } from "../shared/contract/generation-events";
import type { GenerationStreamResult } from "./conversation-stream";
import {
	createGenerationSessions,
	firstActiveGenerationSessionFailure,
	hasActiveGenerationSessions,
	hasPendingGenerationStop,
	MAX_SESSION_RECONNECTS,
	reduceGenerationSessions,
	type GenerationSessionTerminal,
	type GenerationSessionsState,
	type GenerationSessionTarget,
} from "./generation-sessions";

// Pure transition tests for the client Generation session collection. Every
// test drives the reducer with transport-typed observations and reads state
// plus ordered effects out, so subscription phases, cursors, stop state,
// errors, and terminal handling stay verifiable without React or a network.


const targetsFor = (...generationIds: readonly number[]): readonly GenerationSessionTarget[] =>
	generationIds.map((generationId) => target(generationId));

const observed = (generationIds: readonly number[]) =>
	({ type: "targets-observed", conversationId: 42, targets: targetsFor(...generationIds) }) as const;

const contentEvent = (text: string): GenerationEvent => ({ type: "content", text });
const reasoningEvent = (text: string): GenerationEvent => ({ type: "reasoning", text });

const stateText = (state: GenerationSessionsState, generationId: number) =>
	state.sessions.get(generationId);

const run = (state: GenerationSessionsState, action: Parameters<typeof reduceGenerationSessions>[1]) =>
	reduceGenerationSessions(state, action);

const sessionOf = (conversationId: number, targets: readonly GenerationSessionTarget[]) => {
	let state = createGenerationSessions();
	state = run(state, { type: "targets-observed", conversationId, targets }).state;
	return state;
};

const interrupted = (generationId: number, reason = "stream lost") =>
	({ type: "subscription-settled", generationId, result: { outcome: "interrupted", reason } }) as const;

// Every reconnection fails until the session stops trying.
const giveUp = (state: GenerationSessionsState, generationId: number, reason?: string) => {
	for (let attempt = 0; attempt <= MAX_SESSION_RECONNECTS; attempt += 1) state = run(state, interrupted(generationId, reason)).state;
	return state;
};

describe("the Generation session collection", () => {
	test("creates subscribing sessions for newly observed targets and subscribes from event zero", () => {
		const { state, effects } = run(createGenerationSessions(), observed([7, 8]));

		expect(state.activeConversationId).toBe(42);
		expect([...state.sessions.keys()]).toEqual([7, 8]);
		expect(state.sessions.get(7)?.phase).toBe("subscribing");
		expect(state.sessions.get(7)?.lastEventId).toBe(0);
		expect(state.sessions.get(7)?.stopPending).toBe(false);
		expect(effects).toEqual([
			{ kind: "subscribe", conversationId: 42, generationId: 7, messageId: 907, variantId: 9_007, afterEventId: 0, delayMs: 0 },
			{ kind: "subscribe", conversationId: 42, generationId: 8, messageId: 908, variantId: 9_008, afterEventId: 0, delayMs: 0 },
		]);
		expect(hasActiveGenerationSessions(state)).toBe(true);
	});

	test("reconciliation with unchanged targets is a no-op", () => {
		const state = sessionOf(42, targetsFor(7));

		const reconciled = run(state, observed([7]));
		expect(reconciled.state).toBe(state);
		expect(reconciled.effects).toEqual([]);
	});

	test("tracks concurrent Sibling sessions independently", () => {
		let state = sessionOf(42, targetsFor(7, 8));

		const first = run(state, {
			type: "event-observed",
			generationId: 7,
			eventId: 1,
			event: contentEvent("First "),
		});
		state = first.state;
		expect(first.effects).toEqual([
			{ kind: "story", mode: "append", stream: "content", messageId: 907, variantId: 9_007, text: "First ", generationId: 7, eventId: 1 },
		]);
		expect(stateText(state, 7)?.lastEventId).toBe(1);
		expect(stateText(state, 8)?.lastEventId).toBe(0);
		expect(stateText(state, 8)?.phase).toBe("subscribing");

		const second = run(state, {
			type: "event-observed",
			generationId: 8,
			eventId: 1,
			event: contentEvent("Second "),
		});
		state = second.state;
		expect(second.effects).toEqual([
			{ kind: "story", mode: "append", stream: "content", messageId: 908, variantId: 9_008, text: "Second ", generationId: 8, eventId: 1 },
		]);
		expect(stateText(state, 7)?.lastEventId).toBe(1);
		expect(stateText(state, 8)?.lastEventId).toBe(1);
	});

	test("Content and Reasoning Content produce separate story effects", () => {
		let state = sessionOf(42, targetsFor(7));

		const content = run(state, { type: "event-observed", generationId: 7, eventId: 1, event: contentEvent("Text") });
		state = content.state;
		expect(content.effects).toEqual([
			{ kind: "story", mode: "append", stream: "content", messageId: 907, variantId: 9_007, text: "Text", generationId: 7, eventId: 1 },
		]);

		const reasoning = run(state, { type: "event-observed", generationId: 7, eventId: 2, event: reasoningEvent("Thought") });
		state = reasoning.state;
		expect(reasoning.effects).toEqual([
			{ kind: "story", mode: "append", stream: "reasoning", messageId: 907, variantId: 9_007, text: "Thought", generationId: 7, eventId: 2 },
		]);

		const silent: GenerationEvent[] = [
			{ type: "usage", usage: { totalTokens: 9 } },
			{ type: "finished", finishReason: "stop" },
		];
		let cursor = 2;
		for (const event of silent) {
			cursor += 1;
			const quiet = run(state, { type: "event-observed", generationId: 7, eventId: cursor, event });
			state = quiet.state;
			expect(quiet.effects).toEqual([]);
		}
		expect(stateText(state, 7)?.lastEventId).toBe(cursor);
	});

	test("duplicate and stale events are rejected without touching state", () => {
		let state = sessionOf(42, targetsFor(7));
		state = run(state, { type: "event-observed", generationId: 7, eventId: 3, event: contentEvent("Kept") }).state;

		const duplicate = run(state, { type: "event-observed", generationId: 7, eventId: 3, event: contentEvent("Dup") });
		const stale = run(state, { type: "event-observed", generationId: 7, eventId: 2, event: contentEvent("Stale") });
		expect(duplicate.state).toBe(state);
		expect(duplicate.effects).toEqual([]);
		expect(stale.state).toBe(state);
		expect(stale.effects).toEqual([]);
		expect(stateText(state, 7)?.lastEventId).toBe(3);
	});

	test("events for unknown Generations and after a Conversation switch are rejected", () => {
		const state = sessionOf(42, targetsFor(7));

		const unknown = run(state, { type: "event-observed", generationId: 99, eventId: 1, event: contentEvent("x") });
		expect(unknown.state).toBe(state);
		expect(unknown.effects).toEqual([]);

		const switched = run(state, { type: "conversation-switched" }).state;
		const late = run(switched, { type: "event-observed", generationId: 7, eventId: 1, event: contentEvent("x") });
		expect(late.state).toBe(switched);
		expect(late.effects).toEqual([]);
	});

	test("a detached session observes nothing; reattachment is reconciliation's job", () => {
		const state = giveUp(sessionOf(42, targetsFor(7)), 7);
		expect(stateText(state, 7)?.phase).toBe("detached");

		const lateEvent = run(state, { type: "event-observed", generationId: 7, eventId: 1, event: contentEvent("x") });
		const lateState = run(state, { type: "state-observed", generationId: 7, state: {
			outcome: "active-state",
			generationId: 7,
			conversationId: 42,
			messageId: 907,
			variantId: 9_007,
			content: "",
			reasoning: "",
			latestEventId: 1,
			status: "active",
		} });
		expect(lateEvent.state).toBe(state);
		expect(lateState.state).toBe(state);
		// Stop still works on a detached session: the Generation is alive.
		const stopped = run(state, { type: "stop-started", generationId: 7 });
		expect(stateText(stopped.state, 7)?.stopPending).toBe(true);
	});

	test("an authoritative state snapshot replaces story content and advances the cursor", () => {
		let state = sessionOf(42, targetsFor(7));

		const snapshot: GenerationStatePayload = {
			outcome: "active-state",
			generationId: 7,
			conversationId: 42,
			messageId: 907,
			variantId: 9_007,
			content: "Checkpointed.",
			reasoning: "Private.",
			latestEventId: 4,
			status: "active",
		};
		const applied = run(state, { type: "state-observed", generationId: 7, state: snapshot });
		state = applied.state;
		expect(applied.effects).toEqual([
			{ kind: "story", mode: "replace", messageId: 907, variantId: 9_007, content: "Checkpointed.", reasoning: "Private.", generationId: 7, eventId: 4 },
		]);
		expect(stateText(state, 7)?.lastEventId).toBe(4);
		expect(stateText(state, 7)?.phase).toBe("observing");

		// The cursor moved, so a replayed frame below it is stale.
		const stale = run(state, { type: "event-observed", generationId: 7, eventId: 2, event: contentEvent("old") });
		expect(stale.state).toBe(state);
	});

	test("a terminal state snapshot settles the session and requests the authoritative refresh", () => {
		let state = sessionOf(42, targetsFor(7));

		const failed = {
			outcome: "active-state",
			generationId: 7,
			conversationId: 42,
			messageId: 907,
			variantId: 9_007,
			content: "Partial.",
			reasoning: "",
			latestEventId: 2,
			status: "failed",
			reason: "The provider went quiet.",
		} as const;
		const settled = run(state, { type: "state-observed", generationId: 7, state: failed });
		state = settled.state;
		expect(stateText(state, 7)?.phase).toBe("terminal");
		expect(stateText(state, 7)?.terminal).toEqual({ outcome: "failed", reason: "The provider went quiet." });
		expect(firstActiveGenerationSessionFailure(state)?.reason ?? null).toBe("The provider went quiet.");
		expect(settled.effects.filter((effect) => effect.kind === "refresh-conversation")).toEqual([
			{ kind: "refresh-conversation", conversationId: 42 },
		]);
		expect(hasActiveGenerationSessions(state)).toBe(false);

		// A terminal session no longer accepts observations.
		const late = run(state, { type: "event-observed", generationId: 7, eventId: 3, event: contentEvent("x") });
		expect(late.state).toBe(state);
	});

	test("terminal stream results settle the session and request exactly one refresh", () => {
		// A `failed` result is not terminal here: it detaches and reconnects
		// (covered below); terminal failure arrives through the error frame or
		// an authoritative terminal snapshot.
		const cases: readonly { result: GenerationStreamResult; terminal: GenerationSessionTerminal | null }[] = [
			{ result: { outcome: "applied" }, terminal: { outcome: "applied" } },
			{ result: { outcome: "stopped", generationId: 7 }, terminal: { outcome: "stopped" } },
			{ result: { outcome: "not-found" }, terminal: { outcome: "not-found" } },
			// A server-declared failure settles the Generation: the provider (or
			// the lifecycle) reported why, and no reconnection may follow.
			{ result: { outcome: "failed", reason: "Provider broke." }, terminal: { outcome: "failed", reason: "Provider broke." } },
			{ result: { outcome: "not-playable", reason: "Not playable." }, terminal: { outcome: "failed", reason: "Not playable." } },
		];
		for (const example of cases) {
			let state = sessionOf(42, targetsFor(7));
			const settled = run(state, { type: "subscription-settled", generationId: 7, result: example.result });
			state = settled.state;
			expect(stateText(state, 7)?.terminal).toEqual(example.terminal);
			expect(stateText(state, 7)?.phase).toBe("terminal");
			expect(firstActiveGenerationSessionFailure(state)?.reason ?? null).toBe(
				example.terminal?.outcome === "failed" ? example.terminal.reason : null,
			);
			expect(settled.effects).toEqual([{ kind: "refresh-conversation", conversationId: 42 }]);
		}
	});

	test("offers the model a failed Generation sent Images to until the failure is acknowledged", () => {
		const imageModel = { connectionProfileId: 3, modelId: "vision-model" };
		const viaFrame = run(sessionOf(42, targetsFor(7)), {
			type: "subscription-settled",
			generationId: 7,
			result: { outcome: "failed", reason: "Images unsupported.", imageModel },
		}).state;
		const viaSnapshot = run(sessionOf(42, targetsFor(7)), {
			type: "state-observed",
			generationId: 7,
			state: {
				outcome: "active-state",
				generationId: 7,
				conversationId: 42,
				messageId: 907,
				variantId: 9_007,
				content: "",
				reasoning: "",
				latestEventId: 1,
				status: "failed",
				reason: "Images unsupported.",
				imageModel,
			},
		}).state;

		for (const state of [viaFrame, viaSnapshot]) {
			expect(firstActiveGenerationSessionFailure(state)?.imageModel ?? null).toEqual(imageModel);
			expect(firstActiveGenerationSessionFailure(run(state, { type: "errors-acknowledged" }).state)?.imageModel ?? null).toBeNull();
		}
		const plain = run(sessionOf(42, targetsFor(7)), {
			type: "subscription-settled",
			generationId: 7,
			result: { outcome: "failed", reason: "Provider broke." },
		}).state;
		expect(firstActiveGenerationSessionFailure(plain)?.imageModel ?? null).toBeNull();
	});

	test("a terminal frame wins an in-flight Stop and retires stale Stop state", () => {
		let state = sessionOf(42, targetsFor(7));
		state = run(state, { type: "stop-started", generationId: 7 }).state;

		const terminalFrame = run(state, {
			type: "subscription-settled",
			generationId: 7,
			result: { outcome: "applied" },
		});
		state = terminalFrame.state;
		expect(stateText(state, 7)?.phase).toBe("terminal");
		expect(stateText(state, 7)?.stopPending).toBe(false);
		expect(hasPendingGenerationStop(state)).toBe(false);
		expect(firstActiveGenerationSessionFailure(state)?.reason ?? null).toBeNull();

		// The asynchronous Stop response is stale after the terminal frame and
		// must not reintroduce a Stop error on the terminal session.
		const lateStop = run(state, {
			type: "stop-settled",
			generationId: 7,
			outcome: { outcome: "failed", reason: "Generation already finished." },
		});
		expect(lateStop.state).toBe(state);
		expect(lateStop.effects).toEqual([]);
		expect(firstActiveGenerationSessionFailure(lateStop.state)?.reason ?? null).toBeNull();
	});

	test("a terminal state snapshot also retires an in-flight Stop", () => {
		let state = sessionOf(42, targetsFor(7));
		state = run(state, { type: "stop-started", generationId: 7 }).state;

		const terminalSnapshot = run(state, {
			type: "state-observed",
			generationId: 7,
			state: {
				outcome: "active-state",
				generationId: 7,
				conversationId: 42,
				messageId: 907,
				variantId: 9_007,
				content: "Complete.",
				reasoning: "",
				latestEventId: 2,
				status: "complete",
			},
		});
		expect(stateText(terminalSnapshot.state, 7)?.phase).toBe("terminal");
		expect(stateText(terminalSnapshot.state, 7)?.stopPending).toBe(false);
		expect(hasPendingGenerationStop(terminalSnapshot.state)).toBe(false);
		expect(terminalSnapshot.effects).toContainEqual({
			kind: "refresh-conversation",
			conversationId: 42,
		});
	});

	test("an interrupted subscription detaches with the error and reconnects from the latest processed event", () => {
		let state = sessionOf(42, targetsFor(7));
		for (let eventId = 1; eventId <= 3; eventId += 1) {
			state = run(state, {
				type: "event-observed",
				generationId: 7,
				eventId,
				event: contentEvent(`t${eventId}`),
			}).state;
		}

		// A refreshed snapshot equal to the cached one never reaches the
		// reducer, so the lost stream reconnects by itself, after the latest
		// processed event, and the writer sees no failure while it does.
		const lost = run(state, interrupted(7, "The stream ended."));
		state = lost.state;
		expect(lost.effects).toEqual([
			{ kind: "subscribe", conversationId: 42, generationId: 7, messageId: 907, variantId: 9_007, afterEventId: 3, delayMs: 500 },
		]);
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();
		expect(hasActiveGenerationSessions(state)).toBe(true);
		const resumed = run(state, { type: "event-observed", generationId: 7, eventId: 4, event: contentEvent("t4") });
		expect(resumed.effects).toHaveLength(1);
	});

	test("reconnection backs off, gives up with the last diagnosis, and a resumed connection retries", () => {
		let state = sessionOf(42, targetsFor(7));
		const delays: number[] = [];
		for (let attempt = 0; attempt < MAX_SESSION_RECONNECTS; attempt += 1) {
			const lost = run(state, interrupted(7, `HTTP 502 #${attempt}.`));
			state = lost.state;
			const [effect] = lost.effects;
			if (effect?.kind !== "subscribe") throw new Error("Expected a reconnection.");
			delays.push(effect.delayMs ?? 0);
		}
		// Rejects a tight loop against a restarting server.
		expect(delays.every((delay, index) => index === 0 || delay > delays[index - 1]!)).toBe(true);
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();

		const exhausted = run(state, interrupted(7, "HTTP 502 last."));
		state = exhausted.state;
		expect(exhausted.effects).toEqual([{ kind: "refresh-conversation", conversationId: 42 }]);
		expect(firstActiveGenerationSessionFailure(state)?.reason).toBe(`HTTP 502 last. Gave up after ${MAX_SESSION_RECONNECTS} reconnects.`);
		// An equal snapshot does not restart a session that gave up.
		expect(run(state, observed([7])).effects).toEqual([]);

		const resumed = run(state, { type: "connection-resumed" });
		expect(resumed.effects.map((effect) => effect.kind)).toEqual(["subscribe"]);
		expect(firstActiveGenerationSessionFailure(resumed.state)).toBeNull();
		// The resumed session has a fresh budget.
		expect(run(resumed.state, interrupted(7)).effects.map((effect) => effect.kind)).toEqual(["subscribe"]);
	});

	test("observed liveness re-arms the reconnection budget", () => {
		let state = sessionOf(42, targetsFor(7));
		for (let attempt = 0; attempt < MAX_SESSION_RECONNECTS; attempt += 1) state = run(state, interrupted(7)).state;
		state = run(state, { type: "event-observed", generationId: 7, eventId: 1, event: contentEvent("back") }).state;
		expect(run(state, interrupted(7)).effects.map((effect) => effect.kind)).toEqual(["subscribe"]);
	});

	test("navigation re-arms a session that gave up", () => {
		let state = giveUp(sessionOf(42, targetsFor(7)), 7);
		state = run(state, { type: "conversation-switched" }).state;
		expect(run(state, observed([7])).effects.map((effect) => effect.kind)).toEqual(["subscribe"]);
	});

	test("Stop marks one session pending and its settled outcome keeps the stream or refreshes", () => {
		let state = sessionOf(42, targetsFor(7, 8));

		const started = run(state, { type: "stop-started", generationId: 7 });
		state = started.state;
		expect(stateText(state, 7)?.stopPending).toBe(true);
		expect(stateText(state, 8)?.stopPending).toBe(false);
		expect(hasPendingGenerationStop(state)).toBe(true);

		// While the stream is live, the server's stopped frame settles it; no
		// refresh is requested from the command outcome itself.
		const settledLive = run(state, {
			type: "stop-settled",
			generationId: 7,
			outcome: { outcome: "stopped" },
		});
		state = settledLive.state;
		expect(stateText(state, 7)?.stopPending).toBe(false);
		expect(settledLive.effects).toEqual([]);

		// A detached session receives no terminal frame, so the settled Stop
		// requests the authoritative refresh instead.
		state = giveUp(state, 8);
		state = run(state, { type: "stop-started", generationId: 8 }).state;
		const settledDetached = run(state, {
			type: "stop-settled",
			generationId: 8,
			outcome: { outcome: "stopped" },
		});
		expect(settledDetached.effects).toEqual([{ kind: "refresh-conversation", conversationId: 42 }]);

		const failure = run(settledDetached.state, { type: "stop-started", generationId: 7 }).state;
		const failedStop = run(failure, {
			type: "stop-settled",
			generationId: 7,
			outcome: { outcome: "failed", reason: "Unreachable." },
		});
		expect(stateText(failedStop.state, 7)?.error).toBe("Unreachable.");
	});

	test("Stop All applies across the collection", () => {
		let state = sessionOf(42, targetsFor(7, 8));

		const started = run(state, { type: "stop-all-started" });
		state = started.state;
		expect(stateText(state, 7)?.stopPending).toBe(true);
		expect(stateText(state, 8)?.stopPending).toBe(true);

		const settled = run(state, { type: "stop-all-settled", outcome: { outcome: "stopped" } });
		state = settled.state;
		expect(stateText(state, 7)?.stopPending).toBe(false);
		expect(stateText(state, 8)?.stopPending).toBe(false);
		expect(settled.effects).toEqual([]);

		// With only one active session Stop All is refused.
		const single = sessionOf(42, targetsFor(7));
		const refused = run(single, { type: "stop-all-started" });
		expect(refused.state).toBe(single);
		expect(refused.effects).toEqual([]);
	});

	test("a failed Stop All records the reason on every pending session", () => {
		let state = sessionOf(42, targetsFor(7, 8));
		state = run(state, { type: "stop-all-started" }).state;
		const failed = run(state, {
			type: "stop-all-settled",
			outcome: { outcome: "failed", reason: "Generations could not be stopped." },
		});
		state = failed.state;
		expect(stateText(state, 7)?.error).toBe("Generations could not be stopped.");
		expect(stateText(state, 8)?.error).toBe("Generations could not be stopped.");
		expect(stateText(state, 7)?.stopPending).toBe(false);
		expect(firstActiveGenerationSessionFailure(state)?.reason ?? null).toBe("Generations could not be stopped.");
	});

	test("a Conversation switch detaches local subscriptions and resets cursors with discarded text", () => {
		let state = sessionOf(42, targetsFor(7, 8));
		state = run(state, { type: "event-observed", generationId: 7, eventId: 5, event: contentEvent("kept") }).state;

		const switched = run(state, { type: "conversation-switched" });
		state = switched.state;
		// Only the local subscriptions close; no stop command exists in the
		// effect vocabulary, so navigation can never cancel server work.
		expect(switched.effects).toEqual([
			{ kind: "unsubscribe", generationId: 7 },
			{ kind: "unsubscribe", generationId: 8 },
		]);
		expect(state.activeConversationId).toBeNull();
		expect(stateText(state, 7)?.phase).toBe("detached");
		expect(stateText(state, 7)?.lastEventId).toBe(0);
		expect(stateText(state, 8)?.phase).toBe("detached");
		expect(hasActiveGenerationSessions(state)).toBe(false);

		// Reject skipping text that was discarded when leaving the Chat.
		const returned = run(state, observed([7, 8]));
		expect(returned.effects).toEqual([
			{ kind: "subscribe", conversationId: 42, generationId: 7, messageId: 907, variantId: 9_007, afterEventId: 0, delayMs: 0 },
			{ kind: "subscribe", conversationId: 42, generationId: 8, messageId: 908, variantId: 9_008, afterEventId: 0, delayMs: 0 },
		]);
	});

	test.each(["failed", "applied", "stopped"] as const)("a live session missing from a refreshed snapshot still observes its %s terminal outcome", (outcome) => {
		const accepted = run(createGenerationSessions(), observed([7]));
		const refreshed = run(accepted.state, observed([]));
		expect(refreshed.state.sessions.has(7)).toBe(true);
		expect(refreshed.effects).toEqual([]);
		const result = outcome === "failed" ? { outcome, reason: "The provider request failed with HTTP 401." } : { outcome };
		const settled = run(refreshed.state, { type: "subscription-settled", generationId: 7, result });
		expect(hasActiveGenerationSessions(settled.state)).toBe(false);
		expect(firstActiveGenerationSessionFailure(settled.state)?.reason ?? null).toBe(outcome === "failed" ? "The provider request failed with HTTP 401." : null);
		expect(run(settled.state, { type: "subscription-settled", generationId: 7, result }).state).toBe(settled.state);
		expect(run(settled.state, { type: "errors-acknowledged" }).state.sessions.get(7)?.error).toBeNull();
	});

	test("a Conversation switch drops terminal sessions and sessions the server settled elsewhere", () => {
		let state = sessionOf(42, targetsFor(7, 8, 9));
		state = run(state, { type: "subscription-settled", generationId: 7, result: { outcome: "applied" } }).state;
		state = giveUp(state, 9, "Server restarted.");
		// Generation 9's disconnected subscription cannot supply a terminal result.
		state = run(state, observed([7, 8])).state;
		expect(state.sessions.has(9)).toBe(false);

		const switched = run(state, { type: "conversation-switched" });
		expect(switched.effects).toEqual([{ kind: "unsubscribe", generationId: 8 }]);
		expect(switched.state.sessions.has(7)).toBe(false);
		expect(switched.state.sessions.has(8)).toBe(true);
	});

	test("state snapshots with any mismatched target identity are rejected", () => {
		const state = sessionOf(42, targetsFor(7));
		const matching = {
			outcome: "active-state",
			generationId: 7,
			conversationId: 42,
			messageId: 907,
			variantId: 9_007,
			content: "x",
			reasoning: "",
			latestEventId: 1,
			status: "active",
		} as const;
		const foreignStates = [
			{ ...matching, conversationId: 43 },
			{ ...matching, generationId: 8 },
			{ ...matching, messageId: 908 },
			{ ...matching, variantId: 9_008 },
		];
		for (const foreign of foreignStates) {
			const rejected = run(state, { type: "state-observed", generationId: 7, state: foreign });
			expect(rejected.state).toBe(state);
			expect(rejected.effects).toEqual([]);
		}
	});
});
