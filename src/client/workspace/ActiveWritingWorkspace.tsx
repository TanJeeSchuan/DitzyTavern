import { useQueryClient } from "@tanstack/react-query";
import { IllustrationActionsContext, type PaintTarget } from "../painting";
import type { ComposerHandle } from "../story/Composer";
import { PaintPanel } from "../PaintPanel";
import { boxIdOf, type BoxId } from "../../shared/contract/box";
import { Toast } from "radix-ui";
import { X } from "lucide-react";
import { startTransition, useCallback, useEffect, useReducer, useRef, useState, ViewTransition } from "react";
import {
	SaveGuardContext,
	SaveNavigationContext,
	UnsavedChangesDialog,
	useSaveNavigation,
	type CommitNavigation,
	type SaveGuard,
} from "../SaveGuard";
import { ChatInformationPanel } from "../ChatInformationPanel";
import { BoxBoundary } from "../box-windows/BoxBoundary";
import { boxClient, boxPresent, ChatPins, noPins } from "../box-windows/registry";
import { BoxOffNotice } from "../box-windows/BoxBlockNotice";
import { useBoxWindows } from "../box-windows/useBoxWindows";
import { PanelHeader } from "../PanelHeader";
import { MacroVariablesPanel } from "../MacroVariablesPanel";
import { PromptPlanPreviewPanel } from "../PromptPlanPreviewPanel";
import { GenerationDetailsPanel } from "../GenerationDetailsPanel";
import { isStoryReady, previewNavigationNeedsConfirmation } from "../story";
import { invalidateChatLists, type ThemePreference } from "../workspace";
import type { PrimaryPanelName } from "./types";
import { NavigationDrawer, NavigationRail } from "./NavigationRail";
import { NewChatSurface } from "./NewChatSurface";
import { PrimaryPanelView } from "./PrimaryPanelView";
import { useConnectionSettingsController } from "./connection-settings/useConnectionSettingsController";
import { GenerationSettingsInspector } from "./GenerationSettingsInspector";
import {
	createPanelCoordinationState,
	reducePanelCoordination,
	type PanelCoordinationAction,
	type PanelCoordinationState,
	type SplitInspector,
} from "./panel-coordination";
import { useConversationSession } from "./useConversationSession";
import { useGenerationController } from "./useGenerationController";
import { useGenerationSettingsDraft } from "./useGenerationSettingsDraft";
import { usePreviewController } from "./usePreviewController";
import { useNarrow } from "../lib/use-media";
import { useThemePreference } from "../lib/use-theme";
import { useSwipeBrowsing } from "../lib/use-swipe-browsing";
import { GenerationErrorToast } from "./GenerationErrorToast";
import { ControlChangeToaster, type ControlChangeToasterHandle } from "./ControlChangeToaster";
import { StoryStage } from "./StoryStage";
import { CoveredLayer } from "./CoveredLayer";
import { ForkDialog } from "./ForkDialog";
import { forkConversation } from "../conversation";
import { runConversationCommand } from "../conversation-command-runner";
import type { ForkConversationBody } from "../../shared/contract/conversation-schema";
import { hasMoves } from "../../shared/contract/box-generation";
import { VariantStreamsContext } from "../story/variant-streams";
import { openedDefinitionDraft, requestedDefinitionDraft } from "../characters/definition-draft";

const PROMPT_PLAN_INSPECTION_KEY = "ditzytavern.inspect-prompt-plan-before-generating";
let nextPaintRequest = 0;

