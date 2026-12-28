import { databaseAtMigration, migrateThrough } from "../test-fixtures/migrations";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { initializeDatabase, openDatabase } from "./database";
import { builtInBoxes, loadBoxes } from "../box/registry";
import {
	observeConversationWrites,
	readActiveGenerationDetails,
	readConversationGenerationSettings,
	readConversationSummary,
	readVariantDetails,
	readVariantText,
	type ConversationGenerationSettings,
} from "../conversation";
import { recoverActiveGenerations } from "../workflows/generation-recovery";
import { readBoxDecisionSettings } from "../box/decision-settings";
import { readRecordSlots } from "../box/records";
import { readBoxLifecycles } from "../box/setup";
import { sha256 } from "../hash";
import type { GenerationJsonValue } from "../../shared/contract/json-value";
import { memoryActivationRecord, memoryRecord, type MemoryRecord } from "../../boxes/memory/contract";
import { readMemorySettings } from "../../boxes/memory/server-settings";
import { readMemoryChatSettings, readMemoryLabelState } from "../../boxes/memory/server-chat";

test("0041 adds Appearance after each Default Identity with its role when upgrading an existing database", async () => {
	using database = await databaseAtMigration(40);
	database.exec(`
			UPDATE prompt_preset SET revision = 7 WHERE is_default = 1;
			UPDATE prompt_preset_block SET role = 'assistant' WHERE reference = 'human-identity';
			UPDATE prompt_preset_block SET role = 'user' WHERE reference = 'model-identity';
		`);

	await migrateThrough(database, 41);
	expect(
		database
			.query(
				`
			SELECT b.reference, b.role FROM prompt_preset_block b
			JOIN prompt_preset p ON p.id = b.preset_id WHERE p.is_default = 1 ORDER BY b.position
		`,
			)
			.all(),
	).toEqual([
		{ reference: "model-system-instruction", role: "system" },
		{ reference: "human-identity", role: "assistant" },
		{ reference: "human-appearance", role: "assistant" },
		{ reference: "model-identity", role: "user" },
		{ reference: "model-appearance", role: "user" },
		{ reference: "model-scenario", role: "system" },
		{ reference: "model-example-dialogue", role: "user" },
		{ reference: "lore", role: "system" },
		{ reference: "box:memory", role: "system" },
		{ reference: "history", role: null },
		{ reference: "model-post-history-instruction", role: "system" },
	]);
	expect(database.query("SELECT revision FROM prompt_preset WHERE is_default = 1").get()).toEqual({ revision: 8 });
});

