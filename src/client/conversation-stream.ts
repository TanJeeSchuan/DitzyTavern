import { createParser } from "eventsource-parser";
// @approved
// The Conversation JSON routes use the typed Eden client. This module owns
//  the resumable Generation SSE protocol.
// eventsource-parser owns SSE framing, comments, and partial frames. This module
// owns HTTP status and network failure mapping, target and cursor checks, and
// terminal outcomes; every frame payload is decoded
// against the shared Generation event vocabulary
// (src/shared/contract/generation-events) before an application callback or
// stream result sees it, so a malformed payload can never masquerade as a
// trusted Generation event.

import {
	generationAppliedPayload,
	generationEvent,
	generationFailurePayload,
	generationStatePayload,
	generationStoppedPayload,
	generationSubscriptionFailurePayload,
	matchesGenerationAttemptTarget,
	type GenerationAttemptTarget,
	type GenerationEvent,
	type GenerationImageModel,
	type GenerationStatePayload,
} from "../shared/contract/generation-events";
import { SSE_HEARTBEAT_MS } from "../shared/contract/sse";
import { decodeWirePayload } from "./lib/wire-decode";

export type GenerationStreamResult =
	| { outcome: "applied" }
	| { outcome: "stopped"; generationId?: number }
	| { outcome: "not-found" }
	// @approved
	// A server-declared terminal failure: the error frame or typed error
	//  response carries the authoritative reason and the Generation is over.
	| { outcome: "not-playable" | "failed" | "invalid" | "conflict"; reason: string; imageModel?: GenerationImageModel }
	// @approved
	// The subscription itself was interrupted (network drop, stream ended
	//  without a terminal frame, undecodable status response). The Generation
	// may still be server-active; observers reconnect from their cursor.
	| { outcome: "interrupted"; reason: string };

// @approved
// Stream deltas are the shared normalized Generation event union, and state
//  snapshots are the shared state payload: server production and client
// consumption use one schema-owned vocabulary.
export type GenerationStreamDelta = GenerationEvent;
export type GenerationStreamState = GenerationStatePayload;

// @approved
// The session stream interface every Generation observation adapter
//  satisfies: the production SSE adapter below, and the fake adapters used by
// the session runner and wiring tests. The adapter owns transport framing;
// the session machine owns what the observations mean.
interface GenerationStreamObservation {
	// @approved
	// The stream position the event was observed at; the session machine
	//  keeps it as the reconnection cursor.
	eventId: number;
	event: GenerationEvent;
}

export interface GenerationStreamSubscription {
	conversationId: number;
	generationId: number;
	messageId: number;
	variantId: number;
	// @approved
	// Resume position: the latest event position the observer already
	//  processed. The server replays after it or answers with an
	// authoritative state snapshot.
	afterEventId: number;
	signal: AbortSignal;
	onEvent: (observation: GenerationStreamObservation) => void;
	onState: (state: GenerationStreamState) => void;
}

export interface GenerationStreamAdapter {
	subscribe(request: GenerationStreamSubscription): Promise<GenerationStreamResult>;
}

// @approved
// A GET subscription is deliberately separate from POST acceptance. Reloads
//  and navigation can reconnect with the last observed event position without
// contacting the provider or creating another Generation.
export async function subscribeConversationGeneration(
	conversationId: number,
	generationId: number,
	input: {
		messageId: number;
		variantId: number;
		afterEventId?: number;
		signal?: AbortSignal;
		onDelta: (event: GenerationStreamDelta, eventId: number) => void;
		onState?: (state: GenerationStreamState) => void;
	},
): Promise<GenerationStreamResult> {
	const query = new URLSearchParams();
	if (input.afterEventId !== undefined) query.set("after", String(input.afterEventId));
	const suffix = query.size === 0 ? "" : `?${query.toString()}`;
	const started = performance.now();
	// The server sends a byte every heartbeat, so a stream that stays silent
	// past several of them is dead even when no proxy closed it.
	const silence = new AbortController();
	let silenceTimer: ReturnType<typeof setTimeout> | undefined;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	const heard = () => {
		clearTimeout(silenceTimer);
		silenceTimer = setTimeout(() => {
			silence.abort();
			void reader?.cancel().catch(() => undefined);
		}, STREAM_SILENCE_MS);
	};
	// Every interruption names what failed, when, and the page's state, so a
	// writer's report of one can name its cause.
	const interrupted = (what: string): GenerationStreamResult => ({
		outcome: "interrupted",
		reason: `The Generation stream ${what} after ${seconds(performance.now() - started)}.${pageState()}`,
	});
	heard();
	try {
		let response: Response;
		try {
			response = await fetch(`/api/conversations/${conversationId}/generations/${generationId}/events${suffix}`, {
				method: "GET",
				signal: input.signal === undefined ? silence.signal : AbortSignal.any([input.signal, silence.signal]),
			});
		} catch (error) {
			return interrupted(
				silence.signal.aborted ? `got no response for ${seconds(STREAM_SILENCE_MS)}` : `request failed (${String(error)})`,
			);
		}
		if (!response.ok) {
			// @approved
			// The subscription never opened. A typed error response is a
			//  server-declared outcome (the Generation is not observable); anything
			// else is an interruption the observer may recover from.
			const body = await readBody(response);
			// Only a whole body can be a typed answer; a preview cut short is evidence, not an outcome.
			const declared = body?.ended === true ? decodeWirePayload(generationSubscriptionFailurePayload, parseStreamPayload(body.text)) : null;
			if (declared !== null) {
				return declared.outcome === "not-found" ? { outcome: "not-found" } : { outcome: declared.outcome, reason: declared.reason };
			}
			return interrupted(`could not open: HTTP ${response.status} ${response.statusText} (${describeResponse(response, body)})`);
		}
		// A proxy's sign-in or error page can answer 200; it is not a stream to parse.
		if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") {
			return interrupted(
				`opened as something other than an event stream: HTTP ${response.status} (${describeResponse(response, await readBody(response))})`,
			);
		}
		if (response.body === null) return interrupted("opened without a body");
		reader = response.body.getReader();
		return await consumeGenerationStream(reader, {
			...input,
			heard,
			interrupted: (what) => interrupted(silence.signal.aborted ? `went silent for ${seconds(STREAM_SILENCE_MS)}; ${what}` : what),
			target: { conversationId, generationId, messageId: input.messageId, variantId: input.variantId },
		});
	} finally {
		clearTimeout(silenceTimer);
	}
}

