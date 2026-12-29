import { installFetch as installRawFetch } from "../../test-fixtures/conversation";
import { expect, test } from "bun:test";
import { flushHook, renderHook } from "../../test-fixtures/render-hook";
import { QueryClient } from "@tanstack/react-query";
import { blankConnectionProfileDraft } from "../../../shared/contract/connection-settings";
import type { ConnectionProfile, ConnectionSettings } from "../../connection-settings";

const { useConnectionSettingsController } = await import("./useConnectionSettingsController");
const key = ["connection-settings", "settings"];
const profile = (name: string): ConnectionProfile => ({
	...blankConnectionProfileDraft,
	id: 1,
	providerId: 1,
	displayName: name,
	requestUrl: "https://provider.example/v1",
	credentialState: "saved",
	discoveryCatalog: [],
	textOnlyModels: [],
	headers: [],
});
const settings = (revision: number, name: string): ConnectionSettings => ({ revision, profiles: [profile(name)] });
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
const installFetch = (handler: (url: string, init?: RequestInit) => Promise<Response>) =>
	installRawFetch((input, init) => handler(String(input), init));

test("a late settings read cannot roll back a successful save", async () => {
	const cache = client();
	cache.setQueryData(key, settings(2, "Original"));
	const lateRead = Promise.withResolvers<Response>();
	let reads = 0;
	let expectedRevision: unknown;
	installFetch(async (url, init) => {
		if (url.endsWith("/presets")) return Response.json({ presets: [] });
		if (url.endsWith("/commands")) {
			expectedRevision = JSON.parse(String(init?.body)).expectedRevision;
			return Response.json({ outcome: "applied", settings: settings(3, "Saved") });
		}
		reads++;
		return lateRead.promise;
	});
	const editor = await renderHook(useConnectionSettingsController, cache);
	await editor.act(async () => {
		void cache.refetchQueries({ queryKey: key }, { cancelRefetch: false });
	});
	await editor.act(async () => editor.current.chooseProfile(profile("Original")));
	await editor.act(async () => editor.current.setDraft({ ...editor.current.draft, displayName: "Saved" }));
	await editor.act(async () => {
		expect(await editor.current.applyDraft()).toBe(true);
	});
	await flushHook();
	expect(editor.current.settings?.revision).toBe(3);
	await editor.act(async () => {
		lateRead.resolve(Response.json(settings(2, "Original")));
	});
	await flushHook();
	expect(editor.current.settings?.revision).toBe(3);
	expect(editor.current.settings?.profiles[0]?.displayName).toBe("Saved");
	expect(expectedRevision).toBe(2);
	expect(reads).toBe(1);
});

const { useConnectionSettingsQuery, publishConnectionSettings } = await import("../../connection-settings-query");
const connectionsReader = () => {
	const { data, refetch } = useConnectionSettingsQuery();
	return { data, refetch };
};

test("a conflict adopts authority for every reader while retaining the edited Profile", async () => {
	const cache = client();
	cache.setQueryData(key, settings(2, "Original"));
	let submitted: unknown;
	installFetch(async (url, init) => {
		if (url.endsWith("/presets")) return Response.json({ presets: [] });
		submitted = JSON.parse(String(init?.body));
		return Response.json(
			{ outcome: "conflict", reason: "stale-revision", expectedRevision: 2, actualRevision: 4, current: settings(4, "Authority") },
			{ status: 409 },
		);
	});
	const editor = await renderHook(useConnectionSettingsController, cache);
	const reader = await renderHook(connectionsReader, cache);
	await editor.act(async () => editor.current.chooseProfile(profile("Original")));
	await editor.act(async () => {
		editor.current.setDraft({ ...editor.current.draft, displayName: "Local" });
		editor.current.setCredentialDraft("secret");
	});
	await editor.act(async () => {
		expect(await editor.current.applyDraft()).toBe(false);
	});
	await flushHook();
	expect(submitted).toMatchObject({ expectedRevision: 2, profile: { displayName: "Local" }, credential: "secret" });
	expect(editor.current.settings).toEqual(settings(4, "Authority"));
	expect(reader.current.data).toEqual(settings(4, "Authority"));
	expect(editor.current.draft.displayName).toBe("Local");
	expect(editor.current.credentialDraft).toBe("secret");
	expect(editor.current.conflict).toBe(true);
});