test.each([true, false])("preserves pre-Box chats and Memory when globally enabled=%s", async (enabled) => {
	try {
		using database = await databaseAtMigration(16);
		database.exec(`
			INSERT INTO conversation (id, name, creation_time, last_message_time, author_note)
			VALUES (1, 'Upgrade', '2026-10-01', '2026-10-01', 'Keep "quoted" guidance. 日本語'), (2, 'Empty note', '2026-10-01', '2026-10-01', '');
			INSERT INTO connection_profile (id, display_name, api_format, request_url, model_backend, adapter)
			VALUES (1, 'Chat', 'chat-completions', 'https://example.test/', 'automatic', 'openai-compatible');
			INSERT INTO memory_settings (id, enabled, extraction_profile_id, extraction_model, decision_profile_id, decision_model, decision_state_token_limit)
			VALUES (1, ${Number(enabled)}, 1, 'extractor', 1, 'judge', 8192);
			INSERT INTO conversation_memory_settings (conversation_id, allowance, memory_note, identities, label_merges)
			VALUES (1, 20480, 'Keep the secret.', '{"1":{"kind":"excluded"}}', '[{"from":"Old","to":"New"}]');
			INSERT INTO participant (id, conversation_id, name, position) VALUES (1, 1, 'Writer', 0);
		`);
		const claims: MemoryRecord["claims"] = [
			{
				claim: "A kept fact",
				attribution: "Narrator",
				people: [],
				evidence: [],
				judgment: { support: "supported", attribution: "correct", usefulness: "retain", probabilities: {}, confidence: {} },
			},
		];
		const cases = [
			{ ownership: "automatic", status: "complete", claims },
			{ ownership: "writer", status: "complete", claims: [] },
			{ ownership: "automatic", status: "failed", claims: [] },
			{ ownership: "automatic", status: "running", claims: [] },
		];
		for (const [index, entry] of cases.entries()) {
			const id = index + 1;
			database.query("INSERT INTO messages (id, conversation_id, position, timestamp) VALUES (?, 1, ?, '2026-10-01')").run(id, index);
			database
				.query(
					"INSERT INTO message_variant (id, message_id, position, content, timestamp, selected) VALUES (?, ?, 0, 'Source', '2026-10-01', 1)",
				)
				.run(id, id);
			database
				.query(
					`INSERT INTO memory_collection (variant_id, conversation_id, message_id, source_hash, ownership, status, claims_json, source_snapshot_json, error, updated_at)
				VALUES (?, 1, ?, ?, ?, ?, ?, '{}', ?, '2026-10-01')`,
				)
				.run(
					id,
					id,
					sha256("Source"),
					entry.ownership,
					entry.status,
					JSON.stringify(entry.claims),
					entry.status === "failed" ? "Provider failed" : null,
				);
		}
		database.exec(`
			INSERT INTO memory_catchup_run (conversation_id, created_at) VALUES (1, '2026-10-01');
			UPDATE memory_collection SET catchup_run_id = (SELECT id FROM memory_catchup_run LIMIT 1);
		`);

		initializeDatabase(database);
		await loadBoxes([builtInBoxes], database);
		expect(readConversationSummary(database, 1)).toMatchObject({
			boxes: { "author-note": "enabled", memory: enabled ? "enabled" : "disabled" },
			boxSetups: { "author-note": 'Keep "quoted" guidance. 日本語' },
		});
		expect(readConversationSummary(database, 2)?.boxes["author-note"]).toBe("enabled");
		expect(readMemorySettings(database)).toMatchObject({ extractionProfileId: 1, extractionModel: "extractor" });
		expect(readBoxDecisionSettings(database, "memory")).toMatchObject({
			decisionProfileId: 1,
			decisionModel: "judge",
			decisionStateTokenLimit: 8192,
		});
		expect(readMemoryChatSettings(database, 1)).toMatchObject({ allowance: 20480, note: "Keep the secret." });
		expect(readMemoryLabelState(database, 1)).toMatchObject({
			identities: { "1": { kind: "excluded" } },
			merges: [{ from: "Old", to: "New" }],
		});
		const instance = readBoxLifecycles(drizzle(database), 1).memory?.instance;
		const slots = readRecordSlots(drizzle(database), "memory", memoryRecord, instance, [1, 2, 3, 4]);
		expect(slots.get(1)).toEqual({ automatic: { claims }, source: sha256("Source") });
		expect(slots.get(2)).toEqual({ writer: { claims: [] }, source: sha256("Source") });
		expect(slots.get(3)).toEqual({ error: { source: sha256("Source"), message: "Provider failed" } });
		expect(slots.has(4)).toBe(false);
		initializeDatabase(database);
		expect(readBoxLifecycles(drizzle(database), 1).memory?.instance).toBe(instance);
		expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);

		expect(database.query("SELECT name FROM sqlite_schema WHERE name IN ('memory_collection', 'memory_catchup_run')").all()).toEqual([]);
	} finally {
		await loadBoxes([builtInBoxes]);
	}
});

test("upgrades Request Overrides namespaces without replacing authored overrides", async () => {
	const database = new Database(":memory:");
	try {
		database.exec(
			"CREATE TABLE conversation_generation_settings (conversation_id INTEGER PRIMARY KEY, request_overrides_json TEXT NOT NULL)",
		);
		const overrides = [
			{},
			{ "chat-completions": { stop: ["END"], nested: { enabled: true } } },
			{ "chat-completions": {}, responses: { max_output_tokens: 64 }, "anthropic-messages": { top_k: 3 } },
		];
		for (const [id, value] of overrides.entries()) {
			database.query("INSERT INTO conversation_generation_settings VALUES (?, ?)").run(id, JSON.stringify(value));
		}

		const migration = await Bun.file(new URL("./migrations/0029_request_override_namespaces.sql", import.meta.url)).text();
		for (let run = 0; run < 2; run++) {
			database.exec(migration);
			expect(
				database
					.query<{ request_overrides_json: string }, []>(
						"SELECT request_overrides_json FROM conversation_generation_settings ORDER BY conversation_id",
					)
					.all()
					.map((row) => JSON.parse(row.request_overrides_json)),
			).toEqual([
				{ "chat-completions": {}, responses: {}, "anthropic-messages": {} },
				{ "chat-completions": { stop: ["END"], nested: { enabled: true } }, responses: {}, "anthropic-messages": {} },
				overrides[2],
			]);
		}
	} finally {
		database.close();
	}
});

