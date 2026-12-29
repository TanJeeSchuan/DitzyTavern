import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { connectionProfileTable, connectionSecretTable } from "../database/schema";
import { openInitializedDatabase } from "../database/database";
import { connectionSnapshotOf, createConnectionSettingsModule, InvalidConnectionProfileError } from ".";
import { StaleRevisionError } from "../revision";
import { ConnectionProfileNotFoundError, UnreadableConnectionSecretError } from "./errors";
import type { ConnectionProfileDraft } from "./types";
import { readConversationGenerationSettings } from "../conversation";
import { pairChat } from "../test-fixtures/conversation";

const key = new Uint8Array(32).fill(7);

const deepSeekDraft = (): ConnectionProfileDraft => ({
	...blankConnectionProfileDraft,
	displayName: "  Deep   Seek  ",
	requestUrl: "https://api.deepseek.com/",
	modelsUrl: "https://api.deepseek.com/models",
	adapter: "deepseek",
	pinnedModels: ["deepseek-flash", "deepseek-v4-pro"],
});

describe("Connection Settings", () => {
	let database: Database;
	let settings: ReturnType<typeof createConnectionSettingsModule>;

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
		settings = createConnectionSettingsModule(database, { masterKey: key });
	});

	afterEach(() => {
		database.close();
	});

	test("rejects corrupt persisted Profile vocabularies when reading settings", () => {
		settings.createProfile({ expectedRevision: 0, profile: deepSeekDraft() });
		const columns: [string, string][] = [
			["model_backend", "automatic"],
			["adapter", "deepseek"],
			["output_token_representation", "automatic"],
			["api_format", "chat-completions"],
		];
		for (const [column, valid] of columns) {
			database.query(`UPDATE connection_profile SET ${column} = 'invalid'`).run();
			expect(() => settings.get()).toThrow("Connection Profile 1 is corrupt.");
			database.query(`UPDATE connection_profile SET ${column} = ?`).run(valid);
		}
	});

	test("only a chat Profile fills a Chat that has no writing connection", () => {
		const chat = pairChat(database, "Unconnected");
		const selected = () => readConversationGenerationSettings(database, chat.id)?.connectionProfileId;
		let revision = 0;
		for (const apiFormat of ["embeddings", "images", "system-one"] as const) {
			revision = settings.createProfile({
				expectedRevision: revision,
				profile: { ...deepSeekDraft(), displayName: apiFormat, apiFormat, adapter: "openai-compatible" },
			}).revision;
			expect(selected()).toBeNull();
		}
		const created = settings.createProfile({ expectedRevision: revision, profile: deepSeekDraft() });
		expect(selected()).toBe(created.profiles.find(({ apiFormat }) => apiFormat === "chat-completions")?.id);
	});

	test("rejects a fractional persisted timeout instead of rounding it", () => {
		settings.createProfile({ expectedRevision: 0, profile: deepSeekDraft() });
		database.query("UPDATE connection_profile SET timeout_ms = 1.5").run();
		expect(() => settings.get()).toThrow("Connection Profile 1 is corrupt.");
	});

	test("saves Profile edits and a replacement credential in one revision", () => {
		const created = settings.createProfile({ expectedRevision: 0, profile: deepSeekDraft(), credential: "first-secret" });
		const profileId = created.profiles[0]?.id ?? 0;
		const saved = settings.applyProfile({
			expectedRevision: created.revision,
			profileId,
			profile: { ...deepSeekDraft(), displayName: "Revised" },
			credential: "replacement-secret",
		});
		expect(saved.revision).toBe(created.revision + 1);
		expect(saved.profiles[0]?.displayName).toBe("Revised");
		expect(settings.getProfileSecrets(profileId)?.credential).toBe("replacement-secret");
	});

	test("constructs one safe snapshot for runtime and persisted generation identity", () => {
		const created = settings.createProfile({ expectedRevision: 0, profile: deepSeekDraft() });
		const profile = created.profiles[0];
		if (profile === undefined) throw new Error("Connection Profile was not created.");
		const marked = settings.setTextOnlyModel({ profileId: profile.id, modelId: "text-model", textOnly: true });
		const markedProfile = marked.profiles[0];
		if (markedProfile === undefined) throw new Error("Connection Profile was not returned.");

		expect(connectionSnapshotOf(marked, markedProfile)).toEqual({
			profileId: markedProfile.id,
			settingsRevision: marked.revision,
			backend: "ai-sdk",
			adapter: markedProfile.adapter,
			apiFormat: "chat-completions",
			systemPlacement: "strict",
			textOnlyModels: ["text-model"],
		});
	});

	test("allows the stream inactivity timeout to be disabled", () => {
		const created = settings.createProfile({
			expectedRevision: 0,
			profile: { ...deepSeekDraft(), timeoutMs: null },
		});

		expect(created.profiles[0]?.timeoutMs).toBeNull();
	});

	test("creates the first Profile and credential atomically, redacting the credential", () => {
		const created = settings.createProfile({
			expectedRevision: 0,
			profile: deepSeekDraft(),
			credential: "sk-deepseek-secret",
		});
		const profile = created.profiles[0];

		expect(created.revision).toBe(1);
		expect(profile?.displayName).toBe("Deep Seek");
		expect(profile?.credentialState).toBe("saved");
		expect(JSON.stringify(created)).not.toContain("sk-deepseek-secret");

		const db = drizzle(database);
		const secretRow = db.select().from(connectionSecretTable).get();
		expect(secretRow).toBeDefined();
		expect(JSON.stringify(secretRow)).not.toContain("sk-deepseek-secret");
		expect(db.select().from(connectionProfileTable).all()).toHaveLength(1);
	});

	test("applies ordinary edits without touching the dedicated credential", () => {
		const created = settings.createProfile({
			expectedRevision: 0,
			profile: deepSeekDraft(),
			credential: "first-secret",
		});
		const profileId = created.profiles[0]?.id ?? 0;
		const changed = settings.applyProfile({
			expectedRevision: created.revision,
			profileId,
			profile: {
				...deepSeekDraft(),
				displayName: "Edited DeepSeek",
				requestUrl: "http://127.0.0.1:8080/v1/",
				modelsUrl: "",
			},
		});
		expect(changed.profiles[0]?.displayName).toBe("Edited DeepSeek");
		expect(changed.profiles[0]?.requestUrl).toBe("http://127.0.0.1:8080/v1/");
		expect(changed.profiles[0]?.credentialState).toBe("saved");
		expect(changed.revision).toBe(2);
	});

	test("applies redacted custom-header keep, replace, and remove operations atomically", () => {
		const created = settings.createProfile({
			expectedRevision: 0,
			profile: { ...deepSeekDraft(), adapter: "openai-compatible" },
			headers: [{ name: "X-Route", operation: "replace", value: "route-secret" }],
		});
		const profileId = created.profiles[0]?.id ?? 0;
		expect(created.profiles[0]?.headers).toEqual([{ name: "X-Route", configured: true }]);
		expect(JSON.stringify(created)).not.toContain("route-secret");
		expect(settings.getProfileSecrets(profileId)).toEqual({
			credential: null,
			headers: { "X-Route": "route-secret" },
		});

		const replaced = settings.applyProfile({
			expectedRevision: created.revision,
			profileId,
			profile: { ...deepSeekDraft(), adapter: "openai-compatible" },
			headers: [
				{ name: "x-route", operation: "keep" },
				{ name: "X-Auth", operation: "replace", value: "header-secret" },
			],
		});
		expect(replaced.profiles[0]?.headers).toEqual([
			{ name: "X-Auth", configured: true },
			{ name: "X-Route", configured: true },
		]);
		expect(JSON.stringify(replaced)).not.toContain("header-secret");

		const removed = settings.applyProfile({
			expectedRevision: replaced.revision,
			profileId,
			profile: { ...deepSeekDraft(), adapter: "openai-compatible" },
			headers: [{ name: "X-Route", operation: "remove" }],
		});
		expect(removed.profiles[0]?.headers).toEqual([{ name: "X-Auth", configured: true }]);
	});

	test("rejects duplicate, malformed, and transport-owned custom header names", () => {
		for (const name of ["X One", "Host", "content-length", "Transfer-Encoding"]) {
			expect(() =>
				settings.createProfile({
					expectedRevision: 0,
					profile: { ...deepSeekDraft(), adapter: "openai-compatible" },
					headers: [{ name, operation: "replace", value: "secret" }],
				}),
			).toThrow(InvalidConnectionProfileError);
		}
		expect(() =>
			settings.createProfile({
				expectedRevision: 0,
				profile: { ...deepSeekDraft(), adapter: "openai-compatible" },
				headers: [
					{ name: "X-Route", operation: "replace", value: "one" },
					{ name: "x-route", operation: "replace", value: "two" },
				],
			}),
		).toThrow("unique case-insensitively");
	});

	test("uses distinct credential update and confirmed reset actions", () => {
		const created = settings.createProfile({
			expectedRevision: 0,
			profile: deepSeekDraft(),
			credential: "first-secret",
		});
		const profileId = created.profiles[0]?.id ?? 0;

		const updated = settings.setCredential({
			expectedRevision: created.revision,
			profileId,
			credential: "replacement-secret",
		});
		expect(updated.profiles[0]?.credentialState).toBe("saved");
		expect(JSON.stringify(updated)).not.toContain("replacement-secret");

		expect(() =>
			settings.resetCredential({
				expectedRevision: updated.revision,
				profileId,
				confirmed: false,
			}),
		).toThrow("explicit confirmation");

		const reset = settings.resetCredential({
			expectedRevision: updated.revision,
			profileId,
			confirmed: true,
		});
		expect(reset.profiles[0]?.credentialState).toBe("none");
	});

	test("reports a secret the master key cannot open instead of failing every read and write", () => {
		const oldKey = new Uint8Array(32).fill(9);
		createConnectionSettingsModule(database, { masterKey: oldKey }).createProfile({
			expectedRevision: 0,
			profile: deepSeekDraft(),
			credential: "old-secret",
			headers: [{ operation: "replace", name: "X-Team", value: "old-team" }],
		});
		const created = settings.createProfile({
			expectedRevision: 1,
			profile: { ...deepSeekDraft(), displayName: "Healthy" },
			credential: "new-secret",
		});
		const [unreadable, healthy] = created.profiles;
		expect(created.revision).toBe(2);
		expect([unreadable?.credentialState, unreadable?.headers, healthy?.credentialState]).toEqual(["unreadable", [], "saved"]);
		expect(() => settings.getProfileSecrets(1)).toThrow(UnreadableConnectionSecretError);

		const renamed = settings.applyProfile({
			expectedRevision: created.revision,
			profileId: 1,
			profile: { ...deepSeekDraft(), displayName: "Renamed" },
		});
		expect(createConnectionSettingsModule(database, { masterKey: oldKey }).getProfileSecrets(1)?.credential).toBe("old-secret");

		const replaced = settings.setCredential({ expectedRevision: renamed.revision, profileId: 1, credential: "typed-again" });
		expect(settings.getProfileSecrets(1)).toEqual({ credential: "typed-again", headers: {} });

		database.query("UPDATE connection_secret SET tag = ? WHERE provider_id = 1").run(Buffer.alloc(16).toString("base64"));
		const reset = settings.resetCredential({ expectedRevision: replaced.revision, profileId: 1, confirmed: true });
		expect(reset.profiles[0]?.credentialState).toBe("none");
	});

	test("rejects malformed structural drafts before changing state", () => {
		expect(() =>
			settings.createProfile({
				expectedRevision: 0,
				profile: { ...deepSeekDraft(), displayName: "   " },
			}),
		).toThrow(InvalidConnectionProfileError);
		expect(() =>
			settings.createProfile({
				expectedRevision: 0,
				profile: { ...deepSeekDraft(), requestUrl: "ftp://provider.test/" },
			}),
		).toThrow(InvalidConnectionProfileError);
		expect(settings.get().revision).toBe(0);
	});

	test("revisioned writes bump one revision, return the post-write read, and attach conflict snapshots to stale throws", () => {
		const created = settings.createProfile({ expectedRevision: 0, profile: deepSeekDraft() });
		const profileId = created.profiles[0]!.id;

		const pinned = settings.setPinnedModels({
			expectedRevision: created.revision,
			profileId,
			pinnedModels: ["deepseek-v4-flash"],
		});
		expect(pinned.revision).toBe(created.revision + 1);
		expect(pinned).toEqual(settings.get());

		try {
			settings.setPinnedModels({
				expectedRevision: created.revision,
				profileId,
				pinnedModels: ["deepseek-v4-pro"],
			});
			throw new Error("Expected a stale revision error.");
		} catch (error) {
			expect(error).toBeInstanceOf(StaleRevisionError);
			// SAFETY: the preceding assertion narrows this caught error to the
			// typed stale-revision class exposed by the module.
			const conflict = error as StaleRevisionError;
			expect(conflict.actualRevision).toBe(pinned.revision);
			expect(conflict.details).toMatchObject({ current: settings.get() });
		}
	});

	test("deleting the final Profile returns to the unconfigured state", () => {
		const created = settings.createProfile({ expectedRevision: 0, profile: deepSeekDraft() });

		const deleted = settings.deleteProfile({
			expectedRevision: created.revision,
			profileId: created.profiles[0]!.id,
		});

		expect(deleted).toEqual({ revision: 2, profiles: [] });
	});

	test("rejects case-insensitive duplicate names without changing the aggregate", () => {
		const created = settings.createProfile({ expectedRevision: 0, profile: deepSeekDraft() });

		expect(() =>
			settings.createProfile({
				expectedRevision: created.revision,
				profile: { ...deepSeekDraft(), displayName: " deep seek " },
			}),
		).toThrow("already exists");
		expect(settings.get().revision).toBe(created.revision);
		expect(settings.get().profiles).toHaveLength(1);
	});

	test("clears the persisted discovery catalog when Request URL or Models URL changes", () => {
		const created = settings.createProfile({ expectedRevision: 0, profile: deepSeekDraft() });
		const profileId = created.profiles[0]!.id;
		settings.replaceDiscoveryCatalog(profileId, ["cached-model"], created.revision, deepSeekDraft().modelsUrl);

		const afterRequestUrl = settings.applyProfile({
			expectedRevision: created.revision,
			profileId,
			profile: { ...deepSeekDraft(), requestUrl: "https://gateway.example/v1/" },
		});
		expect(afterRequestUrl.profiles[0]?.discoveryCatalog).toEqual([]);
		expect(afterRequestUrl.profiles[0]?.pinnedModels).toEqual(deepSeekDraft().pinnedModels);

		settings.replaceDiscoveryCatalog(profileId, ["cached-model"], afterRequestUrl.revision, deepSeekDraft().modelsUrl);
		const afterModelsUrl = settings.applyProfile({
			expectedRevision: afterRequestUrl.revision,
			profileId,
			profile: { ...deepSeekDraft(), requestUrl: "https://gateway.example/v1/", modelsUrl: "https://gateway.example/v1/models" },
		});
		expect(afterModelsUrl.profiles[0]?.discoveryCatalog).toEqual([]);
		expect(afterModelsUrl.profiles[0]?.pinnedModels).toEqual(deepSeekDraft().pinnedModels);
	});

	describe("a provider with several Abilities", () => {
		const painter = () => ({ ...deepSeekDraft(), apiFormat: "images" as const, adapter: "openai-compatible" as const });
		const shared = () => {
			const { profiles } = settings.createProfile({
				expectedRevision: 0,
				profile: deepSeekDraft(),
				credential: "first-key",
				headers: [{ name: "X-Team", operation: "replace", value: "red" }],
			});
			const [chat] = profiles;
			const added = settings.createProfile({ expectedRevision: 1, providerId: chat!.providerId, profile: painter() });
			return { chat: chat!, images: added.profiles[1]! };
		};

		test("shares one name, address, key and set of headers", () => {
			const { chat, images } = shared();
			expect(images.providerId).toBe(chat.providerId);
			expect(settings.getProfileSecrets(images.id)).toEqual({ credential: "first-key", headers: { "X-Team": "red" } });
			settings.replaceDiscoveryCatalog(images.id, ["painter-1"], 2, images.modelsUrl);

			const { profiles } = settings.applyProfile({
				expectedRevision: 2,
				profileId: chat.id,
				profile: { ...deepSeekDraft(), displayName: "Moved", requestUrl: "https://moved.test/v1/" },
				credential: "second-key",
			});
			expect(profiles).toMatchObject([
				{ id: chat.id, displayName: "Moved", requestUrl: "https://moved.test/v1/" },
				{ id: images.id, displayName: "Moved", requestUrl: "https://moved.test/v1/", apiFormat: "images", discoveryCatalog: [] },
			]);
			expect(settings.getProfileSecrets(images.id)).toEqual({ credential: "second-key", headers: { "X-Team": "red" } });
		});

		test("refuses a second connection for one Ability, and an exact endpoint for several", () => {
			const { chat } = shared();
			expect(() => settings.createProfile({ expectedRevision: 2, providerId: chat.providerId, profile: painter() })).toThrow("already has");
			for (const requestUrl of ["https://api.deepseek.com/chat/completions", ""])
				expect(() =>
					settings.applyProfile({ expectedRevision: 2, profileId: chat.id, profile: { ...deepSeekDraft(), requestUrl } }),
				).toThrow("base URL ending in a slash");
			expect(settings.get()).toMatchObject({ revision: 2, profiles: [{ requestUrl: chat.requestUrl }, { requestUrl: chat.requestUrl }] });
			expect(() => settings.createProfile({ expectedRevision: 2, providerId: 99, profile: painter() })).toThrow(
				ConnectionProfileNotFoundError,
			);
		});

		test("keeps its key until its last Ability is removed, or goes at once with all of them", () => {
			const { chat, images } = shared();
			expect(settings.deleteProfile({ expectedRevision: 2, profileId: chat.id }).profiles.map(({ id }) => id)).toEqual([images.id]);
			expect(settings.getProfileSecrets(images.id)?.credential).toBe("first-key");
			settings.deleteProfile({ expectedRevision: 3, profileId: images.id });
			expect(settings.createProfile({ expectedRevision: 4, profile: deepSeekDraft() }).profiles).toMatchObject([
				{ credentialState: "none" },
			]);

			const { providerId } = settings.get().profiles[0]!;
			settings.createProfile({ expectedRevision: 5, providerId, profile: painter() });
			expect(settings.deleteProvider({ expectedRevision: 6, providerId }).profiles).toEqual([]);
		});
	});
});
