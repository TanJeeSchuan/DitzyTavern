// @approved
//  The client Generation owner: one pure state machine holds the local request
// through acceptance, then sessions keyed by Generation ID own subscription phases, event cursors, stop state,
// errors, and terminal handling for every Active Generation the browser
// observes. The machine is deliberately not a durable-state owner: it holds
// no accumulated story model, it addresses story effects by Message and
// Variant id, and every terminal outcome requests an authoritative
// Conversation refresh instead of settling durable state locally.
// The reducer is pure and returns ordered effects; the session runner
// (generation-session-runner) executes them against the production SSE
// adapter or a fake one, and the React hook only wires snapshots, commands,
// and story dispatches into it.

import type {
	GenerationAttemptTarget,
	GenerationEvent,
	GenerationImageModel,
	GenerationStatePayload,
	GenerationStatus,
} from "../shared/contract/generation-events";
import { awaitsGenerationAcceptance, generationStartAt, reduceGenerationStart, type GenerationStart, type GenerationStartEvent } from "./generation-start";
import type { GenerationStreamResult } from "./conversation-stream";

// @approved
//  One authoritative snapshot target: the server-owned identity of an Active
// Generation's provisional Variant. It derives from the canonical attempt
// target (ADR-0032) minus the Conversation id, which the collection tracks
// once per view rather than per target.
export type GenerationSessionTarget = Omit<GenerationAttemptTarget, "conversationId"> & {
	readonly initialEventId?: number;
};

// Subscription lifecycle of one observed Generation:
// - `subscribing`: a subscribe effect is outstanding (opening or reconnecting).
// - `observing`: events or an authoritative snapshot have flowed.
// - `detached`: the view left the Chat; the session awaits reconciliation
//   to reattach.
// - `terminal`: a terminal outcome was observed; the session is inert until
//   a Conversation switch garbage-collects it.
type GenerationSessionPhase = "subscribing" | "observing" | "detached" | "terminal";

export type GenerationSessionTerminal =
	| { outcome: "applied" }
	| { outcome: "stopped" }
	| { outcome: "not-found" }
	| { outcome: "failed"; reason: string; imageModel?: GenerationImageModel };

interface GenerationSession {
	readonly conversationId: number;
	readonly generationId: number;
	readonly messageId: number;
	readonly variantId: number;
	readonly phase: GenerationSessionPhase;
	// @approved
	//  The latest event position this session processed; reconnection resumes
	// after it instead of replaying unconditionally from event zero.
	readonly lastEventId: number;
	// @approved
	//  An explicit Stop command is in flight for this Generation.
	readonly stopPending: boolean;
	// @approved
	//  The latest subscription- or stop-level error, cleared by observed
	// liveness or an acknowledged notice.
	readonly error: string | null;
	readonly terminal: GenerationSessionTerminal | null;
	// Consecutive failed subscriptions without observed liveness; bounds reconnection.
	readonly reconnects: number;
}

export interface GenerationSessionsState {
	readonly start: GenerationStart | null;
	// @approved
	//  The Conversation whose story the collection currently feeds. Events for
	// sessions of any other Conversation are rejected deterministically.
	readonly activeConversationId: number | null;
	readonly sessions: ReadonlyMap<number, GenerationSession>;
}

// @approved
//  The typed Stop command outcome the session machine understands; the hook
// maps the transport's stop results onto it.
export type GenerationStopCommandOutcome =
	// The Generations the command stopped; a Stop All can miss one that settled first.
	| { outcome: "stopped"; generationIds: readonly number[] }
	| { outcome: "not-found" }
	| { outcome: "failed"; reason: string };

export type GenerationSessionsAction =
	// @approved
	//  An authoritative Conversation snapshot was observed; the collection
	// reconciles against its Active Generation targets.
	| { type: "targets-observed"; conversationId: number; targets: readonly GenerationSessionTarget[] }
	| { type: "start-event"; event: GenerationStartEvent }
	// @approved
	//  The view is leaving the current Chat: every live local subscription of
	// the active Conversation detaches (cursors reset), terminal sessions
	// are collected, and no server-owned Generation is ever stopped.
	| { type: "conversation-switched" }
	| { type: "event-observed"; generationId: number; eventId: number; event: GenerationEvent }
	| { type: "state-observed"; generationId: number; state: GenerationStatePayload }
	| { type: "subscription-settled"; generationId: number; result: GenerationStreamResult }
	| { type: "stop-started"; generationId: number }
	| { type: "stop-settled"; generationId: number; outcome: GenerationStopCommandOutcome }
	| { type: "stop-all-started" }
	| { type: "stop-all-settled"; outcome: GenerationStopCommandOutcome }
	// The page is visible or online again: sessions reconnecting retry now, with a fresh budget.
	| { type: "connection-resumed" }
	// @approved
	//  The user moved on (new start, new Stop): session errors stop being news.
	| { type: "errors-acknowledged" };

