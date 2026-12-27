import { requestVariantSelection, type SelectionHistory, type VariantSelectionSurface } from "../variant-selection";
import type { BoxMoves } from "../../shared/contract/box-generation";
import { runConversationCommand } from "../conversation-command-runner";
import { classifyVariantSelection, canWriteMessage, displayedVariantId, previewOnMessage, isStoryReady, type StoryState } from "../story";

// @approved
//  The story stage has no command-notice surface: a failed command leaves the
// reading view untouched and the next authoritative read converges it. The
// runner still refuses to send without a revision and normalizes exceptions;
// this surface's adapter simply chooses silence for the standard notices.
// @approved
//  The story's no-presentation decision for the precise Conversation-state
// outcomes, made explicit so the runner never flattens them for this surface.
const noPresentation = () => undefined;

type StoryMessageActionsOptions = VariantSelectionSurface & {
	waitForHistory: SelectionHistory;
	queueSwipeScroll: (messageId: number) => void;
	canEnterPreview: boolean;
	onEnterPreview: (enter: () => void) => void;
};

export function useStoryMessageActions(options: StoryMessageActionsOptions) {
	const { signal, story, dispatchStory, setConversation, waitForHistory, queueSwipeScroll, canEnterPreview, onEnterPreview } = options;
	const surface = {
		exact: true,
		onConversationChange: setConversation,
		setNotice: noPresentation,
		isCurrent: () => !signal.aborted,
	};
	const messageForWrite = (history: StoryState, messageId: number, displayedRevision?: number) => {
		if (!isStoryReady(history) || !canWriteMessage(history, messageId)) return undefined;
		if (displayedRevision !== undefined && history.revision !== displayedRevision) return undefined;
		const message = history.messages.find((entry) => entry.id === messageId);
		return message === undefined
			? undefined
			: { message, commandSurface: { ...surface, conversationId: history.conversationId, revision: () => history.revision } };
	};

	const changeSwipe = async (messageId: number, direction: -1 | 1) => {
		const storyMessage = story.messages.find((entry) => entry.id === messageId);
		if (storyMessage === undefined) return;
		const shownId = displayedVariantId(story, storyMessage);
		const currentIndex = storyMessage.swipes.findIndex((variant) => variant.id === shownId);
		if (currentIndex === -1) return;
		const target = storyMessage.swipes[Math.min(storyMessage.swipes.length - 1, Math.max(0, currentIndex + direction))];
		if (target !== undefined) await selectSwipe(messageId, target.id);
	};

	const selectSwipe = async (messageId: number, variantId: number) => {
		const preview = story.preview;
		if (preview !== null) {
			if (preview.messageId !== messageId || preview.variantId === variantId) return;
			const message = story.messages.find((entry) => entry.id === messageId);
			if (!message?.swipes.some((variant) => variant.id === variantId)) return;
			queueSwipeScroll(messageId);
			dispatchStory({ type: "preview-changed", preview: previewOnMessage(message, variantId) });
			return;
		}
		if (!canEnterPreview) return;
		if (!isStoryReady(story)) return;

		const selection = classifyVariantSelection(story, messageId, variantId);
		if (selection.kind === "noop" || selection.kind === "blocked") return;
		if (selection.kind === "preview") {
			onEnterPreview(() => {
				queueSwipeScroll(messageId);
				dispatchStory({ type: "preview-changed", preview: { messageId, variantId } });
			});
			return;
		}

		queueSwipeScroll(selection.messageId);
		await requestVariantSelection(options, selection.messageId, selection.variantId, { kind: "swipe", waitForHistory });
	};

	const confirmPreview = async () => {
		const { preview } = story;
		if (preview !== null) await requestVariantSelection(options, preview.messageId, preview.variantId, { kind: "confirm" });
	};

	// @approved
	//  Saving as new copies the selected Variant, with its edited text, to a new
	// selected Swipe at the end and leaves the source untouched.
	const editStoryMessage = async (messageId: number, variantId: number, content: string, asNew: boolean, history: StoryState) => {
		const write = messageForWrite(history, messageId);
		if (write === undefined) return false;
		const { message, commandSurface } = write;
		if (message.swipes[message.activeSwipe]?.id !== variantId) return false;

		let applied = false;
		await runConversationCommand(
			commandSurface,
			asNew
				? { type: "create-variant", messageId, sourceVariantId: variantId, content }
				: { type: "edit-variant", messageId, variantId, content },
			{
				onApplied: () => {
					applied = true;
				},
			},
		);
		return applied;
	};

	const setMessageMoves = async (messageId: number, moves: BoxMoves, baseRevision: number) => {
		const write = messageForWrite(story, messageId, baseRevision);
		if (write === undefined) return;
		const request = { value: moves };
		dispatchStory({ type: "moves-requested", messageId, request });
		const applied = await runConversationCommand(
			write.commandSurface,
			{ type: "set-message-moves", messageId, moves },
			{
				onApplied: (result) => dispatchStory({ type: "moves-settled", messageId, request, revision: result.revision }),
			},
		);
		if (!applied && !signal.aborted) dispatchStory({ type: "moves-settled", messageId, request, revision: null });
	};

	const deleteStoryMessage = async (messageId: number, baseRevision: number) => {
		const write = messageForWrite(story, messageId, baseRevision);
		if (write === undefined) return;
		await runConversationCommand(
			write.commandSurface,
			{
				type: "delete-message",
				messageId,
			},
			{
				onApplied: () => dispatchStory({ type: "inline-draft-changed", messageId, draft: undefined }),
			},
		);
	};

	return { changeSwipe, selectSwipe, confirmPreview, editStoryMessage, setMessageMoves, deleteStoryMessage };
}
