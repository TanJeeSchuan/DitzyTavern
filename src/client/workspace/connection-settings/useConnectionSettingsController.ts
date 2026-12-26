import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useReducer, useRef } from "react";
import {
	loadConnectionPresets,
	refreshDiscoveryCatalog,
	saveConnectionCommand,
	testConnectionDraft,
	type ConnectionHeaderOperation,
	type ConnectionProfile,
	type ConnectionProfileDraft,
	type ConnectionPreset,
	type ConnectionSettings,
	type ConnectionSettingsCommand,
	type TestConnectionDraftInput,
	type TestConnectionResult,
} from "../../connection-settings";
import {
	blankEdit,
	createConnectionSettingsControllerState,
	editIn,
	editOf,
	reduceConnectionSettingsController,
	testedEditor,
	type HeaderEditorData,
	type ConnectionSettingsControllerAction,
	type ProfileEdit,
} from "../../connection-settings-state";
import {
	connectionSettingsKey as settingsKey,
	publishConnectionSettings,
	useConnectionSettingsQuery,
} from "../../connection-settings-query";
import { connectionDraftValidationError } from "../../connection-settings-draft";
import { connectionProfileDraftOf } from "../../../shared/contract/connection-settings";
import { resolveRequestUrl } from "../../../shared/connection-url";

function headerOperationsFor(data: HeaderEditorData): ConnectionHeaderOperation[] {
	return Object.entries(data).map(([name, value]) => {
		if (value.operation === "replace") return { name, operation: "replace", value: value.replacement };
		if (value.operation === "remove") return { name, operation: "remove" };
		return { name, operation: "keep" };
	});
}

// @approved
//  The command-failure wording shared by every Profile command handler; the
// conflict variant is passed per command because it names what was preserved.
const APPLY_CONFLICT_ERROR = "These settings changed elsewhere. Your unsaved draft is preserved.";
const PROFILE_NOT_FOUND_ERROR = "The selected Profile no longer exists.";
const LOAD_ERROR = "Connection Settings could not be loaded.";

// @approved
//  One submission shape per Profile command family, so the shared command
// mutation can adopt the server's copy for the editor that sent it.
type ConnectionCommandSubmission =
	| { type: "apply"; command: ConnectionSettingsCommand; submitted: ProfileEdit }
	| { type: "delete"; command: Extract<ConnectionSettingsCommand, { type: "delete-profile" }>; deletedDisplayName: string }
	| { type: "reset-credential"; command: Extract<ConnectionSettingsCommand, { type: "reset-credential" }> };

export type ConnectionSettingsController = {
	settings: ConnectionSettings | null;
	presets: ConnectionPreset[];
	loading: boolean;
	selectedProfileId: number | null;
	draft: ConnectionProfileDraft;
	credentialDraft: string;
	headerEditorData: HeaderEditorData;
	testModelId: string;
	testResult: TestConnectionResult | null;
	testPending: boolean;
	discoveryPending: boolean;
	discoveryCatalog: readonly string[];
	pendingDeletionProfileId: number | null;
	editorOpen: boolean;
	canSave: boolean;
	dirty: boolean;
	saving: boolean;
	validationError: string | null;
	/** @approved The draft lost its save to a change elsewhere; saving waits for Keep my edits or Load saved version. */
	conflict: boolean;
	notice: string | null;
	error: string | null;
	selectedProfile: ConnectionProfile | undefined;
	pendingDeletionProfile: ConnectionProfile | undefined;
	refreshModelsDisabledReason: string | undefined;
	resolvedRequestUrl: string;
	choosePreset: (preset: ConnectionPreset) => void;
	chooseProfile: (profile: ConnectionProfile) => void;
	duplicateProfile: (profile: ConnectionProfile) => void;
	closeEditor: () => void;
	setDraft: (draft: ConnectionProfileDraft) => void;
	setCredentialDraft: (value: string) => void;
	setHeaderEditorData: (value: HeaderEditorData) => void;
	testDraft: () => Promise<void>;
	refreshModels: () => Promise<void>;
	applyDraft: () => Promise<boolean>;
	discardDraft: () => void;
	keepMine: () => void;
	requestProfileDeletion: (profile: ConnectionProfile | null) => void;
	deletePendingProfile: () => Promise<void>;
	resetCredential: () => Promise<void>;
};