type GenerationSessionStoryEffect = { kind: "story" } & import("./story/variant-streams").VariantObservation;

export type GenerationSessionEffect =
	// @approved
	//  Open or reopen this Generation's subscription from the given event
	// position (0 for a fresh session, the session cursor for a reattachment).
	| {
			kind: "subscribe";
			conversationId: number;
			generationId: number;
			messageId: number;
			variantId: number;
			afterEventId: number;
			// A reconnection waits this long first, so a restarting server is not hammered.
			delayMs: number;
	  }
	// @approved
	//  Close this Generation's local subscription. This is teardown only: the
	// machine has no stop effect, so navigation and unsubscription can never
	// cancel a server-owned Active Generation.
	| { kind: "unsubscribe"; generationId: number }
	| GenerationSessionStoryEffect
	// @approved
	//  A terminal outcome (or a detached Stop) asks for the authoritative
	// Conversation read; the machine never settles durable state itself.
	| { kind: "refresh-conversation"; conversationId: number };

export interface GenerationSessionsTransition {
	readonly state: GenerationSessionsState;
	readonly effects: readonly GenerationSessionEffect[];
}

// @approved
//  One reconcile/detach step's outcome: the next session map plus the teardown
// effects its changes require.
interface GenerationSessionMapChange {
	sessions: Map<number, GenerationSession>;
	effects: GenerationSessionEffect[];
}

// How many times a lost subscription reconnects without observing any
// liveness before it reports why and slows to one retry each 30 s.
export const MAX_SESSION_RECONNECTS = 5;

// 0.5, 1, 2, 4, 8 s span a server restart; after that a proxy may recover
// without the browser noticing, so retries continue at a slow pace.
const SLOW_RETRY_MS = 30_000;
const reconnectDelayMs = (attempt: number) => attempt > MAX_SESSION_RECONNECTS ? SLOW_RETRY_MS : 500 * 2 ** (attempt - 1);

// A session past its quick reconnects: its stream stays lost, and it shows why.
const lostStream = (session: GenerationSession) => session.reconnects > MAX_SESSION_RECONNECTS;

const subscribeEffect = (session: GenerationSession, delayMs = 0): GenerationSessionEffect => ({
	kind: "subscribe",
	conversationId: session.conversationId,
	generationId: session.generationId,
	messageId: session.messageId,
	variantId: session.variantId,
	afterEventId: session.lastEventId,
	delayMs,
});

export const createGenerationSessions = (): GenerationSessionsState => ({
	activeConversationId: null,
	start: null,
	sessions: new Map(),
});

const unchanged = (state: GenerationSessionsState): GenerationSessionsTransition => ({
	state,
	effects: [],
});

const terminalFromStatus = (state: GenerationStatus): GenerationSessionTerminal | null => {
	switch (state.status) {
		case "active": return null;
		case "complete": return { outcome: "applied" };
		case "stopped": return { outcome: "stopped" };
		case "failed": return { outcome: "failed", reason: state.reason, imageModel: state.imageModel };
	}
};

const livePhases: ReadonlySet<GenerationSessionPhase> = new Set(["subscribing", "observing"]);

// @approved
//  Detach every live session of one Conversation: local subscriptions close
// (unsubscribe effects). Text is released with the Chat, so reattachment starts at a fresh page checkpoint.
const detachConversationSessions = (
	sessions: ReadonlyMap<number, GenerationSession>,
	conversationId: number,
): GenerationSessionMapChange => {
	const next = new Map(sessions);
	const effects: GenerationSessionEffect[] = [];
	for (const [generationId, session] of next) {
		if (session.conversationId !== conversationId || session.terminal !== null) continue;
		next.set(generationId, { ...session, phase: "detached", lastEventId: 0, stopPending: false });
		if (livePhases.has(session.phase)) effects.push({ kind: "unsubscribe", generationId });
	}
	return { sessions: next, effects };
};

