import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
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
	PROFILE_NOT_FOUND_ERROR,
	createConnectionSettingsControllerState,
	editIn,
	profileEditAt,
	reduceConnectionSettingsController,
	testedEditor,
	type DeletionScope,
	type HeaderEditorData,
	type ConnectionSettingsControllerAction,
} from "../../connection-settings-state";
import {
	connectionSettingsKey as settingsKey,
	publishConnectionSettings,
	useConnectionSettingsQuery,
} from "../../connection-settings-query";
import { connectionDraftValidationError } from "../../connection-settings-draft";
import { connectionProfileDraftOf } from "../../../shared/contract/connection-settings";
import { abilityFacts, abilityOf, blankProfileFor, formatsFor, provides, type Ability } from "../../../shared/api-formats";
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
const LOAD_ERROR = "Connection Settings could not be loaded.";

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
	deletionScope: DeletionScope;
	/** The saved Profiles of the open provider, one for each Ability it has. */
	providerProfiles: readonly ConnectionProfile[];
	/** Opens an Ability of the open provider, or a draft that adds it. */
	chooseAbility: (ability: Ability) => void;
	/** Leaves an Ability that was never saved. */
	dropAbility: () => void;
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
	requestProfileDeletion: (profile: ConnectionProfile | null, scope?: DeletionScope) => void;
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
	const [state, setState] = useState(createConnectionSettingsControllerState);
	const latest = useRef(state);
	const dispatch = useCallback((action: ConnectionSettingsControllerAction) => {
		const next = reduceConnectionSettingsController(latest.current, action);
		if (next !== latest.current) {
			latest.current = next;
			setState(next);
		}
		return next;
	}, []);
	const { selectedProfileId, joiningProviderId, session, testResult, pendingDeletionProfileId, deletionScope, notice, error } = state;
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
	const selectedProfile = settings?.profiles.find((profile) => profile.id === selectedProfileId);
	const providerId = selectedProfile?.providerId ?? joiningProviderId;
	const profilesOf = (id: number | null) => settings?.profiles.filter((profile) => profile.providerId === id) ?? [];
	const providerProfiles = profilesOf(providerId);
	useLayoutEffect(() => {
		if (session === null || settings === null) return;
		const server = profileEditAt(settings, selectedProfileId, joiningProviderId);
		if (server !== null) dispatch({ type: "observed", server });
	}, [dispatch, selectedProfileId, joiningProviderId, session, settings]);
	const loadError = settingsQuery.isError || presetsQuery.isError ? LOAD_ERROR : null;
	// @approved
	//  A conflict carries the revision it saw; when the cache already holds a
	//  newer one the conflict is stale and only its snapshot is folded in.
	const conflictIsStale = (actualRevision: number): boolean => {
		const current = client.getQueryData<ConnectionSettings>(settingsKey);
		return current !== undefined && actualRevision < current.revision;
	};

	const command = useMutation({
		mutationKey: ["connection-settings", "command"],
		mutationFn: saveConnectionCommand,
		onSuccess: (result) => {
			if (result.outcome === "conflict") publishConnectionSettings(client, result.current);
			if (result.outcome === "available") publishConnectionSettings(client, result.value.settings);
		},
	});
	const submit = async (payload: ConnectionSettingsCommand) => {
		const result = await command.mutateAsync(payload).catch(() => null);
		if (result?.outcome === "available" || result?.outcome === "conflict") return result;
		const message =
			result === null
				? "Connection settings could not be saved."
				: result.outcome === "invalid" || result.outcome === "unusable"
					? result.reason
					: result.outcome === "network"
						? "The connection could not be reached."
						: PROFILE_NOT_FOUND_ERROR;
		return { outcome: "failed", message } as const;
	};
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

	const chooseAbility = (ability: Ability) => {
		// Saving first can run this from before the save, so it reads what the save left.
		const current = client.getQueryData<ConnectionSettings>(settingsKey);
		if (current === undefined) return;
		const { revision } = current;
		const siblings = current.profiles.filter((profile) => profile.providerId === providerId);
		const saved = siblings.find((profile) => provides(profile.apiFormat, ability));
		const [sibling] = siblings;
		const [format] = formatsFor(ability);
		if (saved !== undefined) return dispatch({ type: "choose-profile", profile: saved, revision });
		if (sibling === undefined || format === undefined) return;
		const known = presets.find(({ profile }) => provides(profile.apiFormat, ability) && profile.requestUrl === sibling.requestUrl);
		const profile = known?.profile ?? {
			...blankProfileFor(format),
			// A Models URL with a query lists one kind of model.
			modelsUrl: siblings.find(({ modelsUrl }) => !modelsUrl.includes("?"))?.modelsUrl ?? "",
			adapter: ability === "images" && sibling.adapter === "deepseek" ? "openai-compatible" : sibling.adapter,
		};
		dispatch({
			type: "choose-preset",
			revision,
			sibling,
			preset: { profile: { ...profile, displayName: sibling.displayName, requestUrl: sibling.requestUrl } },
		});
	};

	const dropAbility = () => {
		const [sibling] = providerProfiles;
		if (sibling !== undefined) dispatch({ type: "drop-ability", sibling, revision });
	};

	const duplicateProfile = (profile: ConnectionProfile) =>
		dispatch({
			type: "choose-preset",
			revision,
			preset: {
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
		// The saved key belongs to the provider, so any of its Profiles stands for one not saved yet.
		const keyed = selectedProfile ?? providerProfiles[0];
		if (keyed !== undefined) request.profileId = keyed.id;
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
		const { session, selectedProfileId, joiningProviderId } = latest.current;
		if (settings === null || session === null || (session.status !== "clean" && session.status !== "dirty")) return false;
		const submitted = editIn(latest.current);
		const { draft, credentialDraft, headerEditorData } = submitted;
		const validationError = connectionDraftValidationError(draft, headerEditorData);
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
		const payload = { expectedRevision: session.base.revision, profile: draft, headers };
		dispatch({ type: "apply-started", submitted });
		const result = await submit(
			selectedProfileId === null
				? {
						type: "create-profile",
						...payload,
						...(joiningProviderId !== null && { providerId: joiningProviderId }),
						credential: credentialDraft || null,
					}
				: { type: "apply-profile", ...payload, profileId: selectedProfileId, ...(credentialDraft && { credential: credentialDraft }) },
		);
		const saving = latest.current.session;
		if (saving?.status !== "saving" || saving.submitted !== submitted) return false;
		const current = client.getQueryData<ConnectionSettings>(settingsKey);
		if (result.outcome === "failed" || current === undefined) {
			dispatch({ type: "apply-failed", submitted, message: result.outcome === "failed" ? result.message : PROFILE_NOT_FOUND_ERROR });
			return false;
		}
		if (result.outcome === "conflict") {
			const theirs = profileEditAt(current, selectedProfileId, joiningProviderId);
			if (theirs === null) dispatch({ type: "apply-failed", submitted, message: PROFILE_NOT_FOUND_ERROR });
			else dispatch({ type: "apply-conflicted", submitted, theirs, message: APPLY_CONFLICT_ERROR });
			return false;
		}
		const next = dispatch({ type: "apply-succeeded", submitted, settings: result.value.settings, current });
		return !saving.edited && next.session?.status === "clean" && next.error === null;
	};
	const discardDraft = () => dispatch({ type: "discard-draft" });
	const keepMine = () => dispatch({ type: "keep-mine" });

	const requestProfileDeletion = (profile: ConnectionProfile | null, scope: DeletionScope = "provider") =>
		dispatch({ type: "request-deletion", profileId: profile?.id ?? null, scope });

	const deletePendingProfile = async () => {
		if (settings === null || pendingDeletionProfileId === null || !pendingDeletionProfile) return;
		dispatch({ type: "clear-feedback" });
		const profileId = pendingDeletionProfileId;
		const { providerId, displayName, apiFormat } = pendingDeletionProfile;
		const expectedRevision = settings.revision;
		const result = await submit(
			deletionScope === "provider"
				? { type: "delete-provider", expectedRevision, providerId }
				: { type: "delete-profile", expectedRevision, profileId },
		);
		if (result.outcome === "available") {
			const { profiles, revision } = result.value.settings;
			dispatch({
				type: "delete-succeeded",
				deletedProfileId: profileId,
				notice: deletionScope === "provider" ? `${displayName} deleted.` : `${abilityFacts(abilityOf(apiFormat)).label} turned off.`,
				sibling: profiles.find((profile) => profile.providerId === providerId),
				revision,
			});
		} else if (result.outcome === "failed" || !conflictIsStale(result.actualRevision))
			dispatch({ type: "delete-failed", profileId, message: result.outcome === "failed" ? result.message : APPLY_CONFLICT_ERROR });
	};

	const resetCredential = async () => {
		if (settings === null || selectedProfileId === null) return;
		dispatch({ type: "clear-feedback" });
		const profileId = selectedProfileId;
		const result = await submit({ type: "reset-credential", expectedRevision: settings.revision, profileId, confirmed: true });
		if (result.outcome === "available") dispatch({ type: "profile-notice", profileId, notice: "Credential reset." });
		else dispatch({ type: "profile-error", profileId, message: result.outcome === "failed" ? result.message : "Credential reset failed." });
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
		deletionScope,
		providerProfiles,
		chooseAbility,
		dropAbility,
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
