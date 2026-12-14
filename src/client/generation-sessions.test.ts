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

const stateText = (state: GenerationSessionsState, generationId: number) => state.sessions.get(generationId);

const run = (state: GenerationSessionsState, action: Parameters<typeof reduceGenerationSessions>[1]) =>
	reduceGenerationSessions(state, action);

const sessionOf = (conversationId: number, targets: readonly GenerationSessionTarget[]) => {
	let state = createGenerationSessions();
	state = run(state, { type: "targets-observed", conversationId, targets }).state;
	return state;
};

const interrupted = (generationId: number, reason = "stream lost") =>
	({ type: "subscription-settled", generationId, result: { outcome: "interrupted", reason } }) as const;

// Every reconnection fails until the session spends its quick reconnects.
const exhaust = (state: GenerationSessionsState, generationId: number, reason?: string) => {
	for (let attempt = 0; attempt <= MAX_SESSION_RECONNECTS; attempt += 1) state = run(state, interrupted(generationId, reason)).state;
	return state;
};

describe("the Generation session collection", () => {
	test("observed Active Generations make the Chat generating, with no Stop pending", () => {
		// Which subscriptions open, and from where, is checked through the runner's adapter.
		const { state } = run(createGenerationSessions(), observed([7, 8]));
		expect(hasActiveGenerationSessions(state)).toBe(true);
		expect(hasPendingGenerationStop(state)).toBe(false);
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
			{
				kind: "story",
				mode: "append",
				stream: "reasoning",
				messageId: 907,
				variantId: 9_007,
				text: "Thought",
				generationId: 7,
				eventId: 2,
			},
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
			{
				kind: "story",
				mode: "replace",
				messageId: 907,
				variantId: 9_007,
				content: "Checkpointed.",
				reasoning: "Private.",
				generationId: 7,
				eventId: 4,
			},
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
		state = run(state, interrupted(7, "The stream ended.")).state;
		// The reconnection itself is checked through the runner's adapter.
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();
		expect(hasActiveGenerationSessions(state)).toBe(true);
	});

	test("a stream lost past its quick reconnects reports the last diagnosis until it shows life again", () => {
		let state = sessionOf(42, targetsFor(7));
		for (let attempt = 0; attempt < MAX_SESSION_RECONNECTS; attempt += 1) state = run(state, interrupted(7, `HTTP 502 #${attempt}.`)).state;
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();
		state = run(state, interrupted(7, "HTTP 502 last.")).state;
		expect(firstActiveGenerationSessionFailure(state)?.reason).toBe("HTTP 502 last. Retrying every 30 s.");
		expect(hasActiveGenerationSessions(state)).toBe(true);
		state = run(state, { type: "event-observed", generationId: 7, eventId: 1, event: contentEvent("back") }).state;
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();
	});

	test("slow retries neither bring back a dismissed notice nor replace a Stop failure", () => {
		let dismissed = exhaust(sessionOf(42, targetsFor(7)), 7);
		dismissed = run(dismissed, { type: "errors-acknowledged" }).state;
		dismissed = run(dismissed, interrupted(7)).state;
		// Reject a toast the writer closed reappearing every 30 s of the same outage.
		expect(firstActiveGenerationSessionFailure(dismissed)).toBeNull();

		let stopFailed = run(sessionOf(42, targetsFor(7)), { type: "stop-started", generationId: 7 }).state;
		stopFailed = run(stopFailed, {
			type: "stop-settled",
			generationId: 7,
			outcome: { outcome: "failed", reason: "Generation could not be stopped." },
		}).state;
		stopFailed = exhaust(stopFailed, 7);
		stopFailed = run(stopFailed, interrupted(7)).state;
		expect(firstActiveGenerationSessionFailure(stopFailed)?.reason).toBe("Generation could not be stopped.");
	});

	test("a resumed connection keeps a Stop failure in view", () => {
		let state = run(sessionOf(42, targetsFor(7)), interrupted(7)).state;
		state = run(state, { type: "stop-started", generationId: 7 }).state;
		state = run(state, {
			type: "stop-settled",
			generationId: 7,
			outcome: { outcome: "failed", reason: "Generation could not be stopped." },
		}).state;
		state = run(state, { type: "connection-resumed" }).state;
		// Reject a tab switch dismissing a notice it has nothing to do with.
		expect(firstActiveGenerationSessionFailure(state)?.reason).toBe("Generation could not be stopped.");
	});

	test("a Generation the server no longer lists ends only once its stream stays lost", () => {
		// Reject dropping a just-accepted Generation an older read missed.
		expect(hasActiveGenerationSessions(run(sessionOf(42, targetsFor(7)), observed([])).state)).toBe(true);
		// Reject cancelling a quick reconnect that may still replay how the Generation ended.
		const reconnecting = run(sessionOf(42, targetsFor(7)), interrupted(7)).state;
		expect(hasActiveGenerationSessions(run(reconnecting, observed([])).state)).toBe(true);
		// Reject a Chat writing forever behind a proxy that never recovers.
		const lost = exhaust(sessionOf(42, targetsFor(7)), 7);
		expect(hasActiveGenerationSessions(run(lost, observed([])).state)).toBe(false);
	});

	test("a Chat left by observing another one is reopened without its old notice or slowed retries", () => {
		let state = exhaust(sessionOf(42, targetsFor(7)), 7);
		state = run(state, { type: "targets-observed", conversationId: 43, targets: [] }).state;
		state = run(state, observed([7])).state;
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();
		// A fresh budget: the first failure after returning reconnects quickly and reports nothing.
		for (let attempt = 0; attempt < MAX_SESSION_RECONNECTS; attempt += 1) state = run(state, interrupted(7)).state;
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();
	});

	test("leaving a Chat retires its stream notice, even after a resumed connection", () => {
		let state = exhaust(sessionOf(42, targetsFor(7)), 7);
		state = run(state, { type: "connection-resumed" }).state;
		state = run(state, { type: "conversation-switched" }).state;
		state = run(state, observed([7])).state;
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();
	});

	for (const rearm of ["observed liveness", "a resumed connection"] as const)
		test(`${rearm} during reconnection keeps the next failure from giving up`, () => {
			let state = sessionOf(42, targetsFor(7));
			for (let attempt = 0; attempt < MAX_SESSION_RECONNECTS; attempt += 1) state = run(state, interrupted(7)).state;
			state = run(
				state,
				rearm === "observed liveness"
					? { type: "event-observed", generationId: 7, eventId: 1, event: contentEvent("back") }
					: { type: "connection-resumed" },
			).state;
			// Reject a failure from before the network came back exhausting the budget.
			state = run(state, interrupted(7)).state;
			expect(firstActiveGenerationSessionFailure(state)).toBeNull();
		});

	test("a settled Stop ends the Generation whatever its stream is doing, and a failed one reports why", () => {
		let state = sessionOf(42, targetsFor(7, 8, 9));
		// 8 waits to reconnect and 9 retries slowly: neither stream may deliver the stopped frame soon.
		state = run(state, interrupted(8)).state;
		state = exhaust(state, 9);
		for (const generationId of [7, 8, 9]) {
			state = run(state, { type: "stop-started", generationId }).state;
			expect(hasPendingGenerationStop(state)).toBe(true);
			state = run(state, { type: "stop-settled", generationId, outcome: { outcome: "stopped", generationIds: [generationId] } }).state;
		}
		expect(hasPendingGenerationStop(state)).toBe(false);
		expect(hasActiveGenerationSessions(state)).toBe(false);

		const live = sessionOf(42, targetsFor(7));
		const failure = run(live, { type: "stop-started", generationId: 7 }).state;
		const failedStop = run(failure, {
			type: "stop-settled",
			generationId: 7,
			outcome: { outcome: "failed", reason: "Unreachable." },
		}).state;
		expect(firstActiveGenerationSessionFailure(failedStop)?.reason).toBe("Unreachable.");
		expect(hasActiveGenerationSessions(failedStop)).toBe(true);
	});

	test("a Stop that succeeds after the stream was reported lost retires the notice", () => {
		let state = sessionOf(42, targetsFor(7));
		state = run(state, { type: "stop-started", generationId: 7 }).state;
		state = exhaust(state, 7);
		expect(firstActiveGenerationSessionFailure(state)).not.toBeNull();
		state = run(state, { type: "stop-settled", generationId: 7, outcome: { outcome: "stopped", generationIds: [7] } }).state;
		// Reject a toast saying the stream was lost for a Generation the writer stopped.
		expect(firstActiveGenerationSessionFailure(state)).toBeNull();
	});

	test("a Stop that did not stop a Generation leaves it to report how it ended", () => {
		let state = sessionOf(42, targetsFor(7, 8));
		state = run(state, { type: "stop-all-started" }).state;
		// 7 settled on its own first, so Stop All stopped only 8.
		state = run(state, { type: "stop-all-settled", outcome: { outcome: "stopped", generationIds: [8] } }).state;
		expect(hasActiveGenerationSessions(state)).toBe(true);
		state = run(state, {
			type: "subscription-settled",
			generationId: 7,
			result: { outcome: "failed", reason: "The provider request failed with HTTP 500." },
		}).state;
		// Reject hiding the provider failure behind the Stop.
		expect(firstActiveGenerationSessionFailure(state)?.reason).toBe("The provider request failed with HTTP 500.");

		let single = sessionOf(42, targetsFor(9));
		single = run(single, { type: "stop-started", generationId: 9 }).state;
		single = run(single, { type: "stop-settled", generationId: 9, outcome: { outcome: "not-found" } }).state;
		expect(hasActiveGenerationSessions(single)).toBe(true);
		expect(hasPendingGenerationStop(single)).toBe(false);
	});

	test("a Stop the server cannot find ends a Generation whose stream stays lost", () => {
		let state = exhaust(sessionOf(42, targetsFor(7)), 7);
		state = run(state, { type: "stop-started", generationId: 7 }).state;
		state = run(state, { type: "stop-settled", generationId: 7, outcome: { outcome: "not-found" } }).state;
		// Reject leaving the writer no way out of a Generation the server has forgotten.
		expect(hasActiveGenerationSessions(state)).toBe(false);
	});

	test("Stop All ends every Generation the server stopped, even one observed after the click", () => {
		let state = sessionOf(42, targetsFor(7, 8));
		state = run(state, { type: "stop-all-started" }).state;
		state = run(state, observed([7, 8, 9])).state;
		state = run(state, { type: "stop-all-settled", outcome: { outcome: "stopped", generationIds: [7, 8, 9] } }).state;
		expect(hasActiveGenerationSessions(state)).toBe(false);
	});

	test("Stop All applies across the collection", () => {
		let state = sessionOf(42, targetsFor(7, 8));

		const started = run(state, { type: "stop-all-started" });
		state = started.state;
		expect(hasPendingGenerationStop(state)).toBe(true);

		state = run(state, { type: "stop-all-settled", outcome: { outcome: "stopped", generationIds: [7, 8] } }).state;
		expect(hasPendingGenerationStop(state)).toBe(false);
		expect(hasActiveGenerationSessions(state)).toBe(false);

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

	test("a left Chat is no longer generating, and is again when reopened", () => {
		// Closing only the local streams, and replaying discarded text on return, are checked through the runner.
		let state = sessionOf(42, targetsFor(7, 8));
		state = run(state, { type: "event-observed", generationId: 7, eventId: 5, event: contentEvent("kept") }).state;
		state = run(state, { type: "conversation-switched" }).state;
		expect(hasActiveGenerationSessions(state)).toBe(false);
		expect(hasActiveGenerationSessions(run(state, observed([7, 8])).state)).toBe(true);
	});

	test.each(["failed", "applied", "stopped"] as const)(
		"a live session missing from a refreshed snapshot still observes its %s terminal outcome",
		(outcome) => {
			const accepted = run(createGenerationSessions(), observed([7]));
			const refreshed = run(accepted.state, observed([]));
			expect(refreshed.state.sessions.has(7)).toBe(true);
			expect(refreshed.effects).toEqual([]);
			const result = outcome === "failed" ? { outcome, reason: "The provider request failed with HTTP 401." } : { outcome };
			const settled = run(refreshed.state, { type: "subscription-settled", generationId: 7, result });
			expect(hasActiveGenerationSessions(settled.state)).toBe(false);
			expect(firstActiveGenerationSessionFailure(settled.state)?.reason ?? null).toBe(
				outcome === "failed" ? "The provider request failed with HTTP 401." : null,
			);
			expect(run(settled.state, { type: "subscription-settled", generationId: 7, result }).state).toBe(settled.state);
			expect(run(settled.state, { type: "errors-acknowledged" }).state.sessions.get(7)?.error).toBeNull();
		},
	);

	test("returning to a Chat resumes only the Generations the server still runs", () => {
		let state = sessionOf(42, targetsFor(7, 8, 9));
		state = run(state, { type: "subscription-settled", generationId: 7, result: { outcome: "applied" } }).state;
		state = exhaust(state, 9, "Server restarted.");
		// Generation 9's lost stream cannot supply a terminal result, so the snapshot settles it.
		state = run(state, observed([7, 8])).state;
		state = run(state, { type: "conversation-switched" }).state;
		state = run(state, observed([8])).state;
		expect(hasActiveGenerationSessions(state)).toBe(true);
		state = run(state, { type: "subscription-settled", generationId: 8, result: { outcome: "applied" } }).state;
		// Reject 7 or 9 coming back as generating.
		expect(hasActiveGenerationSessions(state)).toBe(false);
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
