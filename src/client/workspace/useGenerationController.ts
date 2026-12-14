import { isStoryReady } from "../story";
import { store } from "../lib/store";
import { useConversationVisit } from "../lib/visit";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { shownContent } from "../story/variant-text";
import { useEffect, useRef, useState, useSyncExternalStore, type Dispatch, type FormEvent, type RefObject } from "react";
import {
	stopAllConversationGenerations,
	stopConversationGeneration,
	type ConversationSummary,
	type GenerationStopResult,
} from "../conversation";
import { generationStreamAdapter } from "../conversation-stream";
import { createGenerationSessionRunner, type GenerationSessionRunner } from "../generation-session-runner";
import {
	firstActiveGenerationSessionFailure,
	hasActiveGenerationSessions,
	hasPendingGenerationStop,
	type GenerationSessionsAction,
	type GenerationSessionsState,
	type GenerationSessionTarget,
	type GenerationStopCommandOutcome,
} from "../generation-sessions";
import {
	canOfferSiblingGeneration,
	isModelAuthoredMessage,
	shownMessage,
	shownVariant,
	type StoryAction,
	type StoryMessage,
	type StoryState,
} from "../story";
import { hasMoves, pickMoves, seatBound, type BoxMoves } from "../../shared/contract/box-generation";
import { chatBoxDescriptor } from "../box-windows/registry";
import { createVariantStreams } from "../story/variant-streams";
import { publishConversation } from "../conversation-query";
import { clientFormattingContext } from "../lib/formatting-context";
import { useAssemblyController } from "./useAssemblyController";

// @approved
//  Maps a transport Stop outcome onto the machine's stop-command vocabulary.
// Every outcome that is not the typed not-found or the applied stop is the
// machine's failed stop; the reason is owned here because the transport no
// longer words per-route failures.
const stopCommandOutcome = (result: GenerationStopResult): GenerationStopCommandOutcome => {
	if (result.outcome === "not-found") return { outcome: "not-found" };
	if (result.outcome === "available")
		return {
			outcome: "stopped",
			generationIds: "generationIds" in result.value ? result.value.generationIds : [result.value.generationId],
		};
	return { outcome: "failed", reason: "Generation could not be stopped." };
};

// A snapshot's Active Generations, each resuming after the event its page checkpoint already holds.
const sessionTargets = (conversation: ConversationSummary, messages: readonly StoryMessage[]): GenerationSessionTarget[] =>
	conversation.activeGenerations.map(({ generationId, messageId, variantId }) => {
		const variant = messages.find((message) => message.id === messageId)?.swipes.find((entry) => entry.id === variantId);
		return { generationId, messageId, variantId, initialEventId: variant?.generationId === generationId ? variant.lastEventId : undefined };
	});

type GenerationControllerOptions = {
	/** @approved The Chat visit's signal: work it started settles nothing once the writer selects a Chat again. */
	signal: AbortSignal;
	conversation: ConversationSummary | null;
	story: StoryState;
	dispatchStory: Dispatch<StoryAction>;
	activeChatIdRef: RefObject<string>;
	refreshStory: (conversationId: number, signal?: AbortSignal) => Promise<ConversationSummary | null>;
	ensureLatest: () => Promise<ConversationSummary | null>;
	inspectPromptPlanBeforeGenerating: boolean;
	beforeInspect: (inspect: () => void) => void;
};

type StagedMoves = {
	conversationId: number | undefined;
	humanParticipantId: number | null | undefined;
	versions: Readonly<Record<string, string>>;
	moves: BoxMoves;
};
const UNSTAGED: StagedMoves = { conversationId: undefined, humanParticipantId: undefined, versions: {}, moves: {} };

/** @approved
 * Thin wiring between the view, the Generation session machine, and the
 * assembly controller. The session machine (generation-sessions) and its runner own
 * subscription phases, event cursors, reconnection, stop state, errors, and
 * terminal refreshes; the assembly controller owns Prompt Plan preview and
 * acceptance while this hook renders the combined state and composer actions.
 */