test("a Profile changed elsewhere after it was opened conflicts on save instead of being overwritten", async () => {
	const cache = client();
	cache.setQueryData(key, settings(2, "Original"));
	const sent: number[] = [];
	installFetch(async (url, init) => {
		if (url.endsWith("/presets")) return Response.json({ presets: [] });
		const { expectedRevision } = JSON.parse(String(init?.body));
		sent.push(expectedRevision);
		return expectedRevision === 3
			? Response.json({ outcome: "applied", settings: settings(4, "Local") })
			: Response.json(
					{ outcome: "conflict", reason: "stale-revision", expectedRevision, actualRevision: 3, current: settings(3, "Theirs") },
					{ status: 409 },
				);
	});
	const editor = await renderHook(useConnectionSettingsController, cache);
	await editor.act(async () => editor.current.chooseProfile(profile("Original")));
	await editor.act(async () => editor.current.setDraft({ ...editor.current.draft, displayName: "Local" }));
	await editor.act(async () => {
		publishConnectionSettings(cache, settings(3, "Theirs"));
	});
	await flushHook();
	expect(editor.current.draft.displayName).toBe("Local");

	await editor.act(async () => {
		await editor.current.applyDraft();
	});
	await editor.act(async () => {
		await editor.current.applyDraft();
	});
	expect(sent).toEqual([2]);
	expect(editor.current.conflict).toBe(true);
	expect(editor.current.draft.displayName).toBe("Local");

	await editor.act(async () => editor.current.keepMine());
	await editor.act(async () => {
		await editor.current.applyDraft();
	});
	expect(sent).toEqual([2, 3]);
	expect(editor.current.dirty).toBe(false);
});

test("an unrelated revision change waits for an explicit retry at the new revision", async () => {
	const cache = client();
	cache.setQueryData(key, settings(2, "Original"));
	const revisions: number[] = [];
	installFetch(async (url, init) => {
		if (url.endsWith("/presets")) return Response.json({ presets: [] });
		const { expectedRevision } = JSON.parse(String(init?.body));
		revisions.push(expectedRevision);
		if (expectedRevision === 3) return Response.json({ outcome: "applied", settings: settings(4, "Mine") });
		return Response.json(
			{ outcome: "conflict", reason: "stale-revision", expectedRevision, actualRevision: 3, current: settings(3, "Original") },
			{ status: 409 },
		);
	});
	const editor = await renderHook(useConnectionSettingsController, cache);
	await editor.act(async () => editor.current.chooseProfile(profile("Original")));
	await editor.act(async () => editor.current.setDraft({ ...editor.current.draft, displayName: "Mine" }));
	await editor.act(async () => {
		expect(await editor.current.applyDraft()).toBe(false);
	});
	expect(revisions).toEqual([2]);
	expect(editor.current.dirty).toBe(true);
	await editor.act(async () => {
		expect(await editor.current.applyDraft()).toBe(true);
	});
	expect(revisions).toEqual([2, 3]);
});

