import { installFetch } from "./test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { GenerationStreamDelta, GenerationStreamState } from "./conversation-stream";
import { SSE_HEARTBEAT_MS } from "../shared/contract/sse";

const originalFetch = globalThis.fetch;
const { startConversationGeneration, stopConversationGeneration, stopAllConversationGenerations } = await import("./conversation");
const { generationStreamAdapter, subscribeConversationGeneration } = await import("./conversation-stream");

const eventStream = { headers: { "content-type": "text/event-stream" } };

const closedWithoutTerminal = { outcome: "interrupted" as const, reason: expect.stringContaining("closed without a terminal frame") };

const attemptTarget = {
	conversationId: 42,
	generationId: 7,
	messageId: 9,
	variantId: 10,
} as const;

const terminalPayload = <Payload extends object>(payload: Payload): string => JSON.stringify({ ...attemptTarget, ...payload });

// The page state an interruption reports; the suite shares no DOM.
const pageGlobals = { document: { visibilityState: "hidden" }, navigator: { onLine: false } };
const savedGlobals = Object.fromEntries(Object.keys(pageGlobals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
beforeEach(() => {
	for (const [name, value] of Object.entries(pageGlobals))
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
});

afterEach(() => {
	jest.useRealTimers();
	globalThis.fetch = originalFetch;
	for (const [name, descriptor] of Object.entries(savedGlobals)) {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
		else Object.defineProperty(globalThis, name, descriptor);
	}
});

describe("server-owned Generation client", () => {
	test("batches a burst of stream observations before notifying the view", async () => {
		const release = Promise.withResolvers<void>();
		const observedBatch = Promise.withResolvers<number>();
		const observations: number[] = [];
		const encoder = new TextEncoder();
		installFetch(
			async () =>
				new Response(
					new ReadableStream({
						async start(controller) {
							for (const id of [1, 2, 3]) {
								controller.enqueue(encoder.encode(`id: ${id}\nevent: generation\ndata: {"type":"content","text":"${id}"}\n\n`));
								await Promise.resolve();
							}
							await release.promise;
							controller.enqueue(encoder.encode(`event: complete\ndata: ${terminalPayload({ outcome: "applied", latestEventId: 3 })}\n\n`));
							controller.close();
						},
					}),
					eventStream,
				),
		);
		const subscription = generationStreamAdapter.subscribe({
			...attemptTarget,
			afterEventId: 0,
			signal: new AbortController().signal,
			onEvent: ({ eventId }) => {
				observations.push(eventId);
				if (observations.length === 1) queueMicrotask(() => observedBatch.resolve(observations.length));
			},
			onState() {},
		});
		try {
			expect(await observedBatch.promise).toBe(3);
		} finally {
			release.resolve();
			await subscription;
		}
		expect(observations).toEqual([1, 2, 3]);
	});

	test("subscribes to the final events route, decodes split SSE frames, and returns completion", async () => {
		const encoder = new TextEncoder();
		const chunks = [
			'id: 1\nevent: generation\ndata: {"type":"content","text":"Hel',
			'lo"}\n\nid: 2\nevent: generation\ndata: {"type":"reasoning","text":"plan"}\n\n',
			'id: 3\nevent: generation\ndata: {"type":"finished","finishReason":"stop"}\n\n',
			`event: complete\ndata: ${terminalPayload({ outcome: "applied", latestEventId: 3 })}\n\n`,
		];
		let requestUrl = "";
		installFetch(async (input) => {
			requestUrl = String(input);
			return new Response(
				new ReadableStream({
					start(controller) {
						for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});

		const deltas: GenerationStreamDelta[] = [];
		const result = await subscribeConversationGeneration(42, 7, {
			messageId: 9,
			variantId: 10,
			onDelta: (delta) => deltas.push(delta),
		});

		expect(requestUrl).toBe("/api/conversations/42/generations/7/events");
		expect(deltas).toEqual([
			{ type: "content", text: "Hello" },
			{ type: "reasoning", text: "plan" },
			{ type: "finished", finishReason: "stop" },
		]);
		expect(result).toEqual({ outcome: "applied" });
	});

	test("an unterminated terminal frame remains an interrupted subscription", async () => {
		installFetch(
			async () => new Response(`event: complete\ndata: ${terminalPayload({ outcome: "applied", latestEventId: 3 })}\n`, eventStream),
		);
		const result = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
		expect(result.outcome).toBe("interrupted");
	});

	test("a terminal frame settles the subscription though the response stays open", async () => {
		const encoder = new TextEncoder();
		installFetch(
			async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(encoder.encode(`event: complete\ndata: ${terminalPayload({ outcome: "applied", latestEventId: 3 })}\n\n`));
						},
					}),
					eventStream,
				),
		);
		// Reject waiting for the watchdog when a proxy never closes the response.
		expect(await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} })).toEqual({
			outcome: "applied",
		});
	}, 1_000);

	test("frames after the terminal frame in the same chunk are ignored", async () => {
		const deltas: GenerationStreamDelta[] = [];
		installFetch(
			async () =>
				new Response(
					`event: complete\ndata: ${terminalPayload({ outcome: "applied", latestEventId: 3 })}\n\n` +
						'id: 4\nevent: generation\ndata: {"type":"content","text":"late"}\n\n' +
						`event: stopped\ndata: ${terminalPayload({ outcome: "stopped" })}\n\n`,
					eventStream,
				),
		);
		const result = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: (delta) => deltas.push(delta) });
		expect(result).toEqual({ outcome: "applied" });
		expect(deltas).toEqual([]);
	});

	test("accepts CR-only SSE framing", async () => {
		installFetch(
			async () => new Response(`event: complete\rdata: ${terminalPayload({ outcome: "applied", latestEventId: 3 })}\r\r`, eventStream),
		);
		const result = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
		expect(result.outcome).toBe("applied");
	});

	test("does not turn malformed or non-terminal frames into visible Generation state", async () => {
		installFetch(
			async () =>
				new Response("event: generation\ndata: {not-json}\n\nevent: message\ndata: {}\n\n", {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		);

		const deltas: GenerationStreamDelta[] = [];
		const result = await subscribeConversationGeneration(42, 7, {
			messageId: 9,
			variantId: 10,
			onDelta: (delta) => deltas.push(delta),
		});
		expect(deltas).toEqual([]);
		expect(result).toEqual(closedWithoutTerminal);
	});

	test("starts acceptance through JSON and leaves event observation to a separate request", async () => {
		let requestUrl = "";
		let requestBody = "";
		installFetch(async (input, init) => {
			requestUrl = String(input);
			requestBody = String(init?.body);
			return new Response(
				JSON.stringify({
					outcome: "accepted",
					generationId: 7,
					conversationId: 42,
					messageId: 9,
					variantId: 10,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const result = await startConversationGeneration(42, { kind: "send", expectedRevision: 3, content: "Keep going." });
		expect(requestUrl).toBe("http://localhost/api/conversations/42/generations");
		expect(requestBody).toBe(JSON.stringify({ kind: "send", expectedRevision: 3, content: "Keep going." }));
		expect(result).toEqual({
			outcome: "available",
			value: {
				outcome: "accepted",
				generationId: 7,
				conversationId: 42,
				messageId: 9,
				variantId: 10,
			},
		});
	});

	test("ignores duplicated and out-of-order numbered Generation frames", async () => {
		installFetch(
			async () =>
				new Response(
					'id: 2\nevent: generation\ndata: {"type":"content","text":"B"}\n\n' +
						'id: 1\nevent: generation\ndata: {"type":"content","text":"A"}\n\n' +
						'id: 2\nevent: generation\ndata: {"type":"content","text":"duplicate"}\n\n' +
						'id: 3\nevent: generation\ndata: {"type":"finished","finishReason":"stop"}\n\n' +
						`event: complete\ndata: ${terminalPayload({ outcome: "applied", latestEventId: 3 })}\n\n`,
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				),
		);

		const deltas: GenerationStreamDelta[] = [];
		const result = await subscribeConversationGeneration(42, 7, {
			messageId: 9,
			variantId: 10,
			onDelta: (delta) => deltas.push(delta),
		});
		expect(deltas).toEqual([
			{ type: "content", text: "B" },
			{ type: "finished", finishReason: "stop" },
		]);
		expect(result).toEqual({ outcome: "applied" });
	});

	test("uses the typed JSON routes for each generation start and stop command", async () => {
		const requestUrls: string[] = [];
		installFetch(async (input) => {
			requestUrls.push(String(input));
			const url = String(input);
			if (url.endsWith("/stop") || url.endsWith("/stop-all")) {
				return Response.json({ outcome: "stopped", generationId: 7, generationIds: [7] });
			}
			return Response.json({
				outcome: "accepted",
				generationId: 7,
				conversationId: 42,
				messageId: 9,
				variantId: 10,
			});
		});

		await startConversationGeneration(42, { kind: "send", expectedRevision: 3, content: "Keep going." });
		await startConversationGeneration(42, { kind: "sibling", messageId: 9 });
		await startConversationGeneration(42, { kind: "continuation", expectedRevision: 3 });
		await stopConversationGeneration(42, 7);
		await stopAllConversationGenerations(42);

		expect(requestUrls).toEqual([
			"http://localhost/api/conversations/42/generations",
			"http://localhost/api/conversations/42/generations",
			"http://localhost/api/conversations/42/generations",
			"http://localhost/api/conversations/42/generations/7/stop",
			"http://localhost/api/conversations/42/generations/stop-all",
		]);
	});

	describe("the session stream interface", () => {
		test("the production adapter resumes from the requested position and reports event positions", async () => {
			let requestUrl = "";
			const stream =
				'id: 4\nevent: generation\ndata: {"type":"content","text":"Resumed."}\n\n' +
				'event: state\ndata: {"outcome":"active-state","generationId":7,"conversationId":42,"messageId":9,"variantId":10,"content":"Resumed.","reasoning":"","latestEventId":5,"status":"active"}\n\n' +
				`event: complete\ndata: ${terminalPayload({ outcome: "applied", latestEventId: 5 })}\n\n`;
			installFetch(async (input) => {
				requestUrl = String(input);
				return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
			});

			const observations: { eventId: number; text: string }[] = [];
			const states: number[] = [];
			const order: string[] = [];
			const result = await generationStreamAdapter.subscribe({
				conversationId: 42,
				generationId: 7,
				messageId: 9,
				variantId: 10,
				afterEventId: 3,
				signal: new AbortController().signal,
				onEvent: ({ eventId, event }) => {
					order.push("event");
					if (event.type === "content") observations.push({ eventId, text: event.text });
				},
				onState: (state) => {
					order.push("state");
					states.push(state.latestEventId);
				},
			});

			expect(requestUrl).toBe("/api/conversations/42/generations/7/events?after=3");
			expect(observations).toEqual([{ eventId: 4, text: "Resumed." }]);
			expect(states).toEqual([5]);
			expect(order).toEqual(["event", "state"]);
			expect(result).toEqual({ outcome: "applied" });
		});

		test("generation frames without a stream position never reach the session observer", async () => {
			installFetch(
				async () =>
					new Response(
						'event: generation\ndata: {"type":"content","text":"Unpositioned."}\n\n' +
							'id: 1\nevent: generation\ndata: {"type":"content","text":"Positioned."}\n\n',
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			);

			const observations: number[] = [];
			const result = await generationStreamAdapter.subscribe({
				conversationId: 42,
				generationId: 7,
				messageId: 9,
				variantId: 10,
				afterEventId: 0,
				signal: new AbortController().signal,
				onEvent: ({ eventId }) => observations.push(eventId),
				onState: () => {},
			});

			expect(observations).toEqual([1]);
			expect(result).toEqual(closedWithoutTerminal);
		});

		test("a typed error status response is a server-declared outcome; an opaque one is an interruption", async () => {
			installFetch(
				async () =>
					new Response(JSON.stringify({ outcome: "not-found" }), { status: 404, headers: { "content-type": "application/json" } }),
			);
			const missing = await generationStreamAdapter.subscribe({
				conversationId: 42,
				generationId: 7,
				messageId: 9,
				variantId: 10,
				afterEventId: 0,
				signal: new AbortController().signal,
				onEvent: () => {},
				onState: () => {},
			});
			expect(missing).toEqual({ outcome: "not-found" });

			installFetch(
				async () =>
					new Response("", { status: 502, statusText: "Bad Gateway", headers: { "content-type": "text/plain", via: "1.1 proxy" } }),
			);
			const unreachable = await generationStreamAdapter.subscribe({
				conversationId: 42,
				generationId: 7,
				messageId: 9,
				variantId: 10,
				afterEventId: 0,
				signal: new AbortController().signal,
				onEvent: () => {},
				onState: () => {},
			});
			// The reason names the status and who answered, so a proxy's failure is told from the server's.
			expect(unreachable).toEqual({
				outcome: "interrupted" as const,
				reason: expect.stringContaining("could not open: HTTP 502 Bad Gateway (text/plain, via 1.1 proxy, empty body)"),
			});
		});

		test("a proxy page answered as success, or an error body that cannot be read, still names what answered", async () => {
			installFetch(async () => new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } }));
			const signIn = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
			// Reject reporting a sign-in page as a stream that closed without a terminal frame.
			expect(signIn).toEqual({
				outcome: "interrupted" as const,
				reason: expect.stringContaining('other than an event stream: HTTP 200 (text/html, body "<html>Sign in</html>")'),
			});

			installFetch(
				async () =>
					new Response(
						new ReadableStream({
							pull(controller) {
								controller.error(new TypeError("aborted"));
							},
						}),
						{ status: 502, headers: { "content-type": "text/plain" } },
					),
			);
			const unreadable = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
			// Reject calling a body the client never finished reading empty.
			expect(unreadable).toEqual({
				outcome: "interrupted" as const,
				reason: expect.stringContaining("HTTP 502  (text/plain, body unreadable)"),
			});
		});

		test("a rejected answer whose body never ends is diagnosed from what arrived, without waiting for the watchdog", async () => {
			jest.useFakeTimers();
			installFetch(
				async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode("<html>Sign in"));
							},
						}),
						{ headers: { "content-type": "text/html" } },
					),
			);
			const subscription = subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
			await new Promise((resolve) => setImmediate(resolve));
			jest.advanceTimersByTime(2_000);
			expect(await subscription).toEqual({ outcome: "interrupted" as const, reason: expect.stringContaining('body "<html>Sign in…"') });
		}, 1_000);

		test("a rejected answer that sends no body in time is not reported as empty", async () => {
			jest.useFakeTimers();
			installFetch(
				async () => new Response(new ReadableStream({ start() {} }), { status: 502, headers: { "content-type": "text/plain" } }),
			);
			const subscription = subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
			await new Promise((resolve) => setImmediate(resolve));
			jest.advanceTimersByTime(2_000);
			expect(await subscription).toEqual({
				outcome: "interrupted" as const,
				reason: expect.stringContaining("(text/plain, no body within 2.0 s)"),
			});
		}, 1_000);

		test("a huge rejected answer is previewed from its first KiB and the rest is never read", async () => {
			let pulls = 0;
			let cancelled = false;
			const chunk = new TextEncoder().encode(`<html>${"x".repeat(64 * 1024)}`);
			installFetch(
				async () =>
					new Response(
						new ReadableStream(
							{
								pull(controller) {
									pulls += 1;
									controller.enqueue(chunk);
								},
								cancel() {
									cancelled = true;
								},
							},
							{ highWaterMark: 0 },
						),
						{ status: 200, headers: { "content-type": "text/html" } },
					),
			);
			const result = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
			expect(result).toEqual({ outcome: "interrupted" as const, reason: expect.stringMatching(/body "<html>x{154}…"/) });
			// Reject reading on to the end of a body only its first KiB is shown from.
			expect(pulls).toBe(1);
			expect(cancelled).toBe(true);
		}, 1_000);

		test("a rejected answer of blank bytes is not reported as empty", async () => {
			installFetch(async () => new Response("\n\n", { status: 502, headers: { "content-type": "text/plain" } }));
			const result = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
			expect(result).toEqual({ outcome: "interrupted" as const, reason: expect.stringContaining("(text/plain, 2 blank bytes)") });
		});

		test("an observer that throws closes the body before the retry", async () => {
			let cancelled = false;
			installFetch(
				async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('id: 1\nevent: generation\ndata: {"type":"content","text":"A"}\n\n'));
							},
							cancel() {
								cancelled = true;
							},
						}),
						eventStream,
					),
			);
			const result = await subscribeConversationGeneration(42, 7, {
				messageId: 9,
				variantId: 10,
				onDelta: () => {
					throw new Error("observer broke");
				},
			});
			expect(result).toEqual({ outcome: "interrupted" as const, reason: expect.stringContaining("observer broke") });
			// Reject leaving a connection open behind every retry.
			expect(cancelled).toBe(true);
		});

		test("the event-stream media type is matched exactly, ignoring case and parameters", async () => {
			const frame = `event: complete\ndata: ${terminalPayload({ outcome: "applied", latestEventId: 3 })}\n\n`;
			installFetch(async () => new Response(frame, { headers: { "content-type": "Text/Event-Stream; charset=utf-8" } }));
			expect(await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} })).toEqual({
				outcome: "applied",
			});
			installFetch(async () => new Response(frame, { headers: { "content-type": "text/event-streamx" } }));
			expect(await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} })).toEqual({
				outcome: "interrupted" as const,
				reason: expect.stringContaining("other than an event stream"),
			});
		});

		test("a resumed stream that drops before any new event reports the position it resumed from", async () => {
			let pulls = 0;
			installFetch(
				async () =>
					new Response(
						new ReadableStream({
							pull(controller) {
								if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(": keep-alive\n\n"));
								else controller.error(new TypeError("network error"));
							},
						}),
						eventStream,
					),
			);
			const result = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, afterEventId: 12, onDelta: () => {} });
			expect(result).toEqual({ outcome: "interrupted" as const, reason: expect.stringContaining("last event 12") });
		});

		test("a stream that drops mid-flight reports the error and how far it got", async () => {
			let pulls = 0;
			installFetch(
				async () =>
					new Response(
						new ReadableStream({
							pull(controller) {
								if (pulls++ === 0)
									controller.enqueue(new TextEncoder().encode('id: 1\nevent: generation\ndata: {"type":"content","text":"A"}\n\n'));
								else controller.error(new TypeError("network error"));
							},
						}),
						eventStream,
					),
			);
			const result = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
			expect(result).toEqual({
				outcome: "interrupted" as const,
				reason: expect.stringContaining("dropped (TypeError: network error; 1 frames, last event 1"),
			});
			// Reject losing whether the writer had switched away or lost the network.
			expect(result).toEqual({ outcome: "interrupted" as const, reason: expect.stringContaining("Page hidden, offline.") });
		});

		test("a stream that goes silent past the heartbeats is abandoned instead of hanging", async () => {
			jest.useFakeTimers();
			const fetched = Promise.withResolvers<void>();
			installFetch(async () => {
				fetched.resolve();
				return new Response(new ReadableStream({ start() {} }), eventStream);
			});
			const subscription = subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => {} });
			await fetched.promise;
			await Promise.resolve();
			jest.advanceTimersByTime(3 * SSE_HEARTBEAT_MS);
			expect(await subscription).toEqual({ outcome: "interrupted" as const, reason: expect.stringContaining("went silent for 45.0 s") });
		}, 1_000);
	});

	describe("shared schema decoding at the stream seam", () => {
		test("decodes every normalized Generation event kind before the callback sees it", async () => {
			const frames: GenerationStreamDelta[] = [
				{ type: "content", text: "Hello" },
				{ type: "reasoning", text: "Thinking." },
				{ type: "usage", usage: { inputTokens: 4, totalTokens: 4 } },
				{ type: "finished", finishReason: "length" },
				{ type: "failed", kind: "inactivity", message: "The provider went quiet." },
			];
			const stream =
				frames.map((frame, index) => `id: ${index + 1}\nevent: generation\ndata: ${JSON.stringify(frame)}\n\n`).join("") +
				`event: error\ndata: ${terminalPayload({ outcome: "failed", reason: "The provider went quiet." })}\n\n`;
			installFetch(
				async () =>
					new Response(stream, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
			);

			const deltas: GenerationStreamDelta[] = [];
			const result = await subscribeConversationGeneration(42, 7, {
				messageId: 9,
				variantId: 10,
				onDelta: (delta) => deltas.push(delta),
			});

			expect(deltas).toEqual(frames);
			expect(result).toEqual({ outcome: "failed", reason: "The provider went quiet." });
		});

		test("carries the model a failed Generation sent Images to", async () => {
			const imageModel = { connectionProfileId: 3, modelId: "vision-model" };
			installFetch(
				async () =>
					new Response(
						`event: error
data: ${terminalPayload({ outcome: "failed", reason: "Images unsupported.", imageModel })}

`,
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			);
			const result = await subscribeConversationGeneration(42, 7, { messageId: 9, variantId: 10, onDelta: () => undefined });
			expect(result).toEqual({ outcome: "failed", reason: "Images unsupported.", imageModel });
		});

		test("drops generation frames that fail the shared event schema", async () => {
			const stream = [
				'event: generation\ndata: {"type":"content"}\n\n',
				'event: generation\ndata: {"type":"usage","usage":{"inputTokens":"4"}}\n\n',
				'event: generation\ndata: {"type":"finished","finishReason":"STOP"}\n\n',
				'event: generation\ndata: {"type":"failed","kind":"mystery","message":"x"}\n\n',
				'id: 5\nevent: generation\ndata: {"type":"content","text":"Valid."}\n\n',
			].join("");
			installFetch(
				async () =>
					new Response(stream, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
			);

			const deltas: GenerationStreamDelta[] = [];
			const result = await subscribeConversationGeneration(42, 7, {
				messageId: 9,
				variantId: 10,
				onDelta: (delta) => deltas.push(delta),
			});

			expect(deltas).toEqual([{ type: "content", text: "Valid." }]);
			expect(result).toEqual(closedWithoutTerminal);
		});

		test("decodes the authoritative state snapshot through the shared schema", async () => {
			const state: GenerationStreamState = {
				outcome: "active-state",
				generationId: 7,
				conversationId: 42,
				messageId: 9,
				variantId: 10,
				content: "Checkpointed.",
				reasoning: "",
				latestEventId: 4,
				status: "active",
			};
			const failed: GenerationStreamState = { ...state, status: "failed", reason: "The provider went quiet." };
			const failedWithoutReason = { ...state, status: "failed" };
			const stream =
				"event: state\ndata: " +
				JSON.stringify(state) +
				"\n\n" +
				'event: state\ndata: {"outcome":"active-state","generationId":"7"}\n\n' +
				"event: state\ndata: " +
				JSON.stringify(failedWithoutReason) +
				"\n\n" +
				"event: state\ndata: " +
				JSON.stringify(failed) +
				"\n\n";
			installFetch(
				async () =>
					new Response(stream, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
			);

			const states: GenerationStreamState[] = [];
			const result = await subscribeConversationGeneration(42, 7, {
				messageId: 9,
				variantId: 10,
				onDelta: () => {},
				onState: (decoded) => states.push(decoded),
			});

			expect(states).toEqual([state, failed]);
			expect(result).toEqual(closedWithoutTerminal);
		});

		test("rejects state and terminal frames for a different attempt target", async () => {
			const foreignState: GenerationStreamState = {
				outcome: "active-state",
				generationId: 8,
				conversationId: 42,
				messageId: 9,
				variantId: 10,
				content: "Wrong attempt.",
				reasoning: "Wrong reasoning.",
				latestEventId: 4,
				status: "active",
			};
			const foreignFrames = [
				`event: state\ndata: ${JSON.stringify(foreignState)}\n\n`,
				'event: complete\ndata: {"outcome":"applied","conversationId":42,"generationId":7,"messageId":99,"variantId":10,"latestEventId":4}\n\n',
				'event: stopped\ndata: {"outcome":"stopped","conversationId":42,"generationId":7,"messageId":9,"variantId":99}\n\n',
				'event: error\ndata: {"outcome":"failed","reason":"Wrong attempt.","conversationId":42,"generationId":8,"messageId":9,"variantId":10}\n\n',
			];
			for (const stream of foreignFrames) {
				installFetch(
					async () =>
						new Response(stream, {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						}),
				);

				const states: GenerationStreamState[] = [];
				const result = await subscribeConversationGeneration(42, 7, {
					messageId: 9,
					variantId: 10,
					onDelta: () => {},
					onState: (state) => states.push(state),
				});

				expect(states).toEqual([]);
				expect(result).toEqual(closedWithoutTerminal);
			}
		});

		test("decodes stopped and failure terminal frames through the shared schemas", async () => {
			installFetch(
				async () =>
					new Response(`event: stopped\ndata: ${terminalPayload({ outcome: "stopped" })}\n\n`, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
			);
			const stopped = await subscribeConversationGeneration(42, 7, {
				messageId: 9,
				variantId: 10,
				onDelta: () => {},
			});
			expect(stopped).toEqual({ outcome: "stopped", generationId: 7 });

			installFetch(
				async () =>
					new Response(`event: error\ndata: ${terminalPayload({ outcome: "not-found" })}\n\n`, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
			);
			const notFound = await subscribeConversationGeneration(42, 7, {
				messageId: 9,
				variantId: 10,
				onDelta: () => {},
			});
			expect(notFound).toEqual({ outcome: "not-found" });

			installFetch(
				async () =>
					new Response('event: error\ndata: {"outcome":"expired"}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } }),
			);
			const unknownOutcome = await subscribeConversationGeneration(42, 7, {
				messageId: 9,
				variantId: 10,
				onDelta: () => {},
			});
			expect(unknownOutcome).toEqual(closedWithoutTerminal);
		});
	});
});
