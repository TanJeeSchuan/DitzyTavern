import { describe, expect, test } from "bun:test";
import { openInitializedDatabase } from "../database/database";
import { processStateFor } from "../application/process-state";
import { gracefullyShutdownGenerations } from "./generation-recovery";
import { generationRuntimeFor, GenerationRuntimeRegistry, type CheckpointOutput } from "./generation-runtime";

describe("Generation runtime", () => {
	test("retries a failed cadence checkpoint on forced flush", () => {
		let attempts = 0;
		const runtime = new GenerationRuntimeRegistry().start({
			generationId: 1,
			conversationId: 1,
			messageId: 1,
			variantId: 1,
			startedAt: "2026-09-05T00:00:00Z",
			checkpoint: { eventInterval: 1 },
			onCheckpoint: () => {
				attempts += 1;
				if (attempts === 1) throw new Error("Checkpoint unavailable.");
			},
		});
		runtime.publish({ type: "content", text: "Keep this." });
		runtime.flushCheckpoint();
		expect(attempts).toBe(2);
		runtime.flushCheckpoint();
		expect(attempts).toBe(2);
	});

	test("a failed final checkpoint prevents cancellation and preserves retryable output", () => {
		let unavailable = true;
		const effects: string[] = [];
		const runtime = new GenerationRuntimeRegistry().start({
			generationId: 1,
			conversationId: 1,
			messageId: 1,
			variantId: 1,
			startedAt: "2026-09-05T00:00:00Z",
			onCheckpoint: (output) => {
				if (unavailable) throw new Error("Checkpoint unavailable.");
				effects.push(output.contentDelta);
			},
			onStop: () => effects.push("cancelled"),
		});
		runtime.publish({ type: "content", text: "Keep this." });
		expect(() => runtime.dispatch({ type: "request-stop" })).toThrow("Checkpoint unavailable.");
		expect(effects).toEqual([]);
		unavailable = false;
		runtime.dispatch({ type: "request-stop" });
		expect(effects).toEqual(["Keep this.", "cancelled"]);
	});

	test("rejects a duplicate active generation id", () => {
		const registry = new GenerationRuntimeRegistry();
		const input = {
			generationId: 7,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
		};
		registry.start(input);

		expect(() => registry.start(input)).toThrow("Generation runtime id 7 is already active; duplicate start is an invariant violation.");
	});

	test("fans one ordered provider stream out to multiple subscribers", () => {
		const registry = new GenerationRuntimeRegistry();
		const runtime = registry.start({
			generationId: 7,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
		});
		const first: number[] = [];
		const second: number[] = [];
		runtime.subscribe(0, (event) => first.push(event.eventId));
		runtime.publish({ type: "content", text: "one" });
		runtime.publish({ type: "content", text: "two" });
		runtime.subscribe(1, (event) => second.push(event.eventId));
		runtime.publish({ type: "finished", finishReason: "stop" });

		expect(first).toEqual([1, 2, 3]);
		expect(second).toEqual([2, 3]);
		expect(runtime.state.content).toBe("onetwo");
		expect(runtime.state.latestEventId).toBe(3);
	});

	test("sends authoritative state when the requested replay position expired", () => {
		const registry = new GenerationRuntimeRegistry();
		const runtime = registry.start({
			generationId: 8,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
		});
		const originalLimit = GenerationRuntimeRegistry.MAX_RETAINED_EVENTS;
		// Keep the production bound untouched; publishing more than the bound
		// still exercises the exact unavailable-replay branch.
		for (let index = 0; index < originalLimit + 3; index += 1) {
			runtime.publish({ type: "content", text: "x" });
		}
		const states: string[] = [];
		const events: number[] = [];
		const subscription = runtime.subscribe(
			1,
			(event) => events.push(event.eventId),
			(state) => states.push(state.content),
		);
		expect(subscription.replayAvailable).toBe(false);
		expect(states).toEqual(["x".repeat(originalLimit + 3)]);
		expect(events).toEqual([]);
	});

	test("a disconnected subscriber leaves provider output available to a reconnect", () => {
		const registry = new GenerationRuntimeRegistry();
		let stopped = false;
		const runtime = registry.start({
			generationId: 9,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
			onStop: () => {
				stopped = true;
			},
		});
		const disconnected: number[] = [];
		const subscription = runtime.subscribe(0, (event) => disconnected.push(event.eventId));
		subscription.close();
		runtime.publish({ type: "content", text: "still running" });
		const replayed: number[] = [];
		runtime.subscribe(0, (event) => replayed.push(event.eventId));
		expect(stopped).toBe(false);
		expect(disconnected).toEqual([]);
		expect(replayed).toEqual([1]);
	});

	test("checkpoints visible streams at a bounded cadence and can be flushed deterministically", () => {
		const checkpoints: CheckpointOutput[] = [];
		const runtime = new GenerationRuntimeRegistry().start({
			generationId: 10,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
			checkpoint: { eventInterval: 2, intervalMs: 0 },
			onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
		});
		runtime.publish({ type: "content", text: "one" });
		runtime.publish({ type: "reasoning", text: "think" });
		expect(checkpoints).toEqual([{ contentOffset: 0, contentDelta: "one", reasoningOffset: 0, reasoningDelta: "think", latestEventId: 2 }]);
		runtime.publish({ type: "content", text: "two" });
		runtime.flushCheckpoint();
		expect(checkpoints.at(-1)).toEqual({ contentOffset: 3, contentDelta: "two", reasoningOffset: 5, reasoningDelta: "", latestEventId: 3 });
	});

	test("a cadence checkpoint waits for the other half of a surrogate pair", () => {
		const checkpoints: CheckpointOutput[] = [];
		const runtime = new GenerationRuntimeRegistry().start({
			generationId: 15,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
			checkpoint: { eventInterval: 1, intervalMs: 0 },
			onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
		});
		const emoji = "\u{1F600}";
		runtime.publish({ type: "content", text: `a${emoji[0]}` });
		expect(checkpoints).toEqual([]);
		runtime.publish({ type: "content", text: `${emoji[1]}b` });
		expect(checkpoints).toEqual([
			{ contentOffset: 0, contentDelta: `a${emoji}b`, reasoningOffset: 0, reasoningDelta: "", latestEventId: 2 },
		]);
	});

	test("the default cadence checkpoints a long stream once per 64 deltas, not per delta", () => {
		const checkpoints: number[] = [];
		let now = 0;
		const runtime = new GenerationRuntimeRegistry().start({
			generationId: 15,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
			checkpoint: { now: () => now },
			onCheckpoint: ({ latestEventId }) => checkpoints.push(latestEventId),
		});
		for (let index = 1; index <= 4000; index += 1) {
			now += 10;
			runtime.publish({ type: "content", text: "x" });
		}
		expect(checkpoints.length).toBe(62);
		expect(checkpoints.at(-1)).toBe(3968);
	});

	test("a slow stream checkpoints on the interval instead, so at most one second stays unpersisted", () => {
		const checkpoints: number[] = [];
		let now = 0;
		const runtime = new GenerationRuntimeRegistry().start({
			generationId: 16,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
			checkpoint: { now: () => now },
			onCheckpoint: ({ latestEventId }) => checkpoints.push(latestEventId),
		});
		for (let index = 1; index <= 400; index += 1) {
			now += 200;
			runtime.publish({ type: "content", text: "x" });
		}
		expect(checkpoints.length).toBeLessThanOrEqual(81);
		expect(400 - (checkpoints.at(-1) ?? 0)).toBeLessThanOrEqual(5);
	});

	test("expires terminal replay state while the process is idle", () => {
		let now = Date.now();
		let expired = 0;
		const database = openInitializedDatabase({ path: ":memory:" });
		const registry = generationRuntimeFor(database);
		const runtime = registry.start({
			generationId: 12,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
			checkpoint: { now: () => now },
			onRetentionExpired: () => {
				expired += 1;
			},
		});
		runtime.complete();

		expect(registry.get(12)).toBeDefined();
		now += GenerationRuntimeRegistry.TERMINAL_REPLAY_RETENTION_MS + 1;
		// The process-state sweep tick is the idle expiry driver; no request touches the registry.
		processStateFor(database).sweep(now);

		expect(expired).toBe(1);
		expect(registry.get(12)).toBeUndefined();
		processStateFor(database).dispose();
		database.close();
	});

	test("complete and failed terminals flush sub-cadence output first", () => {
		for (const terminal of ["complete", "failed"] as const) {
			const checkpoints: Array<{ reasoning: string; latestEventId: number }> = [];
			const runtime = new GenerationRuntimeRegistry().start({
				generationId: terminal === "complete" ? 13 : 14,
				conversationId: 3,
				messageId: 12,
				variantId: 18,
				startedAt: "2026-08-27T00:00:00.000Z",
				checkpoint: { eventInterval: 99, intervalMs: 0 },
				onCheckpoint: ({ reasoningDelta, latestEventId }) => checkpoints.push({ reasoning: reasoningDelta, latestEventId }),
			});
			runtime.publish({ type: "reasoning", text: "final thought" });
			if (terminal === "complete") runtime.complete();
			else runtime.fail({ reason: "provider disconnected" });

			expect(checkpoints).toEqual([
				{
					reasoning: "final thought",
					latestEventId: terminal === "complete" ? 1 : 2,
				},
			]);
		}
	});

	test("stop flushes the latest output, aborts the provider, and wins a terminal race", () => {
		const checkpoints: CheckpointOutput[] = [];
		const checkpointCountsAtStop: number[] = [];
		const runtime = new GenerationRuntimeRegistry().start({
			generationId: 11,
			conversationId: 3,
			messageId: 12,
			variantId: 18,
			startedAt: "2026-08-27T00:00:00.000Z",
			checkpoint: { eventInterval: 99, intervalMs: 0 },
			onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
			onStop: () => checkpointCountsAtStop.push(checkpoints.length),
		});

		runtime.publish({ type: "content", text: "partial" });
		runtime.dispatch({ type: "request-stop" });

		expect(checkpoints).toEqual([{ contentOffset: 0, contentDelta: "partial", reasoningOffset: 0, reasoningDelta: "", latestEventId: 1 }]);
		expect(runtime.state.status).toBe("active");

		// Provider frames and terminal callbacks can arrive after AbortSignal is
		// observed. They must not append output or replace the explicit Stop.
		runtime.publish({ type: "content", text: "late" });
		runtime.fail({ reason: "late provider failure" });
		runtime.complete();
		runtime.dispatch({ type: "commit-stop" });
		runtime.dispatch({ type: "commit-stop" });

		expect(runtime.state.status).toBe("stopped");
		expect(runtime.state.content).toBe("partial");
		expect(checkpoints).toHaveLength(1);
		expect(checkpointCountsAtStop).toEqual([1]);
	});

	test("graceful shutdown flushes and stops the application registry", async () => {
		const database = openInitializedDatabase({ path: ":memory:" });
		const registry = generationRuntimeFor(database);
		const generationId = 91_234;
		registry.remove(generationId);
		let stopped = false;
		const checkpoints: string[] = [];
		try {
			const runtime = registry.start({
				generationId,
				conversationId: 3,
				messageId: 12,
				variantId: 18,
				startedAt: "2026-08-27T00:00:00.000Z",
				checkpoint: { eventInterval: 99, intervalMs: 0 },
				onCheckpoint: ({ contentDelta }) => checkpoints.push(contentDelta),
				onStop: () => {
					stopped = true;
				},
			});
			runtime.publish({ type: "content", text: "production partial" });

			await gracefullyShutdownGenerations(database);

			expect(checkpoints).toEqual(["production partial"]);
			expect(stopped).toBe(true);
		} finally {
			registry.remove(generationId);
			processStateFor(database).dispose();
			database.close();
		}
	});

	test("shutdown waits for detached work before releasing retained state", async () => {
		const database = openInitializedDatabase({ path: ":memory:" });
		const registry = generationRuntimeFor(database);
		const work = Promise.withResolvers<void>();
		let released = false;
		let shutdownFinished = false;
		registry.track(work.promise);
		registry.start({
			generationId: 1,
			conversationId: 1,
			messageId: 1,
			variantId: 1,
			startedAt: new Date().toISOString(),
			onRetentionExpired: () => {
				released = true;
			},
		});
		const shutdown = gracefullyShutdownGenerations(database).then(() => {
			shutdownFinished = true;
		});
		await Promise.resolve();
		expect(shutdownFinished).toBe(false);
		expect(released).toBe(false);
		work.resolve();
		await shutdown;
		expect(released).toBe(true);
		processStateFor(database).dispose();
		database.close();
	});

	test("drain refuses new work and joins cancelled work before releasing state", async () => {
		let released = false;
		let cancelled = false;
		const registry = new GenerationRuntimeRegistry();
		const work = Promise.withResolvers<void>();
		registry.track(work.promise);
		const runtime = registry.start({
			generationId: 1,
			conversationId: 1,
			messageId: 1,
			variantId: 1,
			startedAt: new Date().toISOString(),
			onStop: () => {
				cancelled = true;
			},
			onRetentionExpired: () => {
				released = true;
			},
		});
		const draining = registry.drain();
		expect(cancelled).toBe(true);
		expect(released).toBe(false);
		expect(() => registry.assertAccepting()).toThrow("shutting down");
		runtime.publish({ type: "content", text: "late provider output" });
		work.resolve();
		await draining;
		expect(released).toBe(true);
		expect(registry.get(1)).toBeUndefined();
		expect(runtime.state.content).toBe("");
		expect(runtime.state.status).toBe("stopped");
	});
});