test("the tested model follows the draft through Discard and Load saved version", async () => {
	const withModel = (model: string) => ({ ...profile("Original"), pinnedModels: [model] });
	const cache = client();
	cache.setQueryData<ConnectionSettings>(key, { revision: 2, profiles: [withModel("model-a")] });
	const tested: string[] = [];
	installFetch(async (url, init) => {
		if (url.endsWith("/presets")) return Response.json({ presets: [] });
		if (url.endsWith("/test-connection")) {
			tested.push(JSON.parse(String(init?.body)).modelId);
			return Response.json({ outcome: "success", message: "Connected." });
		}
		const current = { revision: 3, profiles: [withModel("model-c")] };
		return Response.json(
			{ outcome: "conflict", reason: "stale-revision", expectedRevision: 2, actualRevision: 3, current },
			{ status: 409 },
		);
	});
	const editor = await renderHook(useConnectionSettingsController, cache);
	const chooseModelB = () => editor.act(async () => editor.current.setDraft({ ...editor.current.draft, pinnedModels: ["model-b"] }));
	const testConnection = async () => {
		await editor.act(async () => editor.current.testDraft());
		await flushHook();
	};
	await editor.act(async () => editor.current.chooseProfile(withModel("model-a")));

	await chooseModelB();
	await testConnection();
	await editor.act(async () => editor.current.discardDraft());
	expect(editor.current.testModelId).toBe("model-a");
	await testConnection();

	await chooseModelB();
	await editor.act(async () => {
		await editor.current.applyDraft();
	});
	expect(editor.current.conflict).toBe(true);
	await editor.act(async () => editor.current.discardDraft());
	expect(editor.current.testModelId).toBe("model-c");
	await testConnection();
	expect(tested).toEqual(["model-b", "model-a", "model-c"]);
});

test("deletion adopts authority for every reader and clears pending deletion", async () => {
	const cache = client();
	cache.setQueryData(key, settings(2, "Original"));
	const deleted = { revision: 3, profiles: [] };
	let submitted: unknown;
	installFetch(async (url, init) => {
		if (url.endsWith("/presets")) return Response.json({ presets: [] });
		submitted = JSON.parse(String(init?.body));
		return Response.json({ outcome: "applied", settings: deleted });
	});
	const editor = await renderHook(useConnectionSettingsController, cache);
	const reader = await renderHook(connectionsReader, cache);
	await editor.act(async () => editor.current.requestProfileDeletion(profile("Original")));
	await editor.act(async () => {
		await editor.current.deletePendingProfile();
	});
	await flushHook();
	expect(submitted).toEqual({ type: "delete-provider", expectedRevision: 2, providerId: 1 });
	expect(editor.current.settings).toEqual(deleted);
	expect(reader.current.data).toEqual(deleted);
	expect(editor.current.pendingDeletionProfileId).toBeNull();
	expect(editor.current.notice).toBe("Original deleted.");
});

test("saving A then editing B and restoring A preserves the credential draft and feedback", async () => {
	const cache = client();
	cache.setQueryData(key, settings(2, "Original"));
	const response = Promise.withResolvers<Response>();
	installFetch(async (url) => (url.endsWith("/presets") ? Response.json({ presets: [] }) : response.promise));
	const editor = await renderHook(useConnectionSettingsController, cache);
	await editor.act(async () => editor.current.chooseProfile(profile("Original")));
	await editor.act(async () => editor.current.setCredentialDraft("secret"));
	const draft = editor.current.draft;
	let saving: Promise<boolean> | undefined;
	await editor.act(async () => {
		saving = editor.current.applyDraft();
	});
	await editor.act(async () => editor.current.setDraft({ ...draft, displayName: "B" }));
	await editor.act(async () => editor.current.setDraft(draft));
	await editor.act(async () => {
		response.resolve(Response.json({ outcome: "applied", settings: settings(3, "Normalized") }));
		expect(await saving).toBe(false);
	});
	await flushHook();
	expect(editor.current.settings).toEqual(settings(3, "Normalized"));
	expect(editor.current.draft.displayName).toBe("Original");
	expect(editor.current.credentialDraft).toBe("secret");
	expect(editor.current.notice).toBeNull();
});