const dropTerminalSessions = (
	sessions: ReadonlyMap<number, GenerationSession>,
): Map<number, GenerationSession> => {
	const next = new Map(sessions);
	for (const [generationId, session] of next) {
		if (session.terminal !== null) next.delete(generationId);
	}
	return next;
};

const reconcileTargets = (
	state: GenerationSessionsState,
	action: Extract<GenerationSessionsAction, { type: "targets-observed" }> | { type: "generation-accepted"; target: GenerationAttemptTarget },
): GenerationSessionsTransition => {
	const effects: GenerationSessionEffect[] = [];
	let sessions: Map<number, GenerationSession> = new Map(state.sessions);
	const conversationId = action.type === "generation-accepted" ? action.target.conversationId : action.conversationId;
	const targets: readonly GenerationSessionTarget[] = action.type === "generation-accepted" ? [action.target] : action.targets;

	// @approved
	//  Observing a different Conversation is an implicit switch: detach the
	// previous Conversation's live subscriptions and collect terminal rows.
	if (state.activeConversationId !== conversationId) {
		if (state.activeConversationId !== null) {
			const detached = detachConversationSessions(sessions, state.activeConversationId);
			sessions = detached.sessions;
			effects.push(...detached.effects);
		}
		sessions = dropTerminalSessions(sessions);
	}

	const knownTargets = new Set<number>();
	let changed = state.activeConversationId !== conversationId;
	for (const target of targets) {
		knownTargets.add(target.generationId);
		const existing = sessions.get(target.generationId);
		if (existing !== undefined && existing.conversationId === conversationId) {
			const initialEventId = target.initialEventId ?? 0;
			if (
				existing.terminal === null &&
				initialEventId > existing.lastEventId
			) {
				changed = true;
				sessions.set(target.generationId, {
					...existing,
					lastEventId: initialEventId,
				});
			}
			// A detached session whose Generation is still server-active
			// reattaches from its own cursor.
			if (existing.phase === "detached") {
				changed = true;
				const current = sessions.get(target.generationId) ?? existing;
				sessions.set(target.generationId, { ...current, phase: "subscribing" });
				effects.push(subscribeEffect(current));
			}
			continue;
		}
		const session: GenerationSession = {
			conversationId,
			generationId: target.generationId,
			messageId: target.messageId,
			variantId: target.variantId,
			phase: "subscribing",
			lastEventId: target.initialEventId ?? 0,
			stopPending: false,
			error: null,
			terminal: null,
			reconnects: 0,
		};
		sessions.set(target.generationId, session);
		changed = true;
		effects.push(subscribeEffect(session));
	}
	for (const [generationId, session] of sessions) {
		// A live session the snapshot lacks may be one an older read missed, or
		// one whose terminal frame is still on its way; a stream that stays lost
		// will deliver neither, so the snapshot settles it.
		if (
			action.type === "targets-observed" &&
			session.conversationId === conversationId &&
			session.terminal === null &&
			(session.phase === "detached" || lostStream(session)) &&
			!knownTargets.has(generationId)
		) {
			changed = true;
			sessions.delete(generationId);
			if (livePhases.has(session.phase)) effects.push({ kind: "unsubscribe", generationId });
		}
	}
	if (!changed) return unchanged(state);
	return { state: { ...state, activeConversationId: conversationId, sessions }, effects };
};

const switchConversation = (state: GenerationSessionsState): GenerationSessionsTransition => {
	if (state.activeConversationId === null) return state.start === null ? unchanged(state) : { state: { ...state, start: null }, effects: [] };
	const effects: GenerationSessionEffect[] = [];
	const detached = detachConversationSessions(state.sessions, state.activeConversationId);
	// @approved
	//  Leaving a Conversation is a user-paced action: every session left behind
	// gets a fresh reconnect budget for the eventual return.
	let sessions = detached.sessions;
	for (const [generationId, session] of sessions) {
		if (session.conversationId === state.activeConversationId && (session.reconnects > 0 || session.error !== null)) {
			sessions.set(generationId, { ...session, reconnects: 0, error: null });
		}
	}
	sessions = dropTerminalSessions(sessions);
	effects.push(...detached.effects);
	return { state: { ...state, activeConversationId: null, start: null, sessions }, effects };
};

const activeSession = (
	state: GenerationSessionsState,
	generationId: number,
): GenerationSession | null => {
	const session = state.sessions.get(generationId);
	if (
		session === undefined ||
		state.activeConversationId !== session.conversationId ||
		session.terminal !== null
	) {
		return null;
	}
	return session;
};

