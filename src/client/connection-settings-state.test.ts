import { describe, expect, test } from "bun:test";
import { connectionProfileDraftOf } from "../shared/contract/connection-settings";
import type { ConnectionProfile, ConnectionPreset } from "./connection-settings";
import type { ConnectionSettingsControllerState, ProfileEdit } from "./connection-settings-state";
import {
	createConnectionSettingsControllerState,
	editIn,
	emptyConnectionProfileDraft,
	headerEditorDataFor,
	profileEditAt,
	reduceConnectionSettingsController,
	testedEditor,
} from "./connection-settings-state";

const profile = (id: number, displayName: string, pinnedModels: string[] = ["model"]): ConnectionProfile => ({
	id,
	providerId: id,
	displayName,
	apiFormat: "chat-completions",
	requestUrl: `https://${displayName.toLowerCase()}.example/`,
	modelsUrl: "",
	modelBackend: "automatic",
	adapter: "openai-compatible",
	outputTokenRepresentation: "automatic",
	systemPlacement: "strict",
	timeoutMs: 120_000,
	pinnedModels,
	discoveryCatalog: [...pinnedModels, "discovered-model"],
	textOnlyModels: [],
	credentialState: "saved",
	headers: [{ name: "X-Client", configured: true }],
});

const preset: ConnectionPreset = {
	id: "preset",
	label: "Preset",
	description: "Preset description",
	profile: {
		displayName: "Preset draft",
		apiFormat: "chat-completions",
		requestUrl: "https://preset.example/",
		modelsUrl: "",
		modelBackend: "automatic",
		adapter: "openai-compatible",
		outputTokenRepresentation: "automatic",
		systemPlacement: "strict",
		timeoutMs: 120_000,
		pinnedModels: ["preset-model"],
	},
};

const localEdit: ProfileEdit = {
	draft: { ...emptyConnectionProfileDraft, displayName: "Local edit" },
	credentialDraft: "secret",
	headerEditorData: { "X-Client": { configured: true, operation: "replace", replacement: "local" } },
};
const savedEdit = (revision: number) => profileEditAt({ revision, profiles: [profile(1, "Saved")] }, 1)!;
const controllerState = (): ConnectionSettingsControllerState => ({
	...createConnectionSettingsControllerState(),
	selectedProfileId: 1,
	session: { status: "dirty", base: savedEdit(2), mine: localEdit },
	testResult: { outcome: "available", value: { outcome: "success", message: "Connected." } },
	pendingDeletionProfileId: 1,
	notice: "old notice",
	error: "old error",
});