export function useGenerationController({
	signal: selection,
	conversation,
	story,
	dispatchStory,
	activeChatIdRef,
	refreshStory,
	ensureLatest,
	inspectPromptPlanBeforeGenerating,
	beforeInspect,
}: GenerationControllerOptions) {
	const client = useQueryClient();
	// @approved
	// A store rather than state: a keystroke re-renders only the composer, not every Message on the stage.
	const [draft] = useState(() => store(""));
	// @approved
	//  Staged Moves belong to the Chat they were staged in. Seat-bound Moves,
	//  such as Phone texts, also belong to the human seat that wrote them:
	//  after a seat change they could name the new seat as their own recipient.
	const [staged, setStaged] = useState<StagedMoves>(UNSTAGED);
	const sameSeat = staged.humanParticipantId === conversation?.control.humanParticipantId;
	// @approved
	//  A Box that stops being enabled, a seat-bound Box after a seat change,
	//  and a versioned Box whose pin moved since its Moves were staged, drop
	//  their staged Moves for good.
	const kept = pickMoves(
		staged.moves,
		(id) =>
			conversation?.boxes[id] === "enabled" &&
			staged.versions[id] === conversation.boxVersions[id] &&
			(sameSeat || !seatBound(chatBoxDescriptor(conversation, id))),
	);
	if (
		conversation !== null &&
		staged.conversationId === conversation.id &&
		(!sameSeat || Object.keys(kept).length !== Object.keys(staged.moves).length)
	) {
		setStaged({ ...staged, humanParticipantId: conversation.control.humanParticipantId, moves: kept });
	}
	const moves: BoxMoves = staged.conversationId !== conversation?.id ? {} : kept;
	const setMoves = (next: BoxMoves) =>
		setStaged({
			conversationId: conversation?.id,
			humanParticipantId: conversation?.control.humanParticipantId,
			versions: conversation?.boxVersions ?? {},
			moves: next,
		});
	const restoreRewind = (target: ConversationSummary, rewind: { content: string; moves: BoxMoves }) => {
		draft.set(rewind.content);
		setStaged({
			conversationId: target.id,
			humanParticipantId: target.control.humanParticipantId,
			versions: target.boxVersions,
			moves: rewind.moves,
		});
	};
	const signal = useConversationVisit(selection, conversation?.id);

	// @approved
	//  Streamed text bypasses story state, so a chunk re-renders only the Message showing it. Each observation
	// builds on the page's live checkpoint, read from the latest story.
	const [streams] = useState(createVariantStreams);
	const latestStory = useRef(story);
	latestStory.current = story;
	const runnerRef = useRef<GenerationSessionRunner | null>(null);
	if (runnerRef.current === null) {
		runnerRef.current = createGenerationSessionRunner({
			adapter: generationStreamAdapter,
			streams,
			getVariant: (messageId, variantId) =>
				latestStory.current.messages.find((message) => message.id === messageId)?.swipes.find((variant) => variant.id === variantId),
			refreshConversation: async (conversationId, signal) => {
				const refreshed = await refreshStory(conversationId, signal);
				return refreshed === null ? null : sessionTargets(refreshed, latestStory.current.messages);
			},
		});
	}
	const runner = runnerRef.current;

	// @approved
	//  Unmount releases local subscriptions and text. A later mount resumes from its page checkpoint;
	// no server-owned Active Generation is cancelled here.
	useEffect(() => {
		return () => {
			runner.dispose();
		};
	}, [runner]);

	// A phone resuming the page, or a network coming back, retries sessions that gave up reconnecting.
	useEffect(() => {
		const resume = () => runner.dispatch({ type: "connection-resumed" });
		const shown = () => {
			if (document.visibilityState === "visible") resume();
		};
		window.addEventListener("visibilitychange", shown);
		window.addEventListener("online", resume);
		return () => {
			window.removeEventListener("visibilitychange", shown);
			window.removeEventListener("online", resume);
		};
	}, [runner]);

	// @approved
	//  Authoritative snapshots reconcile the session collection. The dispatch
	// is idempotent, so re-observing unchanged targets has no effect and no
	// joined dependency keys are needed.
	useEffect(() => {
		if (conversation === null) return;
		streams.checkpoint(story.messages.flatMap((message) => message.swipes));
		runner.dispatch({ type: "targets-observed", conversationId: conversation.id, targets: sessionTargets(conversation, story.messages) });
	}, [runner, streams, conversation, story.messages]);

	// @approved
	//  Each observed event moves a session's cursor; the workspace reads only what changes when a session starts,
	// stops or fails, so streaming does not re-render it.
	const useSessions = <Value>(select: (sessions: GenerationSessionsState) => Value) =>
		useSyncExternalStore(runner.subscribe, () => select(runner.getSnapshot()));
	const isGenerating = useSessions(hasActiveGenerationSessions);
	const stopPending = useSessions(hasPendingGenerationStop);
	const sessionError = useSessions((sessions) => firstActiveGenerationSessionFailure(sessions)?.reason ?? null);
	const failedImageModel = useSessions((sessions) => firstActiveGenerationSessionFailure(sessions)?.imageModel ?? null);

	const activeGenerationTargets = conversation === null ? [] : conversation.activeGenerations;
	const activeGenerationMessageIds = activeGenerationTargets.map((generation) => generation.messageId);
	const selectedGenerationTarget =
		activeGenerationTargets.find((target) => {
			const message = story.messages.find((entry) => entry.id === target.messageId);
			return message?.swipes[message.activeSwipe]?.id === target.variantId;
		}) ?? activeGenerationTargets[0];

	const {
		assembly,
		inspectionLocked,
		assemblyAvailable,
		editPromptPlanPreview,
		refreshPromptPlanPreview,
		cancelPromptPlanPreview,
		sendPromptPlanPreview,
		requestGeneration,
		retryGeneration,
		directStartError,
		acknowledgeDirectStartError,
	} = useAssemblyController({
		signal: selection,
		conversation,
		activeChatIdRef,
		refreshStory,
		ensureLatest,
		isGenerating,
		variantPreviewActive: story.preview !== null,
		inspectPromptPlanBeforeGenerating,
		beforeInspect,
		generations: runner,
		dispatchStory,
		takeComposer: () => {
			const taken = { draft: draft.get(), staged };
			draft.set("");
			setStaged(UNSTAGED);
			return () => {
				if (draft.get() === "") draft.set(taken.draft);
				setStaged((current) => (hasMoves(current.moves) ? current : taken.staged));
			};
		},
	});
	const generationError = directStartError ?? sessionError;
	const acknowledgeGenerationError = () => {
		acknowledgeDirectStartError();
		runner.dispatch({ type: "errors-acknowledged" });
	};

	const conversationSwitched = () => {
		runner.dispatch({ type: "conversation-switched" });
	};

	// The answer carries the Chat without the stopped Generations, so the next Stop cannot pick one again.
	const settleStop = (
		outcome: GenerationStopResult,
		signal: AbortSignal,
		settled: (outcome: GenerationStopCommandOutcome) => GenerationSessionsAction,
	) => {
		if (signal.aborted) return;
		runner.dispatch(settled(stopCommandOutcome(outcome)));
		if (outcome.outcome === "available") publishConversation(client, outcome.value.conversation);
	};
	const stop = useMutation({
		mutationKey: ["conversation", conversation?.id, "stop-generation"],
		mutationFn: ({ conversationId, generationId }: { conversationId: number; generationId: number; signal: AbortSignal }) =>
			stopConversationGeneration(conversationId, generationId),
		onSuccess: (outcome, { generationId, signal }) =>
			settleStop(outcome, signal, (settled) => ({ type: "stop-settled", generationId, outcome: settled })),
	});
	const stopAll = useMutation({
		mutationKey: ["conversation", conversation?.id, "stop-all-generations"],
		mutationFn: ({ conversationId }: { conversationId: number; signal: AbortSignal }) => stopAllConversationGenerations(conversationId),
		onSuccess: (outcome, { signal }) => settleStop(outcome, signal, (settled) => ({ type: "stop-all-settled", outcome: settled })),
	});
	const stopGeneration = async (generationId: number) => {
		const conversationId = conversation?.id;
		if (conversationId === undefined || stopPending || signal.aborted) return;
		runner.dispatch({ type: "errors-acknowledged" });
		runner.dispatch({ type: "stop-started", generationId });
		await stop.mutateAsync({ conversationId, generationId, signal });
	};
	const stopAllGenerations = async () => {
		const conversationId = conversation?.id;
		if (conversationId === undefined || activeGenerationTargets.length < 2 || stopPending || signal.aborted) return;
		runner.dispatch({ type: "errors-acknowledged" });
		runner.dispatch({ type: "stop-all-started" });
		await stopAll.mutateAsync({ conversationId, signal });
	};

	const cancelGeneration = () => {
		const target = selectedGenerationTarget?.generationId;
		return target === undefined ? Promise.resolve() : stopGeneration(target);
	};

	const submitMessage = (event: FormEvent) => {
		event.preventDefault();
		if (!assemblyAvailable || conversation === null || (draft.get().trim() === "" && !hasMoves(moves))) return;
		requestGeneration({ target: { kind: "send", content: draft.get(), moves }, ...clientFormattingContext() });
	};

	const continueMessage = (messageId: number) => {
		if (!assemblyAvailable || conversation === null) return;
		const latest = !isStoryReady(story) || story.page.hasNewer ? undefined : story.messages.at(-1);
		if (latest?.id !== messageId || latest.continuable !== true || !isModelAuthoredMessage(latest)) return;
		requestGeneration({ target: { kind: "continuation" }, ...clientFormattingContext() });
	};

	const regenerateResponse = (messageId: number) => {
		if (!assemblyAvailable || conversation === null) return;
		const persisted = !isStoryReady(story) || story.page.hasNewer ? undefined : story.messages.at(-1);
		const latest = persisted === undefined ? undefined : shownMessage(story, persisted);
		const shown = latest === undefined ? undefined : shownVariant(story, latest);
		if (latest?.id !== messageId || latest.authorParticipantId !== conversation.control.humanParticipantId || shown === undefined) return;
		const content = shownContent(client, conversation.id, shown);
		if (content === null || (content.trim() === "" && !hasMoves(latest.moves))) return;
		requestGeneration({ target: { kind: "send", content, moves: latest.moves }, ...clientFormattingContext() });
	};

	const siblingMessage = (messageId: number, reroll = false) => {
		if (!assemblyAvailable || conversation === null) return;
		const target = story.messages.find((message) => message.id === messageId);
		if (
			target === undefined ||
			!canOfferSiblingGeneration({
				message: target,
				playable: conversation.playable,
				previewActive: story.preview !== null,
				activeGenerationMessageIds,
			})
		)
			return;
		requestGeneration({ target: { kind: "sibling", messageId, reroll }, ...clientFormattingContext() });
	};

	const canOfferSiblingMessage = (message: StoryMessage) =>
		assemblyAvailable &&
		conversation !== null &&
		canOfferSiblingGeneration({
			message,
			playable: conversation.playable,
			previewActive: story.preview !== null,
			activeGenerationMessageIds,
		});

	return {
		streams,
		draft,
		moves,
		setMoves,
		restoreRewind,
		isGenerating,
		stopPending,
		generationError,
		generationImageModel: directStartError === null ? failedImageModel : null,
		retryGeneration,
		acknowledgeGenerationError,
		assembly,
		inspectionLocked,
		editPromptPlanPreview,
		refreshPromptPlanPreview,
		cancelPromptPlanPreview,
		sendPromptPlanPreview,
		assemblyAvailable,
		activeGenerationTargets,
		selectedGenerationTarget,
		conversationSwitched,
		stopAllGenerations,
		cancelGeneration,
		submitMessage,
		continueMessage,
		regenerateResponse,
		siblingMessage,
		canOfferSiblingMessage,
	};
}