// @approved
//  A session that may observe stream traffic: still watching a server-owned
// Active Generation and currently holding a live subscription. Detached
// sessions accept commands (such as Stop) but no observations; reattachment
// is reconcile's job alone.
const observingSession = (
	state: GenerationSessionsState,
	generationId: number,
): GenerationSession | null => {
	const session = activeSession(state, generationId);
	if (session === null || session.phase === "detached") return null;
	return session;
};

const observeEvent = (
	state: GenerationSessionsState,
	action: Extract<GenerationSessionsAction, { type: "event-observed" }>,
): GenerationSessionsTransition => {
	const session = observingSession(state, action.generationId);
	if (session === null || action.eventId <= session.lastEventId) return unchanged(state);
	const next: GenerationSession = {
		...session,
		phase: "observing",
		lastEventId: action.eventId,
		// @approved
		//  Observed liveness clears both the stale-error notice and the
		// reconnect counter.
		error: null,
		reconnects: 0,
	};
	const effects: GenerationSessionEffect[] = [];
	if (action.event.type === "content") {
		effects.push({
			kind: "story", mode: "append", stream: "content",
			messageId: session.messageId,
			variantId: session.variantId,
			text: action.event.text,
			generationId: session.generationId,
			eventId: action.eventId,
		});
	}
	if (action.event.type === "reasoning") {
		effects.push({
			kind: "story", mode: "append", stream: "reasoning",
			messageId: session.messageId,
			variantId: session.variantId,
			text: action.event.text,
			generationId: session.generationId,
			eventId: action.eventId,
		});
	}
	const sessions = new Map(state.sessions);
	sessions.set(action.generationId, next);
	return { state: { ...state, sessions }, effects };
};

const observeState = (
	state: GenerationSessionsState,
	action: Extract<GenerationSessionsAction, { type: "state-observed" }>,
): GenerationSessionsTransition => {
	const session = observingSession(state, action.generationId);
	// @approved
	//  The snapshot must describe the session the transport opened it for.
	if (
		session === null ||
		action.state.conversationId !== session.conversationId ||
		action.state.generationId !== session.generationId ||
		action.state.messageId !== session.messageId ||
		action.state.variantId !== session.variantId
	) {
		return unchanged(state);
	}
	const terminal = terminalFromStatus(action.state);
	const effects: GenerationSessionEffect[] = [
		{
			kind: "story", mode: "replace",
			messageId: session.messageId,
			variantId: session.variantId,
			content: action.state.content,
			generationId: session.generationId,
			eventId: action.state.latestEventId,
			reasoning: action.state.reasoning,
		},
	];
	const next: GenerationSession = {
		...session,
		phase: terminal === null ? "observing" : "terminal",
		lastEventId: Math.max(session.lastEventId, action.state.latestEventId),
		// @approved
		//  A terminal snapshot wins any in-flight Stop request and supersedes
		// stale subscription- or stop-level errors from before the terminal
		// outcome was observed.
		stopPending: terminal === null ? session.stopPending : false,
		error: terminal?.outcome === "failed" ? terminal.reason : null,
		reconnects: 0,
		terminal,
	};
	const sessions = new Map(state.sessions);
	sessions.set(action.generationId, next);
	if (terminal !== null) effects.push({ kind: "refresh-conversation", conversationId: session.conversationId });
	return { state: { ...state, sessions }, effects };
};