describe("reduceConnectionSettingsController", () => {
	test("choosing a preset opens an unsaved new-profile draft", () => {
		const next = reduceConnectionSettingsController(controllerState(), { type: "choose-preset", preset, revision: 2 });
		const edit = editIn(next);

		expect(next.selectedProfileId).toBeNull();
		expect(next.session?.status).toBe("dirty");
		expect(edit.draft).toEqual(connectionProfileDraftOf(preset.profile));
		expect(edit.credentialDraft).toBe("");
		expect(edit.headerEditorData).toEqual({});
		expect(next.pendingDeletionProfileId).toBeNull();
		expect(next.error).toBeNull();
	});

	test("choosing a blank preset opens a new profile without unsaved changes", () => {
		const next = reduceConnectionSettingsController(controllerState(), {
			type: "choose-preset",
			preset: { ...preset, profile: emptyConnectionProfileDraft },
			revision: 2,
		});

		expect(next.selectedProfileId).toBeNull();
		expect(next.session?.status).toBe("clean");
	});

	test("a late deletion result leaves another profile's deletion confirmation open", () => {
		const confirmingB = reduceConnectionSettingsController(controllerState(), {
			type: "request-deletion",
			profileId: 2,
			scope: "provider",
		});
		const next = reduceConnectionSettingsController(confirmingB, {
			type: "delete-succeeded",
			deletedProfileId: 1,
			notice: "First deleted.",
			revision: 3,
		});

		expect(next.pendingDeletionProfileId).toBe(2);
		expect(next.notice).toBeNull();
	});

	test("editing the draft clears a test result that no longer describes it", () => {
		const next = reduceConnectionSettingsController(controllerState(), { type: "set-credential-draft", value: "other secret" });

		expect(next.testResult).toBeNull();
	});

	test("a test result for an editor that changed meanwhile is dropped", () => {
		const testing = reduceConnectionSettingsController(controllerState(), { type: "test-started" });
		const edited = reduceConnectionSettingsController(testing, {
			type: "set-draft",
			draft: { ...editIn(testing).draft, requestUrl: "http://other.test" },
		});
		const next = reduceConnectionSettingsController(edited, {
			type: "test-succeeded",
			editor: testedEditor(testing),
			result: { outcome: "available", value: { outcome: "success", message: "Connected." } },
		});

		expect(next.testResult).toBeNull();
	});

	test("a save result adopts the saved profile while the editor still matches", () => {
		const saving = reduceConnectionSettingsController(controllerState(), { type: "apply-started", submitted: localEdit });
		const settings = { revision: 3, profiles: [profile(1, "Saved"), profile(2, "Second")] };
		const next = reduceConnectionSettingsController(saving, {
			type: "apply-succeeded",
			settings,
			current: settings,
			submitted: localEdit,
		});
		const edit = editIn(next);

		expect(next.session?.status).toBe("clean");
		expect(edit.draft).toEqual(connectionProfileDraftOf(profile(1, "Saved")));
		expect(edit.headerEditorData).toEqual(headerEditorDataFor(profile(1, "Saved").headers));
		expect(edit.credentialDraft).toBe("");
	});

	test("a save result preserves a draft the editor changed while saving", () => {
		const saving = reduceConnectionSettingsController(controllerState(), { type: "apply-started", submitted: localEdit });
		const editing = reduceConnectionSettingsController(saving, {
			type: "set-draft",
			draft: { ...emptyConnectionProfileDraft, displayName: "Newer local edit" },
		});
		const settings = { revision: 3, profiles: [profile(1, "Older saved edit"), profile(2, "Second")] };
		const next = reduceConnectionSettingsController(editing, {
			type: "apply-succeeded",
			settings,
			current: settings,
			submitted: localEdit,
		});

		expect(next.selectedProfileId).toBe(1);
		expect(next.session?.status).toBe("dirty");
		expect(editIn(next).draft.displayName).toBe("Newer local edit");
	});

	test("a conflict that left the Profile unchanged keeps the draft saveable at the newer revision", () => {
		const saving = reduceConnectionSettingsController(controllerState(), { type: "apply-started", submitted: localEdit });
		const next = reduceConnectionSettingsController(saving, {
			type: "apply-conflicted",
			submitted: localEdit,
			theirs: savedEdit(5),
			message: "Changed elsewhere.",
		});
		const followed = reduceConnectionSettingsController(next, {
			type: "observed",
			server: savedEdit(5),
		});

		expect(followed.session?.status).toBe("dirty");
		expect(followed.session?.status === "dirty" && followed.session.base.revision).toBe(5);
	});

	const joining = (requestUrl: string) => {
		const opened = reduceConnectionSettingsController(createConnectionSettingsControllerState(), {
			type: "choose-preset",
			preset: { profile: { ...preset.profile, apiFormat: "images", displayName: "Saved", requestUrl: "https://saved.example/" } },
			sibling: profile(1, "Saved"),
			revision: 2,
		});
		return reduceConnectionSettingsController(opened, { type: "set-draft", draft: { ...editIn(opened).draft, requestUrl } });
	};
	const drop = (state: ConnectionSettingsControllerState, sibling = profile(1, "Saved")) =>
		reduceConnectionSettingsController(state, { type: "drop-ability", sibling, revision: 3 });

	test("turning an Ability off moves its unsaved address to the Ability that stays", () => {
		const next = drop(joining("https://typed.example/"));
		expect(next).toMatchObject({ selectedProfileId: 1, joiningProviderId: null, session: { status: "dirty", base: { revision: 3 } } });
		expect(editIn(next).draft).toEqual({ ...connectionProfileDraftOf(profile(1, "Saved")), requestUrl: "https://typed.example/" });
		expect(drop(joining("https://saved.example/")).session?.status).toBe("clean");
	});

	test("turning an Ability off keeps a conflict, whether or not a save has found it", () => {
		const elsewhere = { ...profile(1, "Saved"), requestUrl: "https://elsewhere.example/" };
		const typed = joining("https://typed.example/");
		const theirs = profileEditAt({ revision: 3, profiles: [elsewhere] }, null, 1)!;
		const mine = editIn(typed);
		for (const state of [typed, { ...typed, session: { status: "conflict" as const, mine, theirs } }]) {
			const next = drop(state, elsewhere);
			expect(next.session).toMatchObject({ status: "conflict", theirs: { revision: 3 } });
			expect(editIn(next).draft.requestUrl).toBe("https://typed.example/");
		}
	});
});
