import { Paintbrush } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { RefObject } from "react";
import type { ComposerHandle } from "../story/Composer";
import { useIllustrations } from "../painting";
import { isStoryReady } from "../story";
import { useMemo, useRef, type Dispatch } from "react";
import type { BoxId } from "../../shared/contract/box";
import type { BoxMoves } from "../../shared/contract/box-generation";
import { useLayerFocus } from "../lib/use-layer-focus";
import type { PromptBoxReference } from "../../shared/contract/box";
import type { ConversationSummary } from "../conversation";
import type { SwipeBrowsing } from "../workspace";
import { ComposerControlSelectors } from "../ComposerControls";
import { BoxWindowLayer } from "../box-windows/BoxWindowLayer";
import type { BoxWindowsController } from "../box-windows/useBoxWindows";
import {
	displayedVariantId,
	canWriteMessage,
	isModelAuthoredMessage,
	isPreviewDownstream,
	hasRequestedSwipe,
	shownMessage,
	type StoryAction,
	type StoryState,
	type StoryVariant,
} from "../story";
import { BackgroundImage } from "../ChatBackground";
import { Composer } from "../story/Composer";
import { StoryHeader } from "../story/StoryHeader";
import { RequestedSendView } from "../story/RequestedSendView";
import { StoryMessageView } from "../story/StoryMessageView";
import { EmptyChat, GenerationControls, HistoryLoading } from "../story/StoryStatus";
import type { useConversationSession } from "./useConversationSession";
import type { useGenerationController } from "./useGenerationController";
import type { usePreviewController } from "./usePreviewController";
import { useStoryMessageActions } from "./useStoryMessageActions";
import { useStoryViewport } from "./useStoryViewport";
import { useNavigationRequest } from "../SaveGuard";
import { InlineMessageDraftGuard, inlineDraftScope, inlineMessageDrafts } from "./inline-message-drafts";