const settleSubscription = (
	state: GenerationSessionsState,
	action: Extract<GenerationSessionsAction, { type: "subscription-settled" }>,
): GenerationSessionsTransition => {
	const session = activeSession(state, action.generationId);
	if (session === null || session.phase === "detached") return unchanged(state);
	const effects: GenerationSessionEffect[] = [];
	let next: GenerationSession;
	if (
		action.result.outcome === "applied" ||
		action.result.outcome === "stopped" ||
		action.result.outcome === "not-found"
	) {
		next = {
			...session,
			phase: "terminal",
			stopPending: false,
			error: null,
			terminal: { outcome: action.result.outcome },
		};
	} else if (action.result.outcome === "interrupted") {
		// The subscription was lost, not the Generation: reconnect from the
		// cursor, and the server answers not-found if the Generation is gone. A
		// stream that stays lost reports why, and each slow retry also asks for
		// the authoritative snapshot.
		const reconnects = session.reconnects + 1;
		const lost = reconnects > MAX_SESSION_RECONNECTS;
		const sessions = new Map(state.sessions);
		sessions.set(action.generationId, {
			...session,
			phase: "subscribing",
			reconnects,
			// Reported once per outage: later retries keep a dismissal, or a Stop failure, in place.
			error: reconnects === MAX_SESSION_RECONNECTS + 1 ? session.error ?? `${action.result.reason} Retrying every ${SLOW_RETRY_MS / 1_000} s.` : session.error,
		});
		const reconnect = subscribeEffect(session, reconnectDelayMs(reconnects));
		return { state: { ...state, sessions }, effects: lost ? [reconnect, { kind: "refresh-conversation", conversationId: session.conversationId }] : [reconnect] };
	} else {
		// @approved
		//  A server-declared failure is a terminal outcome, not a lost stream:
		// the provider (or the lifecycle) settled this Generation.
		next = {
			...session,
			phase: "terminal",
			stopPending: false,
			error: action.result.reason,
			terminal: { outcome: "failed", reason: action.result.reason, imageModel: action.result.imageModel },
		};
	}
	effects.push({ kind: "refresh-conversation", conversationId: session.conversationId });
	const sessions = new Map(state.sessions);
	sessions.set(action.generationId, next);
	return { state: { ...state, sessions }, effects };
};

const startStop = (
	state: GenerationSessionsState,
	generationId: number,
): GenerationSessionsTransition => {
	const session = activeSession(state, generationId);
	if (session === null || session.stopPending) return unchanged(state);
	const sessions = new Map(state.sessions);
	sessions.set(generationId, { ...session, stopPending: true });
	return { state: { ...state, sessions }, effects: [] };
};

const startStopAll = (state: GenerationSessionsState): GenerationSessionsTransition => {
	const pending = [...state.sessions.values()].filter(
		(session) =>
			session.conversationId === state.activeConversationId &&
			session.terminal === null &&
			!session.stopPending,
	);
	if (pending.length < 2) return unchanged(state);
	const sessions = new Map(state.sessions);
	for (const session of pending) {
		sessions.set(session.generationId, { ...session, stopPending: true });
	}
	return { state: { ...state, sessions }, effects: [] };
};

const settleStop = (
	state: GenerationSessionsState,
	generationId: number,
	outcome: GenerationStopCommandOutcome,
): GenerationSessionsTransition => {
	const session = state.sessions.get(generationId);
	if (session === undefined || !session.stopPending) return unchanged(state);
	const sessions = new Map(state.sessions);
	const effects = settleStopped(state, sessions, session, outcome);
	return { state: { ...state, sessions }, effects };
};

// The server's Stop answer is authoritative for the Generations it stopped:
// they settle now instead of waiting for a stream that may be reconnecting,
// and their local streams close. Any other, such as one a provider settled
// first, keeps its stream to report how it ended. A Conversation the view
// already left is refreshed when reopened.
const settleStopped = (
	state: GenerationSessionsState,
	sessions: Map<number, GenerationSession>,
	session: GenerationSession,
	outcome: GenerationStopCommandOutcome,
): GenerationSessionEffect[] => {
	if (outcome.outcome === "failed") {
		sessions.set(session.generationId, { ...session, stopPending: false, error: session.terminal === null ? outcome.reason : session.error });
		return [];
	}
	// Not found may mean a provider settled it first, which a live stream still
	// reports; a stream that stays lost never will.
	const stopped = outcome.outcome === "not-found" ? lostStream(session) : outcome.generationIds.includes(session.generationId);
	if (!stopped) {
		sessions.set(session.generationId, { ...session, stopPending: false });
		return [];
	}
	sessions.set(session.generationId, { ...session, stopPending: false, phase: "terminal", terminal: { outcome: outcome.outcome === "not-found" ? "not-found" : "stopped" }, error: null });
	const effects: GenerationSessionEffect[] = livePhases.has(session.phase) ? [{ kind: "unsubscribe", generationId: session.generationId }] : [];
	if (session.conversationId === state.activeConversationId) effects.push({ kind: "refresh-conversation", conversationId: session.conversationId });
	return effects;
};

