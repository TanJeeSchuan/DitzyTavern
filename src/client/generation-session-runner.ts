// @approved
// The session runner: a framework-free coordinator between the pure
//  Generation session machine and its effects. Every machine transition
// returns ordered effects; this runner is the only component that executes
// them — opening and closing subscriptions through the injected stream
// adapter (the production SSE adapter or a fake one), feeding Variant
// streams, and requesting authoritative Conversation refreshes.
// The React hook wires hosts onto this runner; it owns no session behavior.

import type { GenerationStreamAdapter, GenerationStreamResult } from "./conversation-stream";
import {
	createGenerationSessions,
	reduceGenerationSessions,
	type GenerationSessionEffect,
	type GenerationSessionsAction,
	type GenerationSessionsState,
	type GenerationSessionTarget,
} from "./generation-sessions";
import type { StoryVariant } from "./story";
import type { VariantStreams } from "./story/variant-streams";

// @approved
// The host surfaces the runner's outward effects. Story effects go to the
//  host's Variant streams, beside story state; refresh requests go to the
// authoritative Conversation read.
export interface GenerationSessionRunnerHost {
	adapter: GenerationStreamAdapter;
	streams: VariantStreams;
	getVariant: (messageId: number, variantId: number) => StoryVariant | undefined;
	// Resolves to the refreshed Active Generation targets, or null when the read did not land.
	refreshConversation: (conversationId: number, signal: AbortSignal) => Promise<readonly GenerationSessionTarget[] | null>;
}

export interface GenerationSessionRunner {
	dispatch: (action: GenerationSessionsAction) => boolean;
	getSnapshot: () => GenerationSessionsState;
	subscribe: (listener: () => void) => () => void;
	// @approved
	// Closes every live local subscription. This is teardown only: it never
	//  reaches a Stop command, so navigation and unmounting can never cancel a
	// server-owned Active Generation.
	dispose: () => void;
}

export function createGenerationSessionRunner(host: GenerationSessionRunnerHost): GenerationSessionRunner {
	let state = createGenerationSessions();
	const controllers = new Map<number, AbortController>();
	const listeners = new Set<() => void>();
	let disposed = false;
	const retainStreams = () =>
		host.streams.retain(
			new Set(
				[...state.sessions.values()]
					.filter((session) => session.conversationId === state.activeConversationId && session.terminal === null)
					.map((session) => session.generationId),
			),
		);
	type Refresh = { controller: AbortController; timer: ReturnType<typeof setTimeout> | null; requested: boolean };
	let refresh: Refresh | null = null;

	const cancelRefresh = (): void => {
		if (refresh === null) return;
		refresh.controller.abort();
		if (refresh.timer !== null) clearTimeout(refresh.timer);
		refresh = null;
	};

	const refreshConversation = (conversationId: number): void => {
		if (refresh !== null) {
			refresh.requested = true;
			return;
		}
		const pending: Refresh = { controller: new AbortController(), timer: null, requested: false };
		refresh = pending;
		const attempt = async (delay = 250): Promise<void> => {
			pending.requested = false;
			try {
				const targets = await host.refreshConversation(conversationId, pending.controller.signal);
				if (pending.controller.signal.aborted) return;
				// Reconcile against the read itself: a summary equal to the cached one
				// never reaches the view, but can still settle a session that gave up.
				if (targets !== null) dispatch({ type: "targets-observed", conversationId, targets });
				retainStreams();
				if (pending.requested) void attempt();
				else refresh = null;
			} catch {
				if (pending.controller.signal.aborted) return;
				pending.timer = setTimeout(() => {
					pending.timer = null;
					void attempt(Math.min(delay * 2, 2_000));
				}, delay);
			}
		};
		void attempt();
	};

	const getSnapshot = (): GenerationSessionsState => state;

	const subscribe = (listener: () => void): (() => void) => {
		if (disposed) return () => {};
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	};

	const notify = (): void => {
		if (disposed) return;
		for (const listener of listeners) listener();
	};

	const dispatch = (action: GenerationSessionsAction): boolean => {
		if (disposed) return false;
		const transition = reduceGenerationSessions(state, action);
		if (transition.state === state) {
			if (action.type === "targets-observed") retainStreams();
			return false;
		}
		const switched = transition.state.activeConversationId !== state.activeConversationId;
		if (switched) cancelRefresh();
		state = transition.state;
		if (action.type === "conversation-switched") host.streams.clear();
		else if (switched || action.type === "targets-observed") retainStreams();
		notify();
		for (const effect of transition.effects) runEffect(effect);
		return true;
	};

	const runEffect = (effect: GenerationSessionEffect): void => {
		switch (effect.kind) {
			case "subscribe": {
				// @approved
				// One controller per subscription; a re-subscription closes any
				//  leftover stream for the same Generation first.
				const previous = controllers.get(effect.generationId);
				previous?.abort();
				const controller = new AbortController();
				controllers.set(effect.generationId, controller);
				const open = () =>
					void host.adapter
						.subscribe({
							conversationId: effect.conversationId,
							generationId: effect.generationId,
							messageId: effect.messageId,
							variantId: effect.variantId,
							afterEventId: effect.afterEventId,
							signal: controller.signal,
							onEvent: (observation) => {
								if (controller.signal.aborted) return;
								dispatch({
									type: "event-observed",
									generationId: effect.generationId,
									eventId: observation.eventId,
									event: observation.event,
								});
							},
							onState: (payload) => {
								if (controller.signal.aborted) return;
								dispatch({
									type: "state-observed",
									generationId: effect.generationId,
									state: payload,
								});
							},
						})
						.catch((error: Error): GenerationStreamResult => ({
							outcome: "interrupted",
							reason: `Generation subscription threw: ${String(error)}.`,
						}))
						.then((result: GenerationStreamResult) => {
							if (controllers.get(effect.generationId) === controller) controllers.delete(effect.generationId);
							if (!controller.signal.aborted) dispatch({ type: "subscription-settled", generationId: effect.generationId, result });
						});
				if (effect.delayMs === 0) open();
				else {
					const timer = setTimeout(open, effect.delayMs);
					controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
				}
				return;
			}
			case "unsubscribe": {
				const controller = controllers.get(effect.generationId);
				if (controller !== undefined) {
					controller.abort();
					controllers.delete(effect.generationId);
				}
				return;
			}
			case "refresh-conversation":
				refreshConversation(effect.conversationId);
				return;
			case "story":
				host.streams.observe(effect, host.getVariant(effect.messageId, effect.variantId));
				return;
		}
	};

	return {
		dispatch,
		getSnapshot,
		subscribe,
		dispose: () => {
			if (disposed) return;
			cancelRefresh();
			for (const controller of controllers.values()) controller.abort();
			controllers.clear();
			// @approved
			// Detach the machine as well: a surface that stops observing loses
			//  its live subscriptions and text; a later surface reattaches from
			// its page checkpoint instead of resuming dead "subscribing" rows.
			// The detach updates silently: disposal itself never notifies, and
			// later work cannot reach subscribers.
			const transition = reduceGenerationSessions(state, { type: "conversation-switched" });
			state = transition.state;
			host.streams.clear();
			listeners.clear();
			disposed = true;
		},
	};
}