// Three heartbeats of silence: one late heartbeat is not a dead stream.
const STREAM_SILENCE_MS = 3 * SSE_HEARTBEAT_MS;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

// The headers that tell Bun's answer from a proxy's: Vite and tailscale answer with their own.
const describeResponse = (response: Response, body: BodyPreview | null) => {
	const text = body?.text.replace(/\s+/g, " ").trim();
	return [
		response.headers.get("content-type") ?? "no content-type",
		...["server", "via"].flatMap((name) => (response.headers.has(name) ? [`${name} ${response.headers.get(name)}`] : [])),
		body === null
			? "body unreadable"
			: body.bytes === 0
				? body.ended
					? "empty body"
					: `no body within ${seconds(PREVIEW_MS)}`
				: text === ""
					? `${body.bytes} blank bytes`
					: `body "${text!.slice(0, 160)}${body.ended && text!.length <= 160 ? "" : "…"}"`,
	].join(", ");
};

// Reads what follows a terminal frame to its end, giving up after 1 s.
const drain = (reader: ReadableStreamDefaultReader<Uint8Array>) => {
	const cutoff = setTimeout(() => void reader.cancel().catch(() => undefined), 1_000);
	void (async () => {
		try {
			while (!(await reader.read()).done);
		} catch {
			/* the cutoff or a dropped connection ends it */
		} finally {
			clearTimeout(cutoff);
		}
	})();
};

// Enough of a rejected answer to diagnose it: at most 1 KiB or 2 s, then
// the rest is dropped. `ended` says the whole body arrived. null when
// nothing could be read.
type BodyPreview = { text: string; ended: boolean; bytes: number };
const PREVIEW_MS = 2_000;
const readBody = async (response: Response): Promise<BodyPreview | null> => {
	if (response.body === null) return { text: "", ended: true, bytes: 0 };
	const reader = response.body.getReader();
	let timedOut = false;
	const deadline = setTimeout(() => {
		timedOut = true;
		void reader.cancel().catch(() => undefined);
	}, PREVIEW_MS);
	// One byte past the preview tells a body that ended at 1 KiB from one that went on.
	const kept = new Uint8Array(1_025);
	let bytes = 0;
	const preview = (ended: boolean): BodyPreview => ({
		text: new TextDecoder().decode(kept.subarray(0, Math.min(bytes, 1_024))),
		ended,
		bytes,
	});
	try {
		while (bytes < kept.length) {
			const next = await reader.read();
			if (next.done) return preview(!timedOut);
			const taken = next.value.subarray(0, kept.length - bytes);
			kept.set(taken, bytes);
			bytes += taken.length;
		}
		void reader.cancel().catch(() => undefined);
		return preview(false);
	} catch {
		return bytes === 0 ? null : preview(false);
	} finally {
		clearTimeout(deadline);
	}
};

const pageState = () => ` Page ${document.visibilityState}, ${navigator.onLine ? "online" : "offline"}.`;

// @approved
// The SSE data line is the transport's JSON parse target; the decoded value
//  is only trusted after a shared contract schema accepts it.
const parseStreamPayload = (serialized: string): JsonValue | null => {
	try {
		// @approved
		// SAFETY: JSON.parse produces exactly the JsonValue vocabulary above; the
		//  value is still untrusted until the shared schema decode accepts it.
		return JSON.parse(serialized) as JsonValue;
	} catch {
		return null;
	}
};