export function ActiveWritingWorkspace({
	initialChatId,
	onNewChat,
	newChatOpen,
	onNewChatClose,
	onNewChatCreated,
	onImportLaunched,
	onReload,
}: {
	initialChatId: string;
	onNewChat: () => void;
	newChatOpen: boolean;
	onNewChatClose: () => void;
	onNewChatCreated: () => void;
	onImportLaunched: (conversationId: number) => void;
	onReload: () => void;
}) {
	const client = useQueryClient();
	const session = useConversationSession({ initialChatId });
	const { story, dispatchStory } = session;
	const onNavigateSource = (messageId: number) => {
		void session.navigateToSourceMessage(messageId).catch(() => undefined);
	};
	const [panelState, dispatchPanelImmediate] = useReducer(
		(state: PanelCoordinationState, action: PanelCoordinationAction) => reducePanelCoordination(state, action, story.preview !== null),
		undefined,
		createPanelCoordinationState,
	);
	const dispatchPanel = useCallback((action: PanelCoordinationAction) => {
		if (action.type === "primary-opened" || action.type === "primary-closed") dispatchPanelImmediate(action);
		else startTransition(() => dispatchPanelImmediate(action));
	}, []);
	const [inspectPromptPlanBeforeGenerating, setInspectPromptPlanBeforeGenerating] = useState(
		() => window.localStorage.getItem(PROMPT_PLAN_INSPECTION_KEY) !== "false",
	);
	const [navigationOpen, setNavigationOpen] = useState(false);
	const [delegateTarget, setDelegateTarget] = useState<{ box: BoxId; request: number }>();
	const [forkRequest, setForkRequest] = useState<{ at: ForkConversationBody["at"]; commit: CommitNavigation } | null>(null);
	const [forkNotice, setForkNotice] = useState<string | null>(null);
	const saveNavigation = useSaveNavigation();
	const inspectionNavigation = useSaveNavigation();
	const paintNavigation = useSaveNavigation();
	const registerInspectionGuard = useCallback(
		(guard: SaveGuard) => {
			const unregister = [saveNavigation.registerSaveGuard(guard), inspectionNavigation.registerSaveGuard(guard)];
			return () => unregister.forEach((remove) => remove());
		},
		[saveNavigation.registerSaveGuard, inspectionNavigation.registerSaveGuard],
	);
	const registerPaintGuard = useCallback(
		(guard: SaveGuard) => {
			const unregister = [registerInspectionGuard(guard), paintNavigation.registerSaveGuard(guard)];
			return () => unregister.forEach((remove) => remove());
		},
		[registerInspectionGuard, paintNavigation.registerSaveGuard],
	);
	const registerWorkspaceGuard = useCallback(
		(guard: SaveGuard) => (guard.save === undefined ? registerInspectionGuard(guard) : saveNavigation.registerSaveGuard(guard)),
		[registerInspectionGuard, saveNavigation.registerSaveGuard],
	);
	const [theme, setPersistedTheme] = useThemePreference();
	const [swipeBrowsing, setSwipeBrowsing] = useSwipeBrowsing();

	const connectionSettings = useConnectionSettingsController();
	const generationSettings = useGenerationSettingsDraft({
		conversation: session.conversation,
		onConversationChange: (conversation) => session.setConversation(conversation),
		connectionProfiles: connectionSettings.settings?.profiles,
	});
	const generation = useGenerationController({
		signal: session.signal,
		conversation: session.conversation,
		story,
		dispatchStory,
		activeChatIdRef: session.activeChatIdRef,
		refreshStory: session.refreshStory,
		ensureLatest: session.ensureLatest,
		inspectPromptPlanBeforeGenerating,
		beforeInspect: inspectionNavigation.requestNavigation,
	});
	const assembly = generation.assembly;
	const assemblyActive = assembly !== null;

	useEffect(() => {
		window.localStorage.setItem(PROMPT_PLAN_INSPECTION_KEY, String(inspectPromptPlanBeforeGenerating));
	}, [inspectPromptPlanBeforeGenerating]);

	useEffect(() => {
		if (assemblyActive) dispatchPanel({ type: "workspace-reset" });
	}, [assemblyActive]);
	const preview = usePreviewController({
		signal: session.signal,
		story,
		dispatchStory,
		setConversation: session.setConversation,
	});
	useEffect(() => {
		const root = document.documentElement;
		const statusBars = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
		const apply = (preference: ThemePreference) => {
			if (preference === "system") delete root.dataset.theme;
			else root.dataset.theme = preference;
			for (const meta of statusBars) {
				meta.media =
					preference === "system"
						? `(prefers-color-scheme: ${meta.dataset.theme === "daylight" ? "light" : "dark"})`
						: meta.dataset.theme === preference
							? "all"
							: "not all";
			}
		};
		apply(theme);
		return () => apply("system");
	}, [theme]);

	// @approved
	// Settings stays reachable during Prompt Plan inspection; it cannot change the captured plan.
	const { inspectionLocked } = generation;
	const panelAccess = useRef({ inspecting: inspectionLocked, swiping: story.preview !== null });
	panelAccess.current = { inspecting: inspectionLocked, swiping: story.preview !== null };
	const requestPrimaryPanel = useCallback(
		(panel: PrimaryPanelName, action: () => void) => {
			const canOpen = () => !panelAccess.current.inspecting || panel === "settings";
			if (canOpen())
				saveNavigation.requestNavigation(() => {
					if (canOpen()) action();
				});
		},
		[saveNavigation.requestNavigation],
	);
	const togglePanel = (panel: PrimaryPanelName) =>
		requestPrimaryPanel(panel, () => {
			setDelegateTarget(undefined);
			dispatchPanel({ type: "primary-toggled", panel });
		});

	// @approved
	//  A Box's draft for this Chat opens in the Characters panel once unsaved
	// edits are dealt with; a draft for another Chat has nowhere to open.
	useEffect(
		() =>
			requestedDefinitionDraft.subscribe(() => {
				const request = requestedDefinitionDraft.get();
				if (request === null) return;
				requestedDefinitionDraft.set(null);
				const canOpen = () => !panelAccess.current.swiping && String(request.conversationId) === session.activeChatIdRef.current;
				if (!canOpen()) return;
				requestPrimaryPanel("characters", () => {
					if (!canOpen()) return;
					const { onOpened, ...draft } = request;
					openedDefinitionDraft.set(draft);
					setDelegateTarget(undefined);
					dispatchPanel({ type: "primary-opened", panel: "characters" });
					onOpened();
				});
			}),
		[session.activeChatIdRef, requestPrimaryPanel],
	);

	const openConnections = (box?: BoxId) =>
		saveNavigation.requestNavigation(() => {
			if (box !== undefined) connectionSettings.closeEditor();
			setDelegateTarget((previous) => (box === undefined ? undefined : { box, request: (previous?.request ?? 0) + 1 }));
			dispatchPanel({ type: "primary-opened", panel: "connections" });
		});

	const openChat = (chatId: string, messageId: number | null = null) => {
		dispatchStory({ type: "preview-changed", preview: null });
		if (chatId !== session.activeChatId) generation.conversationSwitched();
		session.selectChat(chatId, messageId);
		dispatchPanel({ type: "workspace-reset" });
	};
	const selectChat = (chatId: string, messageId: number | null = null) => {
		const open = () => openChat(chatId, messageId);
		if (chatId === session.activeChatId) {
			saveNavigation.requestNavigation(open);
			return;
		}
		saveNavigation.requestChatLeave((commit) => {
			if (
				previewNavigationNeedsConfirmation(story.preview, Number(session.activeChatId), Number(chatId)) &&
				!window.confirm("Discard Preview mode and open another Chat?")
			)
				return;
			commit(open);
		});
	};

	const conversation = session.conversation;
	const generationRunning = generation.isGenerating || (conversation?.activeGenerations.length ?? 0) > 0;
	const fork = async (name: string, trimVariants: boolean): Promise<string | null> => {
		if (conversation === null || forkRequest === null) return "The Chat is not available.";
		let error: string | null = null;
		const applied = await runConversationCommand(
			{
				conversationId: conversation.id,
				revision: () => (isStoryReady(story) ? story.revision : null),
				exact: true,
				onConversationChange: session.setConversation,
				setNotice: (notice) => {
					error = notice;
				},
				isCurrent: () => !session.signal.aborted,
			},
			async (revision) => {
				const result = await forkConversation(conversation.id, { expectedRevision: revision, at: forkRequest.at, name, trimVariants });
				return result.outcome === "available" ? { outcome: "operation", operation: result.value } : result;
			},
			{
				onOperation: (result) => {
					invalidateChatLists(client);
					forkRequest.commit(() => {
						openChat(String(result.conversation.id));
						if (result.rewind) generation.restoreRewind(result.conversation, result.rewind);
					});
					setForkNotice(
						result.omittedBoxes.length ? `Boxes not copied because they are not installed: ${result.omittedBoxes.join(", ")}.` : null,
					);
					setForkRequest(null);
				},
			},
		);
		return applied ? null : (error ?? "The Fork could not be created. Try again.");
	};
	const unlinkFork = () => {
		if (conversation === null) return;
		void runConversationCommand(
			{
				conversationId: conversation.id,
				revision: () => conversation.revision,
				exact: true,
				onConversationChange: session.setConversation,
				setNotice: setForkNotice,
				isCurrent: () => !session.signal.aborted,
			},
			{ type: "unlink-fork" },
		);
	};
	const openForkSource = () => {
		const source = conversation?.forkedFrom;
		if (!source) return;
		selectChat(String(source.conversationId), source.messageId);
	};
	const boxWindows = useBoxWindows(conversation?.id ?? null);
	const generationDetailsTarget = panelState.generationDetailsTarget;
	const inspectorBox = panelState.detailsSurface === null ? undefined : boxIdOf(panelState.detailsSurface);
	const inspector =
		inspectorBox === undefined || conversation === null || !boxPresent(conversation, inspectorBox)
			? undefined
			: boxClient(inspectorBox)?.Inspector;
	useEffect(() => {
		if (inspectorBox !== undefined && conversation !== null && !boxPresent(conversation, inspectorBox))
			dispatchPanel({ type: "details-closed" });
	}, [conversation, inspectorBox]);

	const openActiveGenerationDetails = () =>
		saveNavigation.requestNavigation(() => {
			if (assemblyActive || session.conversation === null || generation.selectedGenerationTarget === undefined) return;
			dispatchPanel({
				type: "generation-details-opened",
				target: {
					type: "active",
					conversationId: session.conversation.id,
					generationId: generation.selectedGenerationTarget.generationId,
				},
			});
		});

	const openBoxInspector = (box: string, focus: { messageId: number } | null) => {
		if (assemblyActive) return;
		saveNavigation.requestNavigation(() => dispatchPanel({ type: "box-inspector-opened", box, focus }));
	};

	const openVariantDetails = (messageId: number, variantId: number) =>
		saveNavigation.requestNavigation(() => {
			if (assemblyActive || session.conversation === null) return;
			dispatchPanel({
				type: "generation-details-opened",
				target: { type: "variant", conversationId: session.conversation.id, messageId, variantId },
			});
		});

	const paintDisabledReason = assemblyActive
		? "Close the Prompt Plan preview to paint."
		: story.preview !== null
			? "Confirm or cancel the Swipe preview to paint."
			: undefined;
	const composerRef = useRef<ComposerHandle>(null);
	const paintDrafts = useRef(new Map<number, Pick<PaintTarget, "brief" | "ask">>());
	const openPaint = (variantId: number, brief?: string, ask = "", adopt?: () => Promise<boolean>) => {
		if (paintDisabledReason !== undefined) return;
		saveNavigation.requestNavigation(async () => {
			if (adopt && !(await adopt())) return;
			const draft = brief === undefined ? (paintDrafts.current.get(variantId) ?? { brief: "", ask: "" }) : { brief, ask };
			paintDrafts.current.set(variantId, draft);
			dispatchPanel({ type: "paint-opened", target: { variantId, ...draft, requestId: ++nextPaintRequest } });
		});
	};
	const controlToaster = useRef<ControlChangeToasterHandle>(null);
	// @approved
	// On narrow viewports every panel is a full-screen layer, so the story under it leaves the tab order.
	const narrow = useNarrow();
	const covered = narrow && (panelState.primaryPanel !== null || panelState.detailsSurface !== null || assemblyActive || newChatOpen);

	return (
		<IllustrationActionsContext
			value={{
				addToComposer: !generation.assemblyAvailable
					? null
					: (name, hash) => {
							if (narrow) dispatchPanel({ type: "primary-closed" });
							composerRef.current?.insertReference(name, hash);
						},
				editBrief: paintDisabledReason === undefined ? openPaint : null,
				editBriefDisabledReason: paintDisabledReason,
			}}
		>
			<ChatPins.Provider value={conversation ?? noPins}>
				<VariantStreamsContext value={generation.streams}>
					<Toast.Provider duration={8_000} swipeDirection="right">
						<div className="workspace" data-ambience="coral">
							<div className="ambient-field" aria-hidden="true" />
							<NavigationRail activePanel={panelState.primaryPanel} inspecting={inspectionLocked} onOpenPanel={togglePanel} />
							<NavigationDrawer
								open={navigationOpen}
								onOpenChange={setNavigationOpen}
								activePanel={panelState.primaryPanel}
								inspecting={inspectionLocked}
								onOpenPanel={togglePanel}
							/>

							<SaveGuardContext.Provider value={registerWorkspaceGuard}>
								<SaveNavigationContext.Provider value={saveNavigation.requestNavigation}>
									<CoveredLayer inert={narrow && (newChatOpen || panelState.inspector !== null)}>
										<PrimaryPanelView
											panel={panelState.primaryPanel}
											activeChatId={session.activeChatId}
											theme={theme}
											onThemeChange={setPersistedTheme}
											swipeBrowsing={swipeBrowsing}
											onSwipeBrowsingChange={setSwipeBrowsing}
											inspectPromptPlanBeforeGenerating={inspectPromptPlanBeforeGenerating}
											onInspectPromptPlanBeforeGeneratingChange={setInspectPromptPlanBeforeGenerating}
											onSelectChat={selectChat}
											onNewChat={onNewChat}
											onClose={() => saveNavigation.requestNavigation(() => dispatchPanel({ type: "primary-closed" }))}
											onImportLaunched={(id) => saveNavigation.requestChatLeave((commit) => commit(() => onImportLaunched(id)))}
											onActiveChatDeleted={onReload}
											conversation={session.conversation}
											onConversationChange={session.setConversation}
											connectionSettings={connectionSettings}
											delegateTarget={delegateTarget}
											generationSettings={generationSettings}
											onOpenInspector={(inspector: SplitInspector) => {
												if (!assemblyActive) dispatchPanel({ type: "inspector-opened", inspector });
											}}
											mutationsDisabled={story.preview !== null || inspectionLocked}
											onOpenPanel={togglePanel}
											onOpenWindow={boxWindows.open}
										/>
									</CoveredLayer>

									<StoryStage
										composerRef={composerRef}
										story={story}
										dispatchStory={dispatchStory}
										conversation={conversation}
										assemblyActive={assemblyActive}
										inert={covered}
										session={session}
										generation={generation}
										preview={preview}
										boxWindows={boxWindows}
										onFork={(at) =>
											saveNavigation.requestChatLeave((commit) => {
												if (
													"rewind" in at &&
													(generation.draft.get().trim() !== "" || hasMoves(generation.moves)) &&
													!window.confirm("Replace the current draft and Moves with the rewound Message?")
												)
													return;
												setForkRequest({ at, commit });
											})
										}
										swipeBrowsing={swipeBrowsing}
										onEnterPreview={(enter) =>
											inspectionNavigation.requestNavigation(() => {
												dispatchPanel({ type: "preview-entered" });
												onNewChatClose();
												enter();
											})
										}
										onOpenNavigation={() => setNavigationOpen(true)}
										onOpenCast={() => togglePanel("characters")}
										onOpenConnections={openConnections}
										onOpenPanel={togglePanel}
										onOpenInfo={() => {
											if (assemblyActive) return;
											saveNavigation.requestNavigation(() => dispatchPanel({ type: "chat-info-opened" }));
										}}
										onOpenVariables={() => {
											if (assemblyActive) return;
											saveNavigation.requestNavigation(() => dispatchPanel({ type: "macro-variables-opened" }));
										}}
										onOpenInspector={openBoxInspector}
										onInspectVariant={openVariantDetails}
										onPaint={openPaint}
										paintDisabledReason={paintDisabledReason}
										generationRunning={generationRunning}
										onOpenGenerationDetails={openActiveGenerationDetails}
										onControlChange={(text) => controlToaster.current?.show(text)}
									/>
								</SaveNavigationContext.Provider>
							</SaveGuardContext.Provider>

							<CoveredLayer inert={narrow && (newChatOpen || panelState.primaryPanel !== null)}>
								{assembly !== null && (
									<ViewTransition>
										<PromptPlanPreviewPanel
											assembly={assembly}
											onPlanChange={generation.editPromptPlanPreview}
											onRefresh={generation.refreshPromptPlanPreview}
											onSend={generation.sendPromptPlanPreview}
											onNavigateSource={onNavigateSource}
											onClose={generation.cancelPromptPlanPreview}
											onOpenSettings={() => togglePanel("settings")}
										/>
									</ViewTransition>
								)}
							</CoveredLayer>

							<CoveredLayer inert={narrow && newChatOpen}>
								{!assemblyActive && panelState.detailsSurface === "paint" && panelState.paintTarget !== null && conversation !== null && (
									<ViewTransition>
										<SaveGuardContext.Provider value={registerPaintGuard}>
											<SaveNavigationContext.Provider value={paintNavigation.requestNavigation}>
												<PaintPanel
													key={`${conversation.id}:${panelState.paintTarget.requestId}`}
													conversation={conversation}
													onConversationChange={session.setConversation}
													target={panelState.paintTarget}
													onDraftChange={(draft) => {
														const { variantId } = panelState.paintTarget!;
														paintDrafts.current.set(variantId, { ...paintDrafts.current.get(variantId)!, ...draft });
													}}
													onClose={() => dispatchPanel({ type: "details-closed" })}
												/>
											</SaveNavigationContext.Provider>
										</SaveGuardContext.Provider>
									</ViewTransition>
								)}
								{!assemblyActive && panelState.detailsSurface === "chat-info" && (
									<ViewTransition>
										<ChatInformationPanel
											key={session.activeChatId}
											conversationId={Number(session.activeChatId)}
											chatTitle={session.activeChatTitle}
											conversation={session.conversation}
											onConversationChange={session.setConversation}
											onOpenForkSource={openForkSource}
											onUnlinkFork={unlinkFork}
											onClose={() => dispatchPanel({ type: "details-closed" })}
										/>
									</ViewTransition>
								)}
								{!assemblyActive && inspector !== undefined && inspectorBox !== undefined && session.conversation !== null && (
									<ViewTransition>
										<aside className="details-panel" data-open="true" aria-label={inspector.label}>
											<BoxBoundary
												key={`${session.conversation.id}:${inspectorBox}`}
												box={inspectorBox}
												fallback={(failure) => (
													<>
														<PanelHeader title={inspector.label} onClose={() => dispatchPanel({ type: "details-closed" })} />
														{failure}
													</>
												)}
											>
												<inspector.Component
													conversation={session.conversation}
													onConversationChange={session.setConversation}
													focusRequest={panelState.boxFocus}
													onClose={() => dispatchPanel({ type: "details-closed" })}
													onNavigateSource={onNavigateSource}
													onOpenSettings={() =>
														saveNavigation.requestNavigation(() =>
															dispatchPanel({ type: "primary-opened", panel: `box-settings:${inspectorBox}` }),
														)
													}
													onOpenConnections={() => openConnections()}
												/>
											</BoxBoundary>
											<BoxOffNotice
												conversation={session.conversation}
												box={inspectorBox}
												disabled={story.preview !== null}
												onConversationChange={session.setConversation}
												className="m-4 w-auto"
											/>
										</aside>
									</ViewTransition>
								)}
								{!assemblyActive && panelState.detailsSurface === "generation-details" && generationDetailsTarget !== null && (
									<ViewTransition>
										<GenerationDetailsPanel
											target={generationDetailsTarget}
											onNavigateSource={onNavigateSource}
											onClose={() => dispatchPanel({ type: "details-closed" })}
										/>
									</ViewTransition>
								)}
								{!assemblyActive && panelState.detailsSurface === "macro-variables" && session.conversation !== null && (
									<ViewTransition>
										<MacroVariablesPanel
											key={session.conversation.id}
											conversationId={session.conversation.id}
											conversation={session.conversation}
											historyPositions={story.messages.map((message) => message.position)}
											onConversationChange={session.setConversation}
											onClose={() => dispatchPanel({ type: "details-closed" })}
										/>
									</ViewTransition>
								)}
								{!assemblyActive && panelState.inspector === "generation" && (
									<ViewTransition>
										<GenerationSettingsInspector
											conversation={session.conversation}
											controller={generationSettings}
											onClose={() => dispatchPanel({ type: "inspector-closed" })}
										/>
									</ViewTransition>
								)}
							</CoveredLayer>
							{newChatOpen && (
								<NewChatSurface beforeCreate={saveNavigation.requestChatLeave} onCreated={onNewChatCreated} onClose={onNewChatClose} />
							)}
						</div>
						<GenerationErrorToast
							error={generation.generationError}
							imageModel={generation.generationImageModel}
							retry={generation.retryGeneration}
							acknowledge={generation.acknowledgeGenerationError}
						/>
						<ControlChangeToaster ref={controlToaster} />
						{forkNotice !== null && (
							<Toast.Root
								key={forkNotice}
								className="workspace-toast"
								defaultOpen
								onOpenChange={(open) => {
									if (!open) setForkNotice(null);
								}}
							>
								<Toast.Description className="workspace-toast-description">{forkNotice}</Toast.Description>
								<Toast.Close className="icon-button" aria-label="Dismiss Fork notice">
									<X aria-hidden="true" />
								</Toast.Close>
							</Toast.Root>
						)}
						{forkRequest !== null && conversation !== null && (
							<ForkDialog name={conversation.name} running={generationRunning} onClose={() => setForkRequest(null)} onFork={fork} />
						)}
						<Toast.Viewport className="toast-viewport" />
						<UnsavedChangesDialog {...saveNavigation.dialogProps} />
						<UnsavedChangesDialog {...inspectionNavigation.dialogProps} />
						<UnsavedChangesDialog {...paintNavigation.dialogProps} />
					</Toast.Provider>
				</VariantStreamsContext>
			</ChatPins.Provider>
		</IllustrationActionsContext>
	);
}
