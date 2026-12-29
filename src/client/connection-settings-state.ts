import { reduceDraft, type DraftEvent, type DraftSession, type Revisioned } from "./lib/revisioned-draft";
import type {
	ConnectionProfile,
	ConnectionProfileDraft,
	ConnectionPreset,
	ConnectionSettings,
	TestConnectionResult,
} from "./connection-settings";
import { abilityOf } from "../shared/api-formats";
import { blankConnectionProfileDraft, connectionProfileDraftOf } from "../shared/contract/connection-settings";

export const emptyConnectionProfileDraft: ConnectionProfileDraft = connectionProfileDraftOf(blankConnectionProfileDraft);

export type HeaderEditorValue = {
	configured: boolean;
	operation: "keep" | "replace" | "remove";
	replacement: string;
};

export interface HeaderEditorData {
	[name: string]: HeaderEditorValue;
}

export const headerEditorDataFor = (headers: ConnectionProfile["headers"]): HeaderEditorData => {
	const data: HeaderEditorData = {};
	for (const header of headers) {
		data[header.name] = {
			configured: header.configured,
			operation: "keep",
			replacement: "",
		};
	}
	return data;
};

/** @approved The part of the Profile editor a save writes: its fields, a replacement credential, and header changes. */
export interface ProfileEdit {
	draft: ConnectionProfileDraft;
	credentialDraft: string;
	headerEditorData: HeaderEditorData;
}

const sameEdit = (left: ProfileEdit, right: ProfileEdit) => JSON.stringify(left) === JSON.stringify(right);
/** @approved The edit a new Profile starts from, so a preset's fields are its unsaved changes. */
const blankEdit: ProfileEdit = { draft: emptyConnectionProfileDraft, credentialDraft: "", headerEditorData: {} };
const editOf = (profile: ConnectionProfile): ProfileEdit => ({
	/** @approved
	 * Project the server-owned profile shape into the only shape accepted by
	 * create/apply commands. Keeping this projection explicit prevents redacted
	 * metadata and identifiers from leaking back across the API boundary.
	 */
	draft: connectionProfileDraftOf(profile),
	credentialDraft: "",
	headerEditorData: headerEditorDataFor(profile.headers),
});

/** What an Ability added beside `sibling` starts from: the provider's fields, so a change to them elsewhere conflicts. */
const joiningEdit = ({ apiFormat, displayName, requestUrl }: ConnectionProfile): ProfileEdit => ({
	...blankEdit,
	draft: { ...emptyConnectionProfileDraft, apiFormat, displayName, requestUrl },
});

export const PROFILE_NOT_FOUND_ERROR = "The selected Profile no longer exists.";
export function profileEditAt(
	settings: ConnectionSettings,
	id: number | null,
	joiningProviderId: number | null = null,
): Revisioned<ProfileEdit> | null {
	if (id === null) {
		if (joiningProviderId === null) return { value: blankEdit, revision: settings.revision };
		const sibling = settings.profiles.find(({ providerId }) => providerId === joiningProviderId);
		return sibling === undefined ? null : { value: joiningEdit(sibling), revision: settings.revision };
	}
	const profile = settings.profiles.find((profile) => profile.id === id);
	return profile === undefined ? null : { value: editOf(profile), revision: settings.revision };
}

/** What a confirmed deletion removes: one Ability, or the provider with all of them. */
export type DeletionScope = "ability" | "provider";

export type ConnectionSettingsControllerState = {
	selectedProfileId: number | null;
	/** The provider an unsaved Profile adds an Ability to; null when it starts a new one. */
	joiningProviderId: number | null;
	// @approved
	//  The open editor's revisioned draft, null while no editor is open. A new
	// Profile drafts against the blank edit at the settings revision it opened at.
	session: DraftSession<ProfileEdit> | null;
	testResult: TestConnectionResult | null;
	pendingDeletionProfileId: number | null;
	deletionScope: DeletionScope;
	notice: string | null;
	error: string | null;
};

export const createConnectionSettingsControllerState = (): ConnectionSettingsControllerState => ({
	selectedProfileId: null,
	joiningProviderId: null,
	session: null,
	testResult: null,
	pendingDeletionProfileId: null,
	deletionScope: "provider",
	notice: null,
	error: null,
});

/** @approved The edit the open editor shows. */
export const editIn = (state: ConnectionSettingsControllerState): ProfileEdit => {
	const { session } = state;
	return session === null ? blankEdit : session.status === "clean" ? session.base.value : session.mine;
};