const settleStopAll = (
	state: GenerationSessionsState,
	outcome: GenerationStopCommandOutcome,
): GenerationSessionsTransition => {
	const sessions = new Map(state.sessions);
	const effects = [...state.sessions.values()]
		// Every Generation the server stopped settles, even one this page began
		// observing after the click.
		.filter((session) => session.stopPending || (outcome.outcome === "stopped" && session.terminal === null && outcome.generationIds.includes(session.generationId)))
		.flatMap((session) => settleStopped(state, sessions, session, outcome));
	const unsubscribes = effects.filter((effect) => effect.kind !== "refresh-conversation");
	const refresh = effects.find((effect) => effect.kind === "refresh-conversation");
	return { state: { ...state, sessions }, effects: refresh === undefined ? unsubscribes : [...unsubscribes, refresh] };
};

const resumeConnection = (state: GenerationSessionsState): GenerationSessionsTransition => {
	const sessions = new Map(state.sessions);
	const effects: GenerationSessionEffect[] = [];
	for (const [generationId, session] of sessions) {
		if (session.conversationId !== state.activeConversationId || session.terminal !== null || session.reconnects === 0) continue;
		// A reconnection waiting or in flight restarts now with a fresh budget,
		// so a failure from before the network came back counts for nothing.
		// The notice stays until the stream shows life or the Generation ends; the slot may hold a Stop failure.
		sessions.set(generationId, { ...session, phase: "subscribing", reconnects: 0 });
		effects.push(subscribeEffect(session));
	}
	return effects.length === 0 ? unchanged(state) : { state: { ...state, sessions }, effects };
};

const acknowledgeErrors = (state: GenerationSessionsState): GenerationSessionsTransition => {
	const sessions = new Map(state.sessions);
	for (const [generationId, session] of sessions) {
		if (session.error !== null) sessions.set(generationId, { ...session, error: null });
	}
	return { state: { ...state, sessions }, effects: [] };
};

export function reduceGenerationSessions(
	state: GenerationSessionsState,
	action: GenerationSessionsAction,
): GenerationSessionsTransition {
	switch (action.type) {
		case "targets-observed":
			return reconcileTargets(state, action);
		case "start-event": {
			const current = state.start ?? generationStartAt(null, action.event.visit);
			const start = reduceGenerationStart(current, action.event);
			if (start === current) return unchanged(state);
			const next = { ...state, start };
			return action.event.type === "start-accepted"
				? reconcileTargets(next, { type: "generation-accepted", target: action.event.target })
				: { state: next, effects: [] };
		}
		case "conversation-switched":
			return switchConversation(state);
		case "event-observed":
			return observeEvent(state, action);
		case "state-observed":
			return observeState(state, action);
		case "subscription-settled":
			return settleSubscription(state, action);
		case "stop-started":
			return startStop(state, action.generationId);
		case "stop-settled":
			return settleStop(state, action.generationId, action.outcome);
		case "stop-all-started":
			return startStopAll(state);
		case "stop-all-settled":
			return settleStopAll(state, action.outcome);
		case "connection-resumed":
			return resumeConnection(state);
		case "errors-acknowledged":
			return acknowledgeErrors(state);
	}
}

// @approved
//  True while a start awaits acceptance or a session is still watching a
// server-owned Active Generation (including reconnection gaps).
export const hasActiveGenerationSessions = (state: GenerationSessionsState): boolean => {
	const start = state.start;
	if (start !== null && !start.visit.aborted && awaitsGenerationAcceptance(start)) return true;
	for (const session of state.sessions.values()) {
		if (session.conversationId === state.activeConversationId && session.terminal === null) {
			return true;
		}
	}
	return false;
};

// @approved
//  The first active Conversation error and the first unacknowledged
// terminal failure's Image Model in insertion order. Subscription and Stop errors can
// precede a terminal failure, so the notice's reason and Image Model are selected independently.
export const firstActiveGenerationSessionFailure = (
	state: GenerationSessionsState,
): { reason: string; imageModel: GenerationImageModel | null } | null => {
	let reason: string | null = null;
	for (const session of state.sessions.values()) {
		if (session.conversationId !== state.activeConversationId || session.error === null) continue;
		reason ??= session.error;
		if (session.terminal?.outcome === "failed") {
			return { reason, imageModel: session.terminal.imageModel ?? null };
		}
	}
	return reason === null ? null : { reason, imageModel: null };
};

export const hasPendingGenerationStop = (state: GenerationSessionsState): boolean => {
	for (const session of state.sessions.values()) {
		if (
			session.conversationId === state.activeConversationId &&
			session.terminal === null &&
			session.stopPending
		) return true;
	}
	return false;
};