test("StrictMode mount and repeated readers share one settings request and all see writes", async () => {
	const cache = client();
	let reads = 0;
	const response = Promise.withResolvers<Response>();
	installFetch(async () => {
		reads++;
		return response.promise;
	});
	const first = await renderHook(connectionsReader, cache, true);
	const others = [];
	for (let i = 0; i < 20; i++) others.push(await renderHook(connectionsReader, cache));
	await first.rerender();
	await first.rerender();
	await first.act(async () => response.resolve(Response.json(settings(2, "Original"))));
	await flushHook();
	expect(reads).toBe(1);
	await first.act(async () => {
		publishConnectionSettings(cache, settings(3, "Pinned"));
	});
	await flushHook();
	expect(first.current.data).toEqual(settings(3, "Pinned"));
	for (const reader of others) expect(reader.current.data).toEqual(settings(3, "Pinned"));
	const lateReader = await renderHook(connectionsReader, cache);
	expect(lateReader.current.data).toEqual(settings(3, "Pinned"));
	expect(reads).toBe(1);
});

test("a settings request aborts when its last reader unmounts", async () => {
	const cache = client();
	const response = Promise.withResolvers<Response>();
	let signal: AbortSignal | null | undefined;
	installFetch(async (_url, init) => {
		signal = init?.signal;
		return response.promise;
	});
	const reader = await renderHook(connectionsReader, cache);
	await reader.unmount();
	expect(signal?.aborted).toBe(true);
	await reader.act(async () => response.resolve(Response.json(settings(2, "Late"))));
	await flushHook();
	expect(cache.getQueryData(key)).toBeUndefined();
});

test("a late read cannot undo a text-only write at the same revision", async () => {
	const cache = client();
	cache.setQueryData(key, settings(2, "Original"));
	const response = Promise.withResolvers<Response>();
	let signal: AbortSignal | null | undefined;
	installFetch(async (_url, init) => {
		signal = init?.signal;
		return response.promise;
	});
	const reader = await renderHook(connectionsReader, cache);
	await reader.act(async () => {
		void reader.current.refetch();
	});
	const marked: ConnectionSettings = { revision: 2, profiles: [{ ...profile("Original"), textOnlyModels: ["model"] }] };
	await reader.act(async () => {
		publishConnectionSettings(cache, marked);
	});
	await reader.act(async () => response.resolve(Response.json(settings(2, "Original"))));
	await flushHook();
	expect(signal?.aborted).toBe(true);
	expect(reader.current.data?.profiles[0]?.textOnlyModels).toEqual(["model"]);
});

test("StrictMode and rerenders issue one settings read and one presets read", async () => {
	const cache = client();
	const reads: string[] = [];
	installFetch(async (url) => {
		reads.push(url.endsWith("/presets") ? "presets" : "settings");
		return Response.json(url.endsWith("/presets") ? { presets: [] } : settings(2, "Original"));
	});
	const editor = await renderHook(useConnectionSettingsController, cache, true);
	await editor.rerender();
	await editor.rerender();
	await flushHook();
	expect(reads.sort()).toEqual(["presets", "settings"]);
});

test("a save overtaken by a newer change to its Profile keeps the draft and does not report success", async () => {
	const cache = client();
	cache.setQueryData(key, settings(2, "Original"));
	const response = Promise.withResolvers<Response>();
	installFetch(async (url) => (url.endsWith("/presets") ? Response.json({ presets: [] }) : response.promise));
	const editor = await renderHook(useConnectionSettingsController, cache);
	await editor.act(async () => editor.current.chooseProfile(profile("Original")));
	await editor.act(async () => {
		editor.current.setDraft({ ...editor.current.draft, displayName: "Mine" });
	});
	let saved: Promise<boolean> = Promise.resolve(true);
	await editor.act(async () => {
		saved = editor.current.applyDraft();
	});
	await editor.act(async () => {
		publishConnectionSettings(cache, settings(3, "Theirs"));
	});
	await editor.act(async () => {
		response.resolve(Response.json({ outcome: "applied", settings: settings(2, "Mine") }));
	});
	await flushHook();
	expect(await saved).toBe(false);
	expect(editor.current.draft.displayName).toBe("Mine");
	expect(editor.current.conflict).toBe(true);
});

