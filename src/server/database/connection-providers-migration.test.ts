import { expect, test } from "bun:test";
import { encryptConnectionSecretSync } from "../connection-secrets";
import { createConnectionSettingsModule } from "../connection-settings";
import { databaseAtMigration, migrateThrough } from "../test-fixtures/migrations";
import { openDatabase } from "./database";

test("0052 gives each connection its own provider and keeps its key, its models and the Chats that use it", async () => {
	const masterKey = new Uint8Array(32).fill(7);
	using database = await databaseAtMigration(51, () => openDatabase({ path: ":memory:" }));
	database.exec(`
		INSERT INTO connection_profile (id, display_name, api_format, request_url, model_backend, adapter, timeout_ms) VALUES
			(3, 'Story', 'chat-completions', 'https://story.test/v1/', 'automatic', 'openai-compatible', 9000),
			(8, 'Search', 'embeddings', 'https://search.test/v1/embeddings', 'automatic', 'openai-compatible', 5000);
		INSERT INTO connection_profile_pinned_model (profile_id, position, model_id) VALUES (3, 1, 'writer');
		INSERT INTO connection_profile_text_only_model (profile_id, model_id) VALUES (3, 'writer');
		INSERT INTO conversation (id, name, creation_time, last_message_time) VALUES (1, 'Chat', '2026-12-29', '2026-12-29');
		INSERT INTO conversation_generation_settings (conversation_id, connection_profile_id, settings_json) VALUES (1, 3, '{}');
	`);
	const secret = encryptConnectionSecretSync(masterKey, 8, { credential: "search-key", headers: { "X-Team": "red" } });
	database
		.query("INSERT INTO connection_secret (profile_id, format_version, key_id, nonce, ciphertext, tag) VALUES (8, ?, ?, ?, ?, ?)")
		.run(secret.formatVersion, secret.keyId, secret.nonce, secret.ciphertext, secret.tag);

	await migrateThrough(database, 52);

	const settings = createConnectionSettingsModule(database, { masterKey });
	expect(settings.get().profiles).toMatchObject([
		{
			id: 3,
			providerId: 3,
			displayName: "Story",
			requestUrl: "https://story.test/v1/",
			timeoutMs: 9000,
			pinnedModels: ["writer"],
			textOnlyModels: ["writer"],
			credentialState: "none",
		},
		{ id: 8, providerId: 8, displayName: "Search", requestUrl: "https://search.test/v1/embeddings", credentialState: "saved" },
	]);
	expect(settings.getProfileSecrets(8)).toEqual({ credential: "search-key", headers: { "X-Team": "red" } });
	expect(database.query("SELECT connection_profile_id FROM conversation_generation_settings").get()).toEqual({ connection_profile_id: 3 });

	settings.deleteProvider({ expectedRevision: 0, providerId: 8 });
	expect(settings.get().profiles.map(({ id }) => id)).toEqual([3]);
	expect(database.query("SELECT count(*) AS secrets FROM connection_secret").get()).toEqual({ secrets: 0 });
});