test("0045 preserves each Chat's Generation Settings when migrating the stored columns to JSON", async () => {
	using database = await databaseAtMigration(44, () => openDatabase({ path: ":memory:" }));
	database.exec(`
			INSERT INTO conversation (id, name, creation_time, last_message_time) VALUES
				(1, 'Custom sampling', '2026-11-19', '2026-11-19'),
				(2, 'Provider sampling', '2026-11-19', '2026-11-19');
			INSERT INTO connection_profile (id, display_name, api_format, request_url, model_backend, adapter)
			VALUES (7, 'Story', 'chat-completions', 'https://example.test/', 'automatic', 'openai-compatible');
		`);
	const custom: ConversationGenerationSettings = {
		connectionProfileId: 7,
		modelId: "story-model",
		temperature: 0.625,
		topP: 0.875,
		frequencyPenalty: -0.5,
		presencePenalty: 1.25,
		thinkingEffort: null,
		contextLimit: 16384,
		responseBudget: 640,
		safetyAllowance: 0,
		siblingGenerationLimit: 2,
		continuationStrategy: "assistant-prefill",
		continuationInstruction: 'Keep the "夜" imagery.',
		continuationPrefillSuffix: "\n\n",
		repeatedImagePlacement: "every",
		requestOverrides: {
			"chat-completions": { stop: ["END", "\nHuman:"], extra: { flag: false, unset: null } },
			responses: { reasoning: { effort: "low" } },
			"anthropic-messages": { top_k: 9 },
		},
	};
	const provider: ConversationGenerationSettings = {
		...custom,
		connectionProfileId: null,
		modelId: "another-model",
		temperature: null,
		topP: null,
		frequencyPenalty: null,
		presencePenalty: null,
		continuationStrategy: "instruction",
		continuationPrefillSuffix: " ",
		repeatedImagePlacement: "last",
		requestOverrides: { "chat-completions": {}, responses: { max_output_tokens: 320 }, "anthropic-messages": {} },
	};
	const insertLegacySettings = database.query(`
			INSERT INTO conversation_generation_settings (
				conversation_id, connection_profile_id, model_id, temperature, top_p, frequency_penalty, presence_penalty,
				context_limit, response_budget, safety_allowance, sibling_generation_limit, continuation_strategy,
				continuation_instruction, continuation_prefill_suffix, repeated_image_placement, request_overrides_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
	const chats = [
		[1, custom],
		[2, provider],
	] as const;
	for (const [id, settings] of chats) {
		insertLegacySettings.run(
			id,
			settings.connectionProfileId,
			settings.modelId,
			settings.temperature,
			settings.topP,
			settings.frequencyPenalty,
			settings.presencePenalty,
			settings.contextLimit,
			settings.responseBudget,
			settings.safetyAllowance,
			settings.siblingGenerationLimit,
			settings.continuationStrategy,
			settings.continuationInstruction,
			settings.continuationPrefillSuffix,
			settings.repeatedImagePlacement,
			JSON.stringify(settings.requestOverrides),
		);
	}

	initializeDatabase(database);
	for (const [id, settings] of chats) expect(readConversationGenerationSettings(database, id)).toEqual(settings);
	expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("0048 gives saved settings and provenance a thinking effort without changing what they hold", async () => {
	using database = await databaseAtMigration(47);
	const settings: Omit<ConversationGenerationSettings, "connectionProfileId" | "thinkingEffort"> = {
		modelId: "story-model",
		contextLimit: 200_000,
		responseBudget: 9_000,
		temperature: 0.7,
		topP: null,
		frequencyPenalty: null,
		presencePenalty: null,
		safetyAllowance: 500,
		siblingGenerationLimit: 4,
		continuationStrategy: "instruction",
		continuationInstruction: "Continue.",
		continuationPrefillSuffix: "",
		repeatedImagePlacement: "first",
		requestOverrides: { "chat-completions": { reasoning_effort: "high" }, responses: {}, "anthropic-messages": {} },
	};
	const provenance = (status: string | null) =>
		JSON.stringify({
			connectionProfileId: null,
			connectionSettingsRevision: null,
			modelBackend: null,
			adapter: null,
			modelId: "story-model",
			generationSettings: {
				temperature: 0.7,
				topP: null,
				frequencyPenalty: null,
				presencePenalty: null,
				contextLimit: 200_000,
				responseBudget: 9_000,
				safetyAllowance: 500,
				siblingGenerationLimit: null,
				continuationStrategy: null,
				continuationInstruction: null,
				continuationPrefillSuffix: null,
				repeatedImagePlacement: "first",
			},
			usage: null,
			finishReason: null,
			status,
			interruptionCause: null,
		});
	const memory = {
		extractionProfileId: null,
		extractionModel: "",
		contextLimit: 64_000,
		outputReserve: 14_080,
		safetyAllowance: 500,
		retainProbabilityMinimum: 0.6,
		recallRelevanceMinimum: 1.5,
	};
	database.exec(`
			INSERT INTO conversation (id, name, creation_time, last_message_time) VALUES (1, 'Upgrade', '2026-12-20', '2026-12-20');
			INSERT INTO participant (id, conversation_id, name, position) VALUES (1, 1, 'Writer', 1), (2, 1, 'Maren', 2);
			INSERT INTO messages (id, conversation_id, position, timestamp) VALUES (1, 1, 0, '2026-12-20'), (2, 1, 1, '2026-12-20');
			INSERT INTO message_variant (id, message_id, position, content, timestamp, selected) VALUES
				(1, 1, 0, 'Told before.', '2026-12-20', 1), (2, 2, 0, '', '2026-12-20', 1);
		`);
	database
		.query("INSERT INTO conversation_generation_settings (conversation_id, settings_json) VALUES (1, ?)")
		.run(JSON.stringify(settings));
	database
		.query("INSERT INTO message_variant_data (message_variant_id, namespace, key, value) VALUES (1, 'generation', 'provenance', ?)")
		.run(provenance("complete"));
	database
		.query(
			`INSERT INTO active_generation (id, conversation_id, message_id, variant_id, human_participant_id, model_participant_id, captured_model_name, started_at,
				provenance_namespace, provenance_key, provenance_value) VALUES (1, 1, 2, 2, 1, 2, 'Maren', '2026-12-20', 'generation', 'provenance', ?)`,
		)
		.run(provenance(null));
	database.query("INSERT INTO generation_checkpoint VALUES (1, 1, ?, 0, ?, '', '2026-12-20')").run("Cut short.".length, "Cut short.");
	database
		.query("INSERT INTO library_data (namespace, key, value, revision) VALUES ('box:memory', 'settings', ?, 3)")
		.run(JSON.stringify(memory));

	initializeDatabase(database);
	expect(readConversationGenerationSettings(database, 1)).toEqual({ ...settings, connectionProfileId: null, thinkingEffort: null });
	expect(readMemorySettings(database)).toEqual({ ...memory, thinkingEffort: "low", concurrency: 4, revision: 3 });
	// Each fixture Message holds the one Variant that shares its id.
	const provenanceOf = (id: number) => readVariantDetails(database, 1, id, id)?.provenance;
	expect(provenanceOf(1)).toMatchObject({ generationSettings: { temperature: 0.7, contextLimit: 200_000, thinkingEffort: null } });
	observeConversationWrites(database, () => () => {});
	expect(recoverActiveGenerations(database)).toMatchObject({ interrupted: 1, failed: 0 });
	expect(provenanceOf(2)).toMatchObject({ status: "interrupted", generationSettings: { responseBudget: 9_000, thinkingEffort: null } });
});

test("an Active Generation interrupted by the checkpoint-delta upgrade still recovers its output", async () => {
	using database = await databaseAtMigration(29);
	database.exec(`
			INSERT INTO conversation (id, name, creation_time, last_message_time) VALUES (1, 'Upgrade', '2026-10-25', '2026-10-25');
			INSERT INTO participant (id, conversation_id, name, position) VALUES (1, 1, 'Writer', 1), (2, 1, 'Maren', 2);
			INSERT INTO messages (id, conversation_id, position, timestamp) VALUES (1, 1, 0, '2026-10-25');
			INSERT INTO message_variant (id, message_id, position, content, timestamp, selected) VALUES (1, 1, 0, '', '2026-10-25', 1);
			INSERT INTO active_generation (id, conversation_id, message_id, variant_id, human_participant_id, model_participant_id, captured_model_name, started_at,
				prompt_plan_json, prompt_context_json, generation_settings_json, connection_json, checkpoint_content, checkpoint_reasoning, checkpoint_event_id)
			VALUES (1, 1, 1, 1, 1, 2, 'Maren', '2026-10-25', '{"blocks":[],"warnings":[],"images":[]}', '[]', '{}', '{}', 'The tide turns.', 'Watch the pier.', 7);
		`);
	initializeDatabase(database);
	observeConversationWrites(database, () => () => {});
	expect(recoverActiveGenerations(database)).toMatchObject({ interrupted: 1, removed: 0, failed: 0 });
	expect(readVariantText(database, 1, 1, 1)).toEqual({ content: "The tide turns.", reasoning: "Watch the pier." });
});

test("a Generation capture stored before inspection kept its model is cleared rather than inspected without one", async () => {
	using database = await databaseAtMigration(34);
	database.exec(`
			INSERT INTO conversation (id, name, creation_time, last_message_time) VALUES (1, 'Upgrade', '2026-11-01', '2026-11-01');
			INSERT INTO participant (id, conversation_id, name, position) VALUES (1, 1, 'Writer', 1), (2, 1, 'Maren', 2);
			INSERT INTO messages (id, conversation_id, position, timestamp) VALUES (1, 1, 0, '2026-11-01');
			INSERT INTO message_variant (id, message_id, position, content, timestamp, selected) VALUES (1, 1, 0, '', '2026-11-01', 1);
			INSERT INTO active_generation (id, conversation_id, message_id, variant_id, human_participant_id, model_participant_id, captured_model_name, started_at,
				generation_settings_json, connection_json)
			VALUES (1, 1, 1, 1, 1, 2, 'Maren', '2026-11-01', '{}', 'null');
		`);
	const oldCapture = {
		promptPlan: { blocks: [], warnings: [], images: [] },
		promptInspection: {
			tokenEstimate: 0,
			responseBudget: 64,
			safetyAllowance: 0,
			contextLimit: 128,
			totalRequiredTokens: 64,
			omittedContext: [],
		},
		promptContext: [],
	};
	database
		.query("INSERT INTO generation_capture (generation_id, capture, image_references) VALUES (1, ?, '')")
		.run(Bun.zstdCompressSync(JSON.stringify(oldCapture)));
	initializeDatabase(database);
	expect(readActiveGenerationDetails(database, 1, 1)).toBeUndefined();
});

// @approved
//  The Race's old records, Writer overrides included, fail its new record
// schema, and a held Writer override would make every Race read throw; the
// upgrade clears them, and only them.
test("the sandboxed Race upgrade clears the Race's old records, Writer overrides and pending ones included, and no other Box's", async () => {
	using database = await databaseAtMigration(37);
	const oldRecord = JSON.stringify({ raceId: "r", stretch: 1, metres: 400, finished: false, standings: [], intents: [], replay: [] });
	database.exec(`
			INSERT INTO conversation (id, name, creation_time, last_message_time) VALUES (1, 'Upgrade', '2026-11-03', '2026-11-03');
			INSERT INTO participant (id, conversation_id, name, position) VALUES (1, 1, 'Writer', 1), (2, 1, 'Maren', 2);
			INSERT INTO messages (id, conversation_id, position, timestamp) VALUES (1, 1, 0, '2026-11-03');
			INSERT INTO message_variant (id, message_id, position, content, timestamp, selected) VALUES (1, 1, 0, '', '2026-11-03', 1);
			INSERT INTO active_generation (id, conversation_id, message_id, variant_id, human_participant_id, model_participant_id, captured_model_name, started_at,
				box_records_json)
			VALUES (1, 1, 1, 1, 1, 2, 'Maren', '2026-11-03', '{"race":{"instance":"a","record":${oldRecord}},"world-clock":{"instance":"b","record":{"minutes":5,"weather":null}}}');
		`);
	const slot = (namespace: string, key: string, value: string) =>
		database
			.query("INSERT INTO message_variant_data (message_variant_id, namespace, key, value) VALUES (1, ?, ?, ?)")
			.run(namespace, key, value);
	slot("box:race", "record:a", JSON.stringify({ automatic: JSON.parse(oldRecord), writer: JSON.parse(oldRecord) }));
	slot("box:race", "notes", "kept");
	slot("box:world-clock", "record:b", JSON.stringify({ writer: { minutes: 5, weather: null } }));
	initializeDatabase(database);
	expect(database.query("SELECT namespace, key FROM message_variant_data ORDER BY namespace").all()).toEqual([
		{ namespace: "box:race", key: "notes" },
		{ namespace: "box:world-clock", key: "record:b" },
	]);
	expect(
		JSON.parse(database.query<{ records: string }, []>("SELECT box_records_json AS records FROM active_generation").get()!.records),
	).toEqual({ "world-clock": { instance: "b", record: { minutes: 5, weather: null } } });
});

test.each(["enabled", "disabled", "removed"] as const)(
	"the cache-saving copy of Default moves Lore and Memory below history only when history is enabled (history %s)",
	async (history) => {
		using database = await databaseAtMigration(39);
		if (history === "disabled") database.exec("UPDATE prompt_preset_block SET enabled = 0 WHERE reference = 'history'");
		if (history === "removed") database.exec("DELETE FROM prompt_preset_block WHERE reference = 'history'");
		const order = (name: string) =>
			database
				.query<{ reference: string }, [string]>(
					"SELECT b.reference FROM prompt_preset_block b JOIN prompt_preset p ON p.id = b.preset_id WHERE p.name = ? ORDER BY b.position",
				)
				.all(name)
				.map((row) => row.reference);
		const before = order("Default");

		database.exec(await Bun.file(new URL("./migrations/0040_cache_saving_default_preset.sql", import.meta.url)).text());
		expect(order("Default")).toEqual(before);
		expect(order("Default (cache-saving)")).toEqual(
			history !== "enabled"
				? before
				: [
						"model-system-instruction",
						"human-identity",
						"model-identity",
						"model-scenario",
						"model-example-dialogue",
						"history",
						"lore",
						"box:memory",
						"model-post-history-instruction",
					],
		);
	},
);

test("Memory traces, settings and cached vectors from before recall stopped embedding still load", async () => {
	using database = await databaseAtMigration(48);
	const candidate = (identity: string, fields: Record<string, string | number | null>) => ({
		identity,
		messageId: 1,
		variantId: 1,
		writer: false,
		sourceChanged: false,
		claimIndex: 0,
		sourcePosition: 0,
		semanticSimilarity: 0.8,
		semanticRank: 1,
		recentRank: null,
		...fields,
	});
	const trace = {
		state: "partial",
		allowance: 2048,
		eligibleSourceCount: 3,
		readyRecordCount: 2,
		embeddingModel: "vectors",
		embeddingDeadlineMs: 5000,
		decisionProfileName: "Judge",
		decisionModel: "jev",
		decisionConfigured: true,
		relevanceMinimum: 1.5,
		pendingSourceCount: 1,
		failedSourceCount: 0,
		sourceSnapshotFingerprint: "a",
		embeddingConfigurationFingerprint: "b",
		scanMessageIds: [1],
		scanTruncated: false,
		scene: "A scene.",
		semanticShortlistCount: 2,
		recentShortlistCount: 0,
		candidates: [
			candidate("second", { relevance: "useful", relevanceScore: 2, admission: "admitted" }),
			candidate("first", { relevance: null, relevanceScore: null, admission: "request-limit" }),
		],
	};
	database.exec(`
			INSERT INTO conversation (id, name, creation_time, last_message_time) VALUES (1, 'Upgrade', '2026-12-28', '2026-12-28');
			INSERT INTO messages (id, conversation_id, position, timestamp) VALUES (1, 1, 0, '2026-12-28');
			INSERT INTO message_variant (id, message_id, position, content, timestamp, selected)
			VALUES (1, 1, 0, '', '2026-12-28', 1), (2, 1, 1, '', '2026-12-28', 0), (3, 1, 2, '', '2026-12-28', 0);
			INSERT INTO embedding_cache (space_key, text_hash, vector) VALUES ('space', 'hash', x'00000000');
			INSERT INTO library_data (namespace, key, value, revision)
			VALUES ('box:memory', 'settings', '{"extractionModel":"mini","embeddingProfileId":2,"embeddingModel":"vectors"}', 4);
		`);
	const store = (variantId: number, traces: GenerationJsonValue) =>
		database
			.query("INSERT INTO message_variant_data (message_variant_id, namespace, key, value) VALUES (?, 'generation-box', 'traces', ?)")
			.run(variantId, JSON.stringify(traces));
	const clock = { items: [], automaticText: "Noon", finalText: "Noon" };
	store(1, { "box:memory": { items: [], automaticText: "", finalText: "", trace }, "box:world-clock": clock });
	store(2, { "box:memory": { items: [], automaticText: "", finalText: "", trace: { ...trace, state: "unconfigured", candidates: [] } } });
	store(3, { "box:world-clock": clock });
	initializeDatabase(database);
	const stored = (variantId: number) =>
		Object.fromEntries(
			database
				.query<{ source: string; value: string }, [number]>("SELECT source, value FROM generation_trace WHERE message_variant_id = ?")
				.all(variantId)
				.map(({ source, value }) => [source, JSON.parse(value)]),
		);
	const kept = stored(1);
	const migrated = Value.Parse(memoryActivationRecord, kept["box:memory"].trace);
	expect(migrated).toMatchObject({ state: "partial", inHistoryCount: 0, judgedCount: 1, scene: "A scene.", decisionConfigured: true });
	expect(migrated.candidates.map(({ identity, admission }) => [identity, admission])).toEqual([
		["second", "admitted"],
		["first", "not-selected"],
	]);
	expect(JSON.stringify(kept)).not.toMatch(/semantic|embedding|recentRank/);
	expect(kept["box:world-clock"]).toEqual(clock);
	expect(Value.Parse(memoryActivationRecord, stored(2)["box:memory"].trace)).toMatchObject({ state: "empty", candidates: [] });
	expect(stored(3)).toEqual({ "box:world-clock": clock });
	expect(database.query("SELECT value, revision FROM library_data WHERE namespace = 'box:memory'").get()).toEqual({
		value: '{"extractionModel":"mini","concurrency":4}',
		revision: 4,
	});
	expect(database.query("SELECT count(*) AS n FROM embedding_cache").get()).toEqual({ n: 0 });
});

test("0050 keeps each trace with the reply it was written for, and drops the copies Forks made", async () => {
	using database = await databaseAtMigration(49);
	database.exec(`
			INSERT INTO conversation (id, name, creation_time, last_message_time) VALUES (1, 'Source', '2026-12-28', '2026-12-28'), (2, 'Fork', '2026-12-28', '2026-12-28');
			INSERT INTO messages (id, conversation_id, position, timestamp) VALUES (1, 1, 1, '2026-12-28'), (2, 2, 1, '2026-12-28'), (3, 2, 2, '2026-12-28');
			INSERT INTO message_variant (id, message_id, position, content, timestamp, selected) VALUES
				(1, 1, 1, 'Told once.', '2026-12-28T01:00:00.000Z', 1),
				(2, 2, 1, 'Told once.', '2026-12-28T01:00:00.000Z', 1),
				(3, 2, 2, 'Told once.', '2026-12-28T02:00:00.000Z', 0),
				(4, 3, 1, 'Told in the fork.', '2026-12-28T03:00:00.000Z', 1);
		`);
	const insert = database.query("INSERT INTO message_variant_data (message_variant_id, namespace, key, value) VALUES (?, ?, ?, ?)");
	const box = { items: [], automaticText: "Noon", finalText: "Noon" };
	for (const id of [1, 2, 3, 4]) {
		insert.run(id, "generation-box", "traces", JSON.stringify({ "box:world-clock": box, "box:memory": box }));
		insert.run(id, "lore-activation", "record", `{"variant":${id}}`);
		insert.run(id, "generation", "reasoning", "kept");
	}
	initializeDatabase(database);
	const traces = database.query<{ id: number; source: string; value: string }, []>(
		"SELECT message_variant_id AS id, source, value FROM generation_trace ORDER BY id, source",
	);
	// Variant 2 is the Fork's copy of 1. Variant 3 was swiped in the Fork, so only its text matches.
	expect(traces.all().map(({ id, source, value }) => [id, source, JSON.parse(value)])).toEqual(
		[1, 3, 4].flatMap((id) => [
			[id, "box:memory", box],
			[id, "box:world-clock", box],
			[id, "lore", { variant: id }],
		]),
	);
	expect(database.query("SELECT DISTINCT namespace FROM message_variant_data").all()).toEqual([{ namespace: "generation" }]);
	database.run("PRAGMA foreign_keys = ON");
	database.run("DELETE FROM message_variant WHERE id = 4");
	expect(traces.all().some(({ id }) => id === 4)).toBe(false);
});