async function consumeGenerationStream(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	input: {
		target: GenerationAttemptTarget;
		onDelta: (event: GenerationStreamDelta, eventId: number) => void;
		onState?: (state: GenerationStreamState) => void;
		afterEventId?: number;
		heard: () => void;
		interrupted: (what: string) => GenerationStreamResult;
	},
): Promise<GenerationStreamResult> {
	const decoder = new TextDecoder();
	let result: GenerationStreamResult | null = null;
	// The server replays only after the requested position.
	let lastEventId = input.afterEventId ?? 0;
	let frames = 0;
	let lastData = performance.now();
	const progress = () => `${frames} frames, last event ${lastEventId}, last data ${seconds(performance.now() - lastData)} before`;
	const parser = createParser({
		onEvent: ({ event: eventType, id, data }) => {
			// The first validated terminal frame is final, even mid-chunk.
			if (result !== null) return;
			frames += 1;
			const frameId = id === undefined ? undefined : Number(id);
			if (frameId !== undefined && (!Number.isSafeInteger(frameId) || frameId < 1)) return;
			const payload = parseStreamPayload(data);
			if (payload === null) return;
			if (eventType === "generation") {
				const event = decodeWirePayload(generationEvent, payload);
				if (event === null) return;
				// @approved
				// The route numbers every generation frame; a frame without a usable
				//  position cannot join the ordered stream the session machine tracks.
				if (frameId === undefined || frameId <= lastEventId) return;
				lastEventId = frameId;
				input.onDelta(event, lastEventId);
				return;
			}
			if (eventType === "state") {
				const state = decodeWirePayload(generationStatePayload, payload);
				if (state === null || !matchesGenerationAttemptTarget(input.target, state)) return;
				lastEventId = Math.max(lastEventId, state.latestEventId);
				input.onState?.(state);
				return;
			}
			if (eventType === "complete") {
				const applied = decodeWirePayload(generationAppliedPayload, payload);
				if (applied !== null && matchesGenerationAttemptTarget(input.target, applied)) {
					result = { outcome: "applied" };
				}
				return;
			}
			if (eventType === "stopped") {
				const stopped = decodeWirePayload(generationStoppedPayload, payload);
				if (stopped !== null && matchesGenerationAttemptTarget(input.target, stopped)) {
					result = { outcome: "stopped", generationId: stopped.generationId };
				}
				return;
			}
			if (eventType === "error") {
				const failure = decodeWirePayload(generationFailurePayload, payload);
				if (failure === null || !matchesGenerationAttemptTarget(input.target, failure)) return;
				if (failure.outcome === "not-found") result = { outcome: "not-found" };
				else if (failure.outcome === "failed") result = { outcome: "failed", reason: failure.reason, imageModel: failure.imageModel };
				else result = { outcome: failure.outcome, reason: failure.reason };
			}
		},
	});
	try {
		while (true) {
			const next = await reader.read();
			parser.feed(decoder.decode(next.value, { stream: !next.done }));
			if (next.done) break;
			// The outcome is known at the terminal frame. The server closes right
			// after it; a proxy may hold the response open, so it is cut off soon.
			if (result !== null) {
				drain(reader);
				return result;
			}
			input.heard();
			lastData = performance.now();
		}
	} catch (error) {
		// A throwing observer leaves the body open; close it before the retry opens another.
		void reader.cancel().catch(() => undefined);
		return result ?? input.interrupted(`dropped (${String(error)}; ${progress()})`);
	}
	reader.releaseLock();

	return result ?? input.interrupted(`closed without a terminal frame (${progress()})`);
}

// @approved
// The production adapter: session observation over the resumable SSE stream.
// Observations arrive in 16 ms batches so token speed cannot dictate render
// speed. Snapshots and subscription settlement flush the preceding events first.
export const generationStreamAdapter: GenerationStreamAdapter = {
	async subscribe(request) {
		const pending: GenerationStreamObservation[] = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const flush = () => {
			clearTimeout(timer);
			timer = undefined;
			for (const observation of pending.splice(0)) if (!request.signal.aborted) request.onEvent(observation);
		};
		try {
			return await subscribeConversationGeneration(request.conversationId, request.generationId, {
				messageId: request.messageId,
				variantId: request.variantId,
				afterEventId: request.afterEventId,
				signal: request.signal,
				onDelta: (event, eventId) => {
					pending.push({ eventId, event });
					timer ??= setTimeout(flush, 16);
				},
				onState: (state) => {
					flush();
					request.onState(state);
				},
			});
		} finally {
			flush();
		}
	},
};

// @approved
//  JSON value vocabulary for payloads parsed at the fetch boundary. Only
// JSON scalars, arrays, and plain objects can appear; the type is the
// transport seams' parse target before shared contract schemas decode the
// payload into trusted data.

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