/** @approved
 * Owns the Connection Settings editor: the server catalog lives in the
 * react-query cache, while this hook reduces the focused slices the editor
 * edits — Profile draft, selection and menus, test result, and user-facing
 * feedback. The Profile command handlers share one command mutation.
 */
export function useConnectionSettingsController(): ConnectionSettingsController {
	const client = useQueryClient();
	const [state, dispatch] = useReducer(reduceConnectionSettingsController, undefined, createConnectionSettingsControllerState);
	const latest = useRef(state);
	latest.current = state;
	// @approved
	//  Whether each save left the draft saved: clean, with nothing typed while
	// it was in flight. It is settled ahead of the render, so the save reports it.
	const saved = useRef(new WeakMap<ProfileEdit, boolean>());
	const settleApply = (action: ConnectionSettingsControllerAction & { submitted: ProfileEdit }) => {
		// @approved
		//  The cache may hold a newer copy of the Profile the draft has not rendered yet; it reaches the draft first.
		const cached = client.getQueryData<ConnectionSettings>(settingsKey);
		const profileId = latest.current.selectedProfileId;
		const current = profileId === null ? undefined : cached?.profiles.find((profile) => profile.id === profileId);
		if (cached !== undefined && current !== undefined) {
			const observed = { type: "observed", server: { value: editOf(current), revision: cached.revision } } as const;
			latest.current = reduceConnectionSettingsController(latest.current, observed);
			dispatch(observed);
		}
		const session = latest.current.session;
		const edited = session?.status === "saving" && session.edited;
		latest.current = reduceConnectionSettingsController(latest.current, action);
		saved.current.set(action.submitted, action.type === "apply-succeeded" && !edited && latest.current.session?.status === "clean");
		dispatch(action);
	};
	const { selectedProfileId, session, testResult, pendingDeletionProfileId, notice, error } = state;
	const { draft, credentialDraft, headerEditorData } = editIn(state);
	const testModelId = draft.pinnedModels[0] ?? "";
	const editorOpen = session !== null;
	const settingsQuery = useConnectionSettingsQuery();
	const presetsQuery = useQuery({
		queryKey: ["connection-settings", "presets"],
		staleTime: Infinity,
		queryFn: async ({ signal }) => {
			await Promise.resolve();
			signal.throwIfAborted();
			return loadConnectionPresets(signal);
		},
	});
	const settings = settingsQuery.data ?? null;
	const presets = presetsQuery.data ?? [];
	// @approved
	//  The open draft follows each settings revision through its revisioned
	// session: a new Profile against the blank edit, a saved one against its own.
	const serverProfile = selectedProfileId === null ? undefined : settings?.profiles.find((profile) => profile.id === selectedProfileId);
	const serverEdit = selectedProfileId === null ? blankEdit : serverProfile === undefined ? null : editOf(serverProfile);
	if (session !== null && settings !== null && serverEdit !== null) {
		const action = { type: "observed", server: { value: serverEdit, revision: settings.revision } } as const;
		if (reduceConnectionSettingsController(state, action) !== state) dispatch(action);
	}
	const loadError = settingsQuery.isError || presetsQuery.isError ? LOAD_ERROR : null;
	// @approved
	//  A conflict carries the revision it saw; when the cache already holds a
	//  newer one the conflict is stale and only its snapshot is folded in.
	const conflictIsStale = (actualRevision: number): boolean => {
		const current = client.getQueryData<ConnectionSettings>(settingsKey);
		return current !== undefined && actualRevision < current.revision;
	};

	const failCommand = (submission: ConnectionCommandSubmission, message: string) => {
		if (submission.type === "apply") settleApply({ type: "apply-failed", submitted: submission.submitted, message });
		else
			dispatch({
				type: submission.type === "delete" ? "delete-failed" : "profile-error",
				profileId: submission.command.profileId,
				message,
			});
	};
	const command = useMutation({
		mutationKey: ["connection-settings", "command"],
		mutationFn: (submission: ConnectionCommandSubmission) => saveConnectionCommand(submission.command),
		onSuccess: (result, submission) => {
			if (result.outcome === "conflict") {
				publishConnectionSettings(client, result.current);
				if (submission.type === "reset-credential") failCommand(submission, "Credential reset failed.");
				else if (submission.type === "apply") {
					const id = submission.command.type === "apply-profile" ? submission.command.profileId : null;
					const current = result.current.profiles.find((profile) => profile.id === id);
					const theirs = id === null ? blankEdit : current === undefined ? null : editOf(current);
					const { submitted } = submission;
					if (theirs === null) settleApply({ type: "apply-failed", submitted, message: PROFILE_NOT_FOUND_ERROR });
					else
						settleApply({
							type: "apply-conflicted",
							submitted,
							theirs: { value: theirs, revision: result.current.revision },
							message: APPLY_CONFLICT_ERROR,
						});
				} else if (!conflictIsStale(result.actualRevision)) failCommand(submission, APPLY_CONFLICT_ERROR);
				return;
			}
			if (result.outcome !== "available") {
				const message =
					result.outcome === "invalid" || result.outcome === "unusable"
						? result.reason
						: result.outcome === "network"
							? "The connection could not be reached."
							: PROFILE_NOT_FOUND_ERROR;
				failCommand(submission, message);
				return;
			}
			publishConnectionSettings(client, result.value.settings);
			// @approved
			//  The save settles with the copy it wrote; a newer one in the cache reaches the draft as an observation.
			if (submission.type === "apply")
				settleApply({ type: "apply-succeeded", settings: result.value.settings, submitted: submission.submitted });
			else if (submission.type === "delete")
				dispatch({
					type: "delete-succeeded",
					deletedProfileId: submission.command.profileId,
					deletedDisplayName: submission.deletedDisplayName,
				});
			else dispatch({ type: "profile-notice", profileId: submission.command.profileId, notice: "Credential reset." });
		},
		onError: (_error, submission) => failCommand(submission, "Connection settings could not be saved."),
	});
	const test = useMutation({
		mutationKey: ["connection-settings", "test"],
		mutationFn: ({ request }: { request: TestConnectionDraftInput; editor: string }) => testConnectionDraft(request),
		onSuccess: (result, { editor }) => dispatch({ type: "test-succeeded", editor, result }),
		onError: (_error, { editor }) => dispatch({ type: "test-failed", editor, message: "Test Connection could not be completed." }),
	});
	const discoveryKey = ["connection-settings", "discovery", selectedProfileId];
	const discoveryPending = useIsMutating({ mutationKey: discoveryKey }) > 0;
	const refresh = useMutation({
		mutationKey: discoveryKey,
		mutationFn: refreshDiscoveryCatalog,
		onSuccess: (result, profileId) => {
			if (result.outcome === "conflict") {
				publishConnectionSettings(client, result.current);
				if (!conflictIsStale(result.actualRevision))
					dispatch({
						type: "profile-error",
						profileId,
						message: "Connection Settings changed while models were refreshing. Your draft is preserved.",
					});
				return;
			}
			if (result.outcome !== "available") {
				dispatch({
					type: "profile-error",
					profileId,
					message:
						result.outcome === "invalid" || result.outcome === "unusable"
							? result.reason
							: result.outcome === "not-found"
								? PROFILE_NOT_FOUND_ERROR
								: "Model catalog refresh could not be completed.",
				});
				return;
			}
			if (result.value.outcome === "success") {
				const refreshed = result.value.profile;
				const settingsRevision = result.value.settingsRevision;
				void client.cancelQueries({ queryKey: settingsKey });
				client.setQueryData<ConnectionSettings>(settingsKey, (current) =>
					current === undefined || settingsRevision < current.revision
						? current
						: {
								revision: settingsRevision,
								profiles: current.profiles.map((profile) => (profile.id === refreshed.id ? refreshed : profile)),
							},
				);
				const count = refreshed.discoveryCatalog.length;
				dispatch({
					type: "profile-notice",
					profileId,
					notice: `Model catalog refreshed. ${count} ${count === 1 ? "model" : "models"} available.`,
				});
				return;
			}
			dispatch({
				type: "profile-error",
				profileId,
				message: result.value.outcome === "failure" ? result.value.message : PROFILE_NOT_FOUND_ERROR,
			});
		},
		onError: (_error, profileId) =>
			dispatch({ type: "profile-error", profileId, message: "Model catalog refresh could not be completed." }),
	});

	const setDraft = (value: ConnectionProfileDraft) => dispatch({ type: "set-draft", draft: value });
	const setCredentialDraft = (value: string) => dispatch({ type: "set-credential-draft", value });
	const setHeaderEditorData = (value: HeaderEditorData) => dispatch({ type: "set-header-editor-data", value });

	const selectedProfile = settings?.profiles.find((profile) => profile.id === selectedProfileId);
	const pendingDeletionProfile = settings?.profiles.find((profile) => profile.id === pendingDeletionProfileId);
	const unsavedEndpointUrl =
		selectedProfile?.modelsUrl.trim() !== draft.modelsUrl.trim() || selectedProfile?.requestUrl.trim() !== draft.requestUrl.trim();
	const discoveryCatalog = unsavedEndpointUrl ? [] : (selectedProfile?.discoveryCatalog ?? []);
	const refreshModelsDisabledReason =
		selectedProfileId === null
			? "Save this connection before refreshing."
			: draft.modelsUrl.trim().length === 0
				? "Enter a Models URL before refreshing."
				: unsavedEndpointUrl
					? "Save URL changes before refreshing."
					: discoveryPending
						? "A model refresh is already in progress."
						: undefined;
	const resolvedRequestUrl = useMemo(() => {
		if (draft.requestUrl.trim().length === 0) return "";
		try {
			return resolveRequestUrl(draft.requestUrl, draft.apiFormat, { adapter: draft.adapter, references: false });
		} catch (error) {
			return error instanceof Error ? `Invalid: ${error.message}` : "Invalid request URL";
		}
	}, [draft.apiFormat, draft.adapter, draft.requestUrl]);
	const validationError = connectionDraftValidationError(draft, headerEditorData);
	const conflict = session?.status === "conflict";
	const canSave = settings !== null && validationError === null && !conflict;
	const dirty =
		session !== null && (session.status === "dirty" || session.status === "conflict" || (session.status === "saving" && session.edited));
	const revision = settings?.revision ?? 0;

	const choosePreset = (preset: ConnectionPreset) => {
		dispatch({ type: "choose-preset", preset, revision });
	};

	const chooseProfile = (profile: ConnectionProfile) => {
		dispatch({ type: "choose-profile", profile, revision });
	};

	const duplicateProfile = (profile: ConnectionProfile) =>
		dispatch({
			type: "choose-preset",
			revision,
			preset: {
				id: `profile-${profile.id}`,
				label: profile.displayName,
				description: "",
				profile: { ...connectionProfileDraftOf(profile), displayName: `${profile.displayName} copy` },
			},
		});

	const closeEditor = () => dispatch({ type: "close-editor" });

	const testDraft = async () => {
		if (validationError !== null) {
			dispatch({ type: "set-error", message: validationError });
			return;
		}
		if (testModelId.trim().length === 0) {
			dispatch({ type: "set-error", message: "Enter a model ID before testing this Connection Profile." });
			return;
		}
		dispatch({ type: "test-started" });
		const request: TestConnectionDraftInput = {
			profile: draft,
			modelId: testModelId,
			headers: headerOperationsFor(headerEditorData),
		};
		if (selectedProfileId !== null) request.profileId = selectedProfileId;
		test.mutate({ request, editor: testedEditor(state) });
	};

	const refreshModels = async () => {
		if (selectedProfileId === null) {
			dispatch({ type: "set-error", message: "Save this connection before refreshing its Models URL." });
			return;
		}
		if (draft.modelsUrl.trim().length === 0) {
			dispatch({ type: "set-error", message: "Refresh requires an exact Models URL." });
			return;
		}
		if (unsavedEndpointUrl) {
			dispatch({ type: "set-error", message: "Save URL changes before refreshing the catalog." });
			return;
		}
		dispatch({ type: "clear-feedback" });
		refresh.mutate(selectedProfileId);
	};

	// @approved
	//  A save sends the revision its draft started from, never the cache's
	// latest, so a Profile changed elsewhere meanwhile conflicts instead of being overwritten.
	const applyDraft = async () => {
		if (settings === null || session === null || (session.status !== "clean" && session.status !== "dirty")) return false;
		if (validationError !== null) {
			dispatch({ type: "set-error", message: validationError });
			return false;
		}
		let headers: ConnectionHeaderOperation[];
		try {
			headers = headerOperationsFor(headerEditorData);
		} catch {
			dispatch({ type: "set-error", message: "Custom header drafts are invalid." });
			return false;
		}
		const submitted = editIn(state);
		const expectedRevision = session.base.revision;
		dispatch({ type: "apply-started", submitted });
		const commandPayload: ConnectionSettingsCommand =
			selectedProfileId === null
				? {
						type: "create-profile",
						expectedRevision,
						profile: draft,
						credential: credentialDraft.length > 0 ? credentialDraft : null,
						headers,
					}
				: { type: "apply-profile", expectedRevision, profileId: selectedProfileId, profile: draft, headers };
		if (credentialDraft.length > 0) commandPayload.credential = credentialDraft;
		await command.mutateAsync({ type: "apply", command: commandPayload, submitted }).catch(() => null);
		return saved.current.get(submitted) === true;
	};
	const discardDraft = () => dispatch({ type: "discard-draft" });
	const keepMine = () => dispatch({ type: "keep-mine" });

	const requestProfileDeletion = (profile: ConnectionProfile | null) =>
		dispatch({ type: "request-deletion", profileId: profile?.id ?? null });

	const deletePendingProfile = async () => {
		if (settings === null || pendingDeletionProfileId === null || !pendingDeletionProfile) return;
		dispatch({ type: "clear-feedback" });
		await command.mutateAsync({
			type: "delete",
			command: { type: "delete-profile", expectedRevision: settings.revision, profileId: pendingDeletionProfile.id },
			deletedDisplayName: pendingDeletionProfile.displayName,
		});
	};

	const resetCredential = async () => {
		if (settings === null || selectedProfileId === null) return;
		dispatch({ type: "clear-feedback" });
		await command.mutateAsync({
			type: "reset-credential",
			command: { type: "reset-credential", expectedRevision: settings.revision, profileId: selectedProfileId, confirmed: true },
		});
	};

	return {
		settings,
		presets,
		loading: settingsQuery.isPending || presetsQuery.isPending,
		selectedProfileId,
		draft,
		credentialDraft,
		headerEditorData,
		testModelId,
		testResult,
		testPending: test.isPending,
		discoveryPending,
		discoveryCatalog,
		pendingDeletionProfileId,
		editorOpen,
		canSave,
		dirty,
		saving: command.isPending,
		validationError,
		conflict,
		notice,
		error: error ?? loadError,
		selectedProfile,
		pendingDeletionProfile,
		refreshModelsDisabledReason,
		resolvedRequestUrl,
		choosePreset,
		chooseProfile,
		duplicateProfile,
		closeEditor,
		setDraft,
		setCredentialDraft,
		setHeaderEditorData,
		testDraft,
		refreshModels,
		applyDraft,
		discardDraft,
		keepMine,
		requestProfileDeletion,
		deletePendingProfile,
		resetCredential,
	};
}