// @approved
//  A result started for another key is dropped, and a change of key clears it.
export const testedEditor = (state: ConnectionSettingsControllerState) => JSON.stringify([state.selectedProfileId, editIn(state)]);

const openEditor = (
	state: ConnectionSettingsControllerState,
	selectedProfileId: number | null,
	session: DraftSession<ProfileEdit> | null,
	joiningProviderId: number | null = null,
): ConnectionSettingsControllerState => ({
	...state,
	selectedProfileId,
	joiningProviderId,
	session,
	testResult: null,
	pendingDeletionProfileId: null,
	notice: null,
	error: null,
});
const draftEvent = (state: ConnectionSettingsControllerState, event: DraftEvent<ProfileEdit>) => {
	const session = reduceDraft(state.session, event, sameEdit);
	return session === state.session ? state : { ...state, session };
};
const edit = (state: ConnectionSettingsControllerState, patch: Partial<ProfileEdit>) =>
	draftEvent(state, { type: "edited", mine: { ...editIn(state), ...patch } });
const savingClaims = (state: ConnectionSettingsControllerState, submitted: ProfileEdit) =>
	state.session?.status === "saving" && state.session.submitted === submitted;

export type ConnectionSettingsControllerAction =
	| { type: "choose-preset"; preset: Pick<ConnectionPreset, "profile">; revision: number; sibling?: ConnectionProfile }
	| { type: "drop-ability"; sibling: ConnectionProfile; revision: number }
	| { type: "choose-profile"; profile: ConnectionProfile; revision: number }
	| { type: "observed"; server: Revisioned<ProfileEdit> }
	| { type: "set-draft"; draft: ConnectionProfileDraft }
	| { type: "close-editor" }
	| { type: "discard-draft" }
	| { type: "keep-mine" }
	| { type: "set-credential-draft"; value: string }
	| { type: "set-header-editor-data"; value: HeaderEditorData }
	| { type: "request-deletion"; profileId: number | null; scope: DeletionScope }
	| { type: "clear-feedback" }
	| { type: "set-error"; message: string }
	| { type: "test-started" }
	| { type: "test-succeeded"; editor: string; result: TestConnectionResult }
	| { type: "test-failed"; editor: string; message: string }
	| { type: "profile-notice"; profileId: number; notice: string }
	| { type: "profile-error"; profileId: number; message: string }
	| { type: "apply-started"; submitted: ProfileEdit }
	| { type: "apply-succeeded"; settings: ConnectionSettings; current: ConnectionSettings; submitted: ProfileEdit }
	| { type: "apply-conflicted"; submitted: ProfileEdit; theirs: Revisioned<ProfileEdit>; message: string }
	| { type: "apply-failed"; submitted: ProfileEdit; message: string }
	| { type: "delete-succeeded"; deletedProfileId: number; notice: string; sibling?: ConnectionProfile; revision: number }
	| { type: "delete-failed"; profileId: number; message: string };

export function reduceConnectionSettingsController(
	state: ConnectionSettingsControllerState,
	action: ConnectionSettingsControllerAction,
): ConnectionSettingsControllerState {
	const next = reduceEditor(state, action);
	return next.testResult === null || testedEditor(next) === testedEditor(state) ? next : { ...next, testResult: null };
}