test.each([
	{ name: "Created", canLeave: true },
	{ name: "Renamed elsewhere", canLeave: false },
])("a created Profile compares its save with the newer copy named $name", async ({ name, canLeave }) => {
	const cache = client();
	cache.setQueryData(key, { revision: 1, profiles: [] });
	const response = Promise.withResolvers<Response>();
	installFetch(async (url) => (url.endsWith("/presets") ? Response.json({ presets: [] }) : response.promise));
	const editor = await renderHook(useConnectionSettingsController, cache);
	const created = settings(2, "Created");
	await editor.act(async () =>
		editor.current.choosePreset({ id: "custom", label: "Custom", description: "", profile: { ...created.profiles[0]! } }),
	);
	let saved: Promise<boolean> = Promise.resolve(false);
	await editor.act(async () => {
		saved = editor.current.applyDraft();
	});
	await editor.act(async () => {
		publishConnectionSettings(cache, settings(3, name));
	});
	await flushHook();
	expect(editor.current.settings?.revision).toBe(3);
	await editor.act(async () => {
		response.resolve(Response.json({ outcome: "applied", settings: created }));
	});
	await flushHook();
	expect(await saved).toBe(canLeave);
	expect(editor.current.conflict).toBe(!canLeave);
	expect(editor.current.draft.displayName).toBe("Created");
});

const delayedConnectionRequest = async () => {
	const cache = client();
	const first = { ...profile("First"), modelsUrl: "https://provider.example/models" };
	const second = { ...profile("Second"), id: 2 };
	cache.setQueryData(key, { revision: 1, profiles: [first, second] });
	const response = Promise.withResolvers<Response>();
	installFetch(async (url) => (url.endsWith("/presets") ? Response.json({ presets: [] }) : response.promise));
	const editor = await renderHook(useConnectionSettingsController, cache);
	return { first, second, editor, response };
};

test("a Profile edit and save in one batch submit the latest draft exactly once", async () => {
	const cache = client();
	cache.setQueryData(key, settings(1, "Original"));
	const names: string[] = [];
	installFetch(async (url, init) => {
		if (url.endsWith("/presets")) return Response.json({ presets: [] });
		const { displayName } = JSON.parse(String(init?.body)).profile;
		names.push(displayName);
		return Response.json({ outcome: "applied", settings: settings(2, displayName) });
	});
	const editor = await renderHook(useConnectionSettingsController, cache);
	await editor.act(async () => editor.current.chooseProfile(profile("Original")));
	await editor.act(async () => {
		editor.current.setDraft({ ...editor.current.draft, displayName: "Mine" });
		const saving = editor.current.applyDraft();
		const repeated = editor.current.applyDraft();
		expect(await saving).toBe(true);
		expect(await repeated).toBe(false);
	});
	expect(names).toEqual(["Mine"]);
});

test("Save and leave keeps an edit queued in the same batch as the Profile save response", async () => {
	const { first, second, editor, response } = await delayedConnectionRequest();
	await editor.act(async () => editor.current.chooseProfile(first));
	await editor.act(async () => editor.current.setDraft({ ...editor.current.draft, displayName: "Mine" }));
	let saving: Promise<boolean>;
	await editor.act(async () => {
		saving = editor.current.applyDraft();
	});
	await editor.act(async () => {
		editor.current.setDraft({ ...editor.current.draft, displayName: "Later" });
		const saved = { revision: 2, profiles: [{ ...first, displayName: "Mine" }, second] };
		response.resolve(Response.json({ outcome: "applied", settings: saved }));
		expect(await saving).toBe(false);
	});
	expect(editor.current.draft.displayName).toBe("Later");
	expect(editor.current.dirty).toBe(true);
});

test("a refused deletion cannot put its error in the next Connection's dialog", async () => {
	const { first, second, editor, response } = await delayedConnectionRequest();
	await editor.act(async () => editor.current.requestProfileDeletion(first));
	let deleting: Promise<void>;
	await editor.act(async () => {
		deleting = editor.current.deletePendingProfile();
	});
	await editor.act(async () => editor.current.requestProfileDeletion(null));
	await editor.act(async () => editor.current.requestProfileDeletion(second));
	await editor.act(async () => {
		response.resolve(Response.json({ outcome: "invalid", reason: "First is in use." }, { status: 422 }));
		await deleting;
	});
	expect(editor.current.pendingDeletionProfile?.id).toBe(second.id);
	expect(editor.current.error).toBeNull();
});