// @approved
// The story stage: header, preview dock, scrollable message list, and
// composer. It owns the viewport scroll state, the message commands, and the
// composer focus; panel coordination and generation remain with the
// workspace, which composes the guarded openers passed in below.
export function StoryStage({
	composerRef,
	story,
	dispatchStory,
	conversation,
	assemblyActive,
	inert,
	session,
	generation,
	preview,
	boxWindows,
	swipeBrowsing,
	onEnterPreview,
	onOpenNavigation,
	onOpenCast,
	onOpenConnections,
	onOpenPanel,
	onOpenInfo,
	onOpenVariables,
	onOpenInspector,
	onInspectVariant,
	onPaint,
	paintDisabledReason,
	generationRunning,
	onOpenGenerationDetails,
	onControlChange,
	onFork,
}: {
	composerRef: RefObject<ComposerHandle | null>;
	story: StoryState;
	dispatchStory: Dispatch<StoryAction>;
	conversation: ConversationSummary | null;
	assemblyActive: boolean;
	inert: boolean;
	boxWindows: BoxWindowsController;
	swipeBrowsing: SwipeBrowsing;
	session: ReturnType<typeof useConversationSession>;
	generation: ReturnType<typeof useGenerationController>;
	preview: ReturnType<typeof usePreviewController>;
	onEnterPreview: (enter: () => void) => void;
	onOpenNavigation: () => void;
	onOpenCast: () => void;
	onOpenConnections: (box: BoxId) => void;
	onOpenPanel: (panel: PromptBoxReference) => void;
	onOpenInfo: () => void;
	onOpenVariables: () => void;
	onOpenInspector: (box: string, focus: { messageId: number } | null) => void;
	onPaint: (variantId: number) => void;
	paintDisabledReason: string | undefined;
	generationRunning: boolean;
	onInspectVariant: (messageId: number, variantId: number) => void;
	onOpenGenerationDetails: () => void;
	onControlChange: (text: string) => void;
	onFork: (at: { through: number; variantId?: number } | { rewind: number }) => void;
}) {
	const readyStory = isStoryReady(story) ? story : null;
	const requestNavigation = useNavigationRequest();
	const storyConversationId = "conversationId" in story ? story.conversationId : null;
	const illustrations = useIllustrations(storyConversationId);
	const viewport = useStoryViewport({
		messages: story.messages,
		conversationId: storyConversationId,
		hasNewer: readyStory?.page.hasNewer === true,
	});
	const storyActions = useStoryMessageActions({
		signal: session.signal,
		story,
		dispatchStory,
		setConversation: session.setConversation,
		waitForHistory: session.readSelectionHistory,
		queueSwipeScroll: viewport.queueSwipeScroll,
		canEnterPreview: !assemblyActive,
		onEnterPreview,
	});
	const drafts = inlineMessageDrafts({
		story,
		conversation,
		isGenerating: generation.isGenerating,
		dispatchStory,
		editStoryMessage: storyActions.editStoryMessage,
	});
	// @approved
	//  Message rows are memoized, so a streamed event re-renders only the row
	// whose text changed. Their handlers keep one identity across renders and
	// call the latest render's.
	const latest = useRef({
		session,
		generation,
		viewport,
		storyActions,
		drafts,
		requestNavigation,
		boxWindows,
		onFork,
		onInspectVariant,
		onOpenInspector,
		onPaint,
	});
	latest.current = {
		session,
		generation,
		viewport,
		storyActions,
		drafts,
		requestNavigation,
		boxWindows,
		onFork,
		onInspectVariant,
		onOpenInspector,
		onPaint,
	};
	const rows = useMemo(
		() => ({
			paint: (variantId: number) => latest.current.onPaint(variantId),
			continueMessage: (messageId: number) => latest.current.generation.continueMessage(messageId),
			regenerate: (messageId: number) => {
				latest.current.viewport.followLatest(messageId);
				latest.current.generation.regenerateResponse(messageId);
			},
			sibling: (messageId: number) => {
				latest.current.viewport.followLatest(messageId);
				latest.current.generation.siblingMessage(messageId);
			},
			reroll: (messageId: number) => latest.current.generation.siblingMessage(messageId, true),
			inspect: (messageId: number, variantId: number) => latest.current.onInspectVariant(messageId, variantId),
			openInspector: (box: string, focus: { messageId: number }) => latest.current.onOpenInspector(box, focus),
			moveSwipe: (messageId: number, direction: -1 | 1) => void latest.current.storyActions.changeSwipe(messageId, direction),
			selectVariant: (messageId: number, variantId: number) => void latest.current.storyActions.selectSwipe(messageId, variantId),
			openDraft: (messageId: number, variant: StoryVariant, revision: number) => latest.current.drafts.open(messageId, variant, revision),
			editDraft: (messageId: number, text: string) => latest.current.drafts.setText(messageId, text),
			saveDraft: (messageId: number, asNew: boolean, revision?: number) => latest.current.drafts.save(messageId, asNew, revision),
			discardDraft: (messageId: number) => latest.current.drafts.discard(messageId),
			closeDraft: (messageId: number) =>
				latest.current.requestNavigation(() => latest.current.drafts.discard(messageId), inlineDraftScope(messageId)),
			waitForHistory: async () => {
				await latest.current.session.waitForHistory();
			},
			fork: (messageId: number) => latest.current.onFork({ through: messageId }),
			rewind: (messageId: number) => latest.current.onFork({ rewind: messageId }),
			setMoves: (messageId: number, moves: BoxMoves, revision: number) =>
				void latest.current.storyActions.setMessageMoves(messageId, moves, revision),
			remove: (messageId: number, revision: number) => void latest.current.storyActions.deleteStoryMessage(messageId, revision),
		}),
		[],
	);
	const onLayerFocus = useLayerFocus(inert);
	const latestStoryMessage = readyStory?.page.hasNewer ? undefined : story.messages.at(-1);
	const previewMode = story.preview !== null;
	const historyPending = readyStory !== null && conversation !== null && readyStory.revision < conversation.revision;
	const composerPaintDisabledReason = generationRunning ? "Wait for the Generation to finish before painting." : paintDisabledReason;
	const finalVariantId = latestStoryMessage === undefined ? null : displayedVariantId(story, latestStoryMessage);
	const previewedMessage = story.messages.find((message) => message.id === story.preview?.messageId);
	const previewSwipeIndex = previewedMessage?.swipes.findIndex((swipe) => swipe.id === story.preview?.variantId) ?? -1;
	const lens = useMemo(
		() => (conversation === null ? undefined : { conversation, open: (box: BoxId) => latest.current.boxWindows.open(box) }),
		[conversation],
	);
	const modelParticipant =
		conversation === null
			? null
			: (conversation.cast.find((participant) => participant.id === conversation.control.modelParticipantId) ?? null);
	const humanParticipant = conversation?.cast.find((participant) => participant.id === conversation.control.humanParticipantId) ?? null;

	return (
		<main className="story-stage" aria-label="Active Chat" inert={inert} onFocus={onLayerFocus}>
			{[...story.inlineDrafts].map(([messageId, draft]) => (
				<InlineMessageDraftGuard
					key={messageId}
					messageId={messageId}
					draft={draft}
					canSave={drafts.canSave(messageId, draft.asNew)}
					save={rows.saveDraft}
					discard={rows.discardDraft}
					waitForHistory={rows.waitForHistory}
				/>
			))}
			{conversation !== null && conversation.background !== null && (
				<BackgroundImage key={conversation.background} hash={conversation.background} className="story-background" />
			)}
			<StoryHeader
				chatTitle={session.activeChatTitle}
				conversation={conversation}
				onOpenNavigation={onOpenNavigation}
				onOpenCast={onOpenCast}
				onOpenInfo={onOpenInfo}
				onOpenVariables={onOpenVariables}
				onOpenInspector={onOpenInspector}
				onOpenWindow={boxWindows.open}
			/>

			{story.preview !== null && previewedMessage !== undefined && (
				<div className="preview-dock" role="status" aria-label="Swipe preview">
					<div className="preview-dock-copy">
						<strong>
							Previewing Swipe {previewSwipeIndex + 1} of {previewedMessage.swipes.length}
						</strong>
						<span>Message {story.preview.targetPosition} · Later Messages dimmed</span>
					</div>
					<div className="preview-dock-actions">
						<button className="primary-button" type="button" disabled={historyPending} onClick={() => void preview.confirmPreview()}>
							Confirm
						</button>
						<button
							className="secondary-button"
							type="button"
							disabled={historyPending}
							onClick={() => onFork({ through: story.preview!.messageId, variantId: story.preview!.variantId })}
						>
							Fork with this Variant
						</button>
						<button className="secondary-button" type="button" onClick={preview.cancelPreview}>
							Cancel
						</button>
					</div>
				</div>
			)}
			<div
				className="story-scroll"
				ref={viewport.storyScrollRef}
				onScroll={(event) => {
					viewport.onStoryScroll();
					const root = event.currentTarget;
					if (root.scrollHeight - root.scrollTop - root.clientHeight < 48) void session.loadMoreHistory("newer");
				}}
			>
				<div className="story-content">
					{readyStory?.page.hasOlder === true && (
						<div className="history-load-more">
							<button
								className="secondary-button"
								type="button"
								disabled={readyStory?.loadingMore === true}
								onClick={() => void session.loadMoreHistory()}
							>
								{readyStory?.loadingMore === true ? "Loading more Messages…" : "Load more Messages"}
							</button>
						</div>
					)}
					{illustrations.isError && (
						<p role="alert" className="text-sm text-destructive">
							Illustrations could not be loaded.{" "}
							<button className="edit-action" onClick={() => void illustrations.refetch()}>
								Try again
							</button>
						</p>
					)}
					{story.messages.length === 0 && story.status !== "loading-first" && <EmptyChat />}
					{storyConversationId !== null &&
						story.messages
							.map((persisted) => [shownMessage(story, persisted), hasRequestedSwipe(story, persisted.id)] as const)
							.map(([message, swiping]) => (
								<StoryMessageView
									key={message.id}
									conversationId={storyConversationId}
									historyRevision={readyStory!.revision}
									message={message}
									onPaint={rows.paint}
									paintDisabledReason={paintDisabledReason}
									lens={lens}
									swipeBrowsing={swipeBrowsing}
									portrait={conversation?.cast.find((participant) => participant.id === message.authorParticipantId)?.portrait}
									isLatest={latestStoryMessage?.id === message.id}
									generationActive={
										swiping ||
										generation.activeGenerationTargets.some(
											(target) => target.messageId === message.id && target.variantId === displayedVariantId(story, message),
										)
									}
									displayedVariantId={displayedVariantId(story, message)}
									mutationsDisabled={story.preview !== null || swiping || historyPending}
									contentWritesDisabled={!canWriteMessage(story, message.id)}
									previewDownstream={isPreviewDownstream(message, story.preview)}
									previewTarget={story.preview?.messageId === message.id}
									onContinue={
										generation.assemblyAvailable &&
										latestStoryMessage?.id === message.id &&
										generation.activeGenerationTargets.length === 0 &&
										isModelAuthoredMessage(message) &&
										message.continuable === true
											? rows.continueMessage
											: undefined
									}
									onRegenerate={
										generation.assemblyAvailable &&
										latestStoryMessage?.id === message.id &&
										generation.activeGenerationTargets.length === 0 &&
										message.authorParticipantId === conversation?.control.humanParticipantId
											? rows.regenerate
											: undefined
									}
									onSibling={generation.canOfferSiblingMessage(message) ? rows.sibling : undefined}
									onReroll={generation.canOfferSiblingMessage(message) ? rows.reroll : undefined}
									continueLabel={modelParticipant === null ? "Continue" : `Continue as ${modelParticipant.name}`}
									onInspect={swiping ? undefined : rows.inspect}
									onOpenInspector={rows.openInspector}
									generationControls={
										generation.isGenerating &&
										generation.selectedGenerationTarget?.messageId === message.id && (
											<GenerationControls
												showStopAll={generation.activeGenerationTargets.length > 1}
												pending={generation.stopPending}
												onStopAll={() => void generation.stopAllGenerations()}
												onInspect={onOpenGenerationDetails}
											/>
										)
									}
									onMoveSwipe={rows.moveSwipe}
									onSelectVariant={rows.selectVariant}
									draft={story.inlineDrafts.get(message.id)}
									canSaveDraft={drafts.canSave(message.id, false)}
									canSaveDraftAsNew={drafts.canSave(message.id, true)}
									onOpenDraft={rows.openDraft}
									onEditDraft={rows.editDraft}
									onSaveDraft={rows.saveDraft}
									onCloseDraft={rows.closeDraft}
									onFork={rows.fork}
									onRewind={message.authorRole === "human" ? rows.rewind : undefined}
									onMovesChange={
										message.authorParticipantId === conversation?.control.humanParticipantId && !generation.isGenerating
											? rows.setMoves
											: undefined
									}
									onDelete={!assemblyActive && !generation.isGenerating ? rows.remove : undefined}
								/>
							))}
					<RequestedSendView story={story} human={humanParticipant} model={modelParticipant} lens={lens} />
					{readyStory?.page.hasNewer === true && (
						<div className="history-load-more">
							<button
								className="secondary-button"
								type="button"
								disabled={readyStory?.loadingMore === true}
								onClick={() => void session.loadMoreHistory("newer")}
							>
								{readyStory?.loadingMore === true ? "Loading newer Messages…" : "Load newer Messages"}
							</button>
						</div>
					)}
					{story.status === "loading-first" && <HistoryLoading />}
					{(story.status === "error" || readyStory?.historyFailed) && (
						<p className="history-error" role="alert">
							The Chat history could not be loaded. Try opening the Chat again.
						</p>
					)}
				</div>
			</div>

			{(story.status === "error" || readyStory?.historyFailed || readyStory?.page.hasNewer) && (
				<div className="absolute bottom-36 left-1/2 z-10 -translate-x-1/2">
					<button
						className="secondary-button"
						type="button"
						disabled={previewMode}
						onClick={() => void session.jumpToLatest().catch(() => undefined)}
					>
						Jump to latest
					</button>
				</div>
			)}
			<div className="composer-area">
				<BoxWindowLayer
					key={conversation?.id ?? "no-chat"}
					conversation={conversation}
					controller={boxWindows}
					disabled={previewMode || generation.inspectionLocked}
					staging={{ moves: generation.moves, onChange: generation.setMoves }}
					onConversationChange={session.setConversation}
					onOpenConnections={onOpenConnections}
				/>
				<Composer
					ref={composerRef}
					draft={generation.draft}
					moves={generation.moves}
					onMovesChange={generation.setMoves}
					isGenerating={generation.isGenerating}
					canWrite={generation.assemblyAvailable}
					atLatest={viewport.atLatest}
					onSubmit={generation.submitMessage}
					onCancel={generation.cancelGeneration}
					stopPending={generation.stopPending || generation.selectedGenerationTarget === undefined}
					writerName={humanParticipant?.duplicateLabel}
					controlSelectors={
						session.conversation !== null ? (
							<ComposerControlSelectors
								key={session.conversation.id}
								onOpenPanel={onOpenPanel}
								onOpenWindow={boxWindows.open}
								conversation={session.conversation}
								disabled={story.preview !== null || assemblyActive}
								disabledReason={
									story.preview !== null
										? "Confirm or cancel the Swipe preview to change the model."
										: assemblyActive
											? "Close the Prompt Plan preview to change the model."
											: undefined
								}
								onConversationChange={session.setConversation}
								onControlChange={onControlChange}
							>
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									className="pointer-coarse:h-8"
									aria-label="Paint"
									title={composerPaintDisabledReason ?? (finalVariantId === null ? "Load the final Message to paint." : "Paint")}
									disabled={generationRunning || assemblyActive || previewMode || finalVariantId === null}
									onClick={() => {
										if (finalVariantId !== null) onPaint(finalVariantId);
									}}
								>
									<Paintbrush aria-hidden="true" />
								</Button>
							</ComposerControlSelectors>
						) : null
					}
				/>
			</div>
		</main>
	);
}