function reduceEditor(
	state: ConnectionSettingsControllerState,
	action: ConnectionSettingsControllerAction,
): ConnectionSettingsControllerState {
	switch (action.type) {
		case "choose-preset": {
			const base = action.sibling === undefined ? blankEdit : joiningEdit(action.sibling);
			const opened = reduceDraft(null, { type: "observed", server: { value: base, revision: action.revision } }, sameEdit);
			const session = reduceDraft(
				opened,
				{ type: "edited", mine: { ...blankEdit, draft: connectionProfileDraftOf(action.preset.profile) } },
				sameEdit,
			);
			return openEditor(state, null, session, action.sibling?.providerId);
		}
		// The provider's unsaved name, address, key and headers move to the Ability that stays.
		case "drop-ability": {
			const { draft, credentialDraft, headerEditorData } = editIn(state);
			const opened = reduceEditor(state, { type: "choose-profile", profile: action.sibling, revision: action.revision });
			if (state.session === null || state.session.status === "clean") return opened;
			const moved = edit(opened, {
				draft: { ...editIn(opened).draft, displayName: draft.displayName, requestUrl: draft.requestUrl },
				credentialDraft,
				...(state.joiningProviderId === null && { headerEditorData }),
			});
			// Edits made against fields that have changed since are still a conflict.
			const { session } = state;
			const current =
				session.status !== "conflict" &&
				session.base.value.draft.displayName === action.sibling.displayName &&
				session.base.value.draft.requestUrl === action.sibling.requestUrl;
			if (current || moved.session?.status !== "dirty") return moved;
			return { ...moved, session: { status: "conflict", mine: moved.session.mine, theirs: moved.session.base } };
		}
		case "choose-profile":
			return openEditor(state, action.profile.id, {
				status: "clean",
				base: { value: editOf(action.profile), revision: action.revision },
			});
		case "observed":
			return draftEvent(state, { type: "observed", server: action.server });
		case "set-draft":
			return edit(state, { draft: action.draft });
		case "close-editor":
			return { ...state, selectedProfileId: null, joiningProviderId: null, session: null, notice: null, error: null };
		case "discard-draft":
			if (state.selectedProfileId === null) return reduceEditor(state, { type: "close-editor" });
			return { ...draftEvent(state, { type: "discarded" }), notice: null, error: null };
		case "keep-mine":
			return draftEvent(state, { type: "kept-mine" });
		case "set-credential-draft":
			return edit(state, { credentialDraft: action.value });
		case "set-header-editor-data":
			return edit(state, { headerEditorData: action.value });
		case "request-deletion":
			return {
				...state,
				pendingDeletionProfileId: action.profileId,
				deletionScope: action.scope,
				notice: null,
				error: null,
			};
		case "clear-feedback":
			return { ...state, notice: null, error: null };
		case "set-error":
			return { ...state, error: action.message };
		case "test-started":
			return { ...state, testResult: null, notice: null, error: null };
		case "test-succeeded":
			return action.editor === testedEditor(state) ? { ...state, testResult: action.result } : state;
		case "test-failed":
			return action.editor === testedEditor(state) ? { ...state, error: action.message } : state;
		case "profile-notice":
			return action.profileId === state.selectedProfileId ? { ...state, notice: action.notice, error: null } : state;
		case "profile-error":
			return action.profileId === state.selectedProfileId ? { ...state, error: action.message } : state;
		case "apply-started":
			return { ...draftEvent(state, { type: "save-started", submitted: action.submitted }), notice: null, error: null };
		case "apply-succeeded": {
			if (!savingClaims(state, action.submitted) || state.session?.status !== "saving") return state;
			const name = action.submitted.draft.displayName.trim().replace(/\s+/g, " ");
			const saved = action.settings.profiles.find((profile) =>
				state.selectedProfileId === null
					? profile.displayName === name && abilityOf(profile.apiFormat) === abilityOf(action.submitted.draft.apiFormat)
					: profile.id === state.selectedProfileId,
			);
			const seen = saved === undefined ? null : profileEditAt(action.current, saved.id);
			if (saved === undefined || seen === null)
				return { ...draftEvent(state, { type: "failed", submitted: action.submitted }), error: PROFILE_NOT_FOUND_ERROR };
			const next = draftEvent(
				{ ...state, session: { ...state.session, seen } },
				{
					type: "saved",
					submitted: action.submitted,
					saved: { value: editOf(saved), revision: action.settings.revision },
				},
			);
			return { ...next, selectedProfileId: saved.id, joiningProviderId: null, error: null };
		}
		case "apply-conflicted": {
			if (!savingClaims(state, action.submitted)) return state;
			const next = draftEvent(state, { type: "conflicted", submitted: action.submitted, theirs: action.theirs });
			return next.session?.status === "conflict" ? next : { ...next, error: action.message };
		}
		case "apply-failed":
			return { ...draftEvent(state, { type: "failed", submitted: action.submitted }), error: action.message };
		case "delete-succeeded":
			if (state.pendingDeletionProfileId !== action.deletedProfileId) return state;
			return {
				// An editor open on the removed Ability moves to one the provider still has.
				...(state.selectedProfileId === action.deletedProfileId && action.sibling !== undefined
					? reduceEditor(state, { type: "drop-ability", sibling: action.sibling, revision: action.revision })
					: state),
				pendingDeletionProfileId: null,
				notice: action.notice,
				error: null,
			};
		case "delete-failed":
			return state.pendingDeletionProfileId === action.profileId ? { ...state, error: action.message } : state;
	}
}