test.each(["success", "failure"])("a late credential reset %s stays out of the next Connection", async (outcome) => {
	const { first, second, editor, response } = await delayedConnectionRequest();
	await editor.act(async () => editor.current.chooseProfile(first));
	let resetting: Promise<void>;
	await editor.act(async () => {
		resetting = editor.current.resetCredential();
	});
	await editor.act(async () => editor.current.closeEditor());
	await editor.act(async () => editor.current.chooseProfile(second));
	const settings: ConnectionSettings = { revision: 2, profiles: [{ ...first, credentialState: "none" }, second] };
	await editor.act(async () => {
		response.resolve(
			outcome === "success"
				? Response.json({ outcome: "applied", settings })
				: Response.json({ outcome: "invalid", reason: "Reset refused." }, { status: 422 }),
		);
		await resetting;
	});
	await flushHook();
	expect(editor.current.error).toBeNull();
	expect(editor.current.notice).toBeNull();
	if (outcome === "success") expect(editor.current.settings?.profiles.find(({ id }) => id === first.id)?.credentialState).toBe("none");
});

test.each(["success", "failure"])("a late catalog %s belongs to the Connection that requested it", async (outcome) => {
	const { first, second, editor, response } = await delayedConnectionRequest();
	await editor.act(async () => editor.current.chooseProfile(first));
	await editor.act(async () => editor.current.refreshModels());
	await flushHook();
	expect(editor.current.discoveryPending).toBe(true);
	await editor.act(async () => editor.current.closeEditor());
	await editor.act(async () => editor.current.chooseProfile(second));
	expect(editor.current.discoveryPending).toBe(false);
	const result =
		outcome === "success"
			? { outcome, settingsRevision: 2, profile: { ...first, discoveryCatalog: ["found-model"] } }
			: { outcome, kind: "timeout", message: "First timed out." };
	await editor.act(async () => response.resolve(Response.json(result)));
	await flushHook();
	expect(editor.current.error).toBeNull();
	expect(editor.current.notice).toBeNull();
	if (outcome === "success") {
		await editor.act(async () => editor.current.chooseProfile(first));
		expect(editor.current.discoveryCatalog).toEqual(["found-model"]);
	}
});

test("an unsaved Request URL change hides cached discovery options and blocks refresh", async () => {
	const cache = client();
	const googleProfile: ConnectionProfile = {
		...profile("Google AI Studio"),
		requestUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
		modelsUrl: "https://generativelanguage.googleapis.com/v1beta/openai/models",
		discoveryCatalog: ["gemini-4-carbon"],
	};
	cache.setQueryData(key, { revision: 1, profiles: [googleProfile] });
	let refreshCalls = 0;
	installFetch(async (url) => {
		if (url.endsWith("/presets")) return Response.json({ presets: [] });
		refreshCalls += 1;
		return Response.json({ outcome: "success", settingsRevision: 1, profile: googleProfile });
	});
	const editor = await renderHook(useConnectionSettingsController, cache);
	await editor.act(async () => editor.current.chooseProfile(googleProfile));
	expect(editor.current.refreshModelsDisabledReason).toBeUndefined();
	expect(editor.current.discoveryCatalog).toEqual(["gemini-4-carbon"]);

	await editor.act(async () => editor.current.setDraft({ ...editor.current.draft, requestUrl: "https://gateway.invalid/v1/" }));
	expect(editor.current.refreshModelsDisabledReason).toBe("Save URL changes before refreshing.");
	expect(editor.current.discoveryCatalog).toEqual([]);

	await editor.act(async () => {
		await editor.current.refreshModels();
	});
	expect(refreshCalls).toBe(0);
	expect(editor.current.error).toBe("Save URL changes before refreshing the catalog.");
});
