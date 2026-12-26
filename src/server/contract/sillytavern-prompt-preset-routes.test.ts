import { Value } from "@sinclair/typebox/value";
import { openObservedDatabase } from "../test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createConversationRoutes } from "./conversation";
import { createPromptPresetRoutes } from "./prompt-preset-routes";
import {
	sillyTavernPresetReviewResponse,
	sillyTavernPresetImportResponse,
	type SillyTavernImportPreview,
	type SillyTavernJsonValue,
} from "../../shared/contract/prompt-preset";
import {
	captureModelFetch,
	completeGeneration,
	createChat,
	exportPreset,
	importPreset as importNativePreset,
	key,
	readConversation,
	readOperation,
	readPreset,
	selectPreset,
	startGeneration,
	toggleBlock,
	withProfile,
	appliedId,
	captureMessages,
	listPresets,
	readInspection,
	slotOf,
} from "./prompt-preset-test-fixtures";

// These compact sources intentionally stay with the transport tests. They represent the
// supported import behavior without depending on ignored samples or network downloads.
const samples: Array<{
	source: SillyTavernJsonValue;
	expectedContentInOrder: readonly [string, string];
	expectedReferences: Array<SillyTavernImportPreview["native"]["slots"][number]["reference"]>;
}> = [
	{
		source: {
			name: "Tracked Internal States",
			prompts: [
				{ identifier: "main", name: "Prose rules", content: "All prose rules DO_NOT apply to spoken NPC dialogue.", role: "system" },
				{ identifier: "charDescription", name: "Character", content: "Model identity source.", role: "assistant" },
				{ identifier: "personaDescription", name: "Writer", content: "The writer observes carefully.", role: "user" },
				{ identifier: "scenario", name: "Scene", content: "The room is quiet.", role: "system" },
				{ identifier: "dialogueExamples", name: "Examples", content: "Writer: Hello\nMaren: Hello back", role: "user" },
				{ identifier: "chatHistory", name: "History", content: "", marker: true },
				{ identifier: "tail", name: "Tail", content: "Describe characters/scenery in 3rd person limited.", role: "system" },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "main", enabled: true },
						{ identifier: "charDescription", enabled: true },
						{ identifier: "personaDescription", enabled: true },
						{ identifier: "scenario", enabled: true },
						{ identifier: "dialogueExamples", enabled: true },
						{ identifier: "chatHistory", enabled: true },
						{ identifier: "tail", enabled: true },
					],
				},
			],
			regex_scripts: [],
		},
		expectedContentInOrder: ["All prose rules DO_NOT apply to spoken NPC dialogue.", "Describe characters/scenery in 3rd person limited."],
		expectedReferences: [
			"instruction",
			"model-identity",
			"human-identity",
			"model-scenario",
			"model-example-dialogue",
			"history",
			"instruction",
		],
	},
	{
		source: {
			name: "Tracked Macro Recipe",
			prompts: [
				{ identifier: "main", name: "Prompt variables", content: "{{user}}: {{setvar::prompt::hero", role: "system" },
				{ identifier: "jailbreak", name: "Tense", content: "{{setvar::tense::past tense}} Tense enabled.", role: "user" },
				{ identifier: "chatHistory", name: "History", content: "", marker: true },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "main", enabled: true },
						{ identifier: "jailbreak", enabled: true },
						{ identifier: "chatHistory", enabled: true },
					],
				},
			],
			regex_scripts: [{ name: "preserved diagnostic source" }],
		},
		expectedContentInOrder: ["Writer: {{setvar::prompt::hero", "Tense enabled."],
		expectedReferences: ["instruction", "instruction", "history"],
	},
];

describe("SillyTavern Prompt Preset import transport", () => {
	let database: Database;
	let app: ReturnType<typeof createPromptPresetRoutes>;

	beforeEach(() => {
		database = openObservedDatabase();
		app = createPromptPresetRoutes(database);
	});
	afterEach(() => database.close());

	const post = (path: "" | "/review", source: SillyTavernJsonValue, orderListId?: string) =>
		app.handle(
			new Request("http://localhost/api/prompt-presets/import/sillytavern" + path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ source, orderListId }),
			}),
		);

	const review = async (source: SillyTavernJsonValue, orderListId?: string) => {
		const response = await post("/review", source, orderListId);
		expect(response.status).toBe(200);
		return Value.Decode(sillyTavernPresetReviewResponse[200], await response.json());
	};

	const commit = async (source: SillyTavernJsonValue) => {
		const response = await post("", source);
		expect(response.status).toBe(200);
		return Value.Decode(sillyTavernPresetImportResponse[200], await response.json());
	};

	const generateWithPreset = async (conversationId: number, presetId: number) => {
		const provider = captureModelFetch();
		const conversations = createConversationRoutes(database, { masterKey: key, fetch: provider.fetch });
		const { revision } = await readConversation(conversations, conversationId);
		expect((await selectPreset(conversations, conversationId, revision, presetId)).status).toBe(200);
		const selected = await readConversation(conversations, conversationId);
		const generationId = await startGeneration(conversations, conversationId, selected.revision);
		const inspection = await readInspection(conversations, conversationId, generationId);
		await completeGeneration(conversations, conversationId, generationId);
		return { messages: (await provider.captured).messages, inspection };
	};

	test("reviews and commits both tracked samples through one selected order", async () => {
		for (const { source, expectedReferences } of samples) {
			const preview = await review(source);
			expect(preview.selectedOrderId).toBe("100001");
			expect(preview.requiresOrderSelection).toBe(false);
			expect(preview.native.slots.map((slot) => slot.reference)).toEqual(expectedReferences);
			expect(preview.diagnostics.some((item) => item.code === "excluded-scripts")).toBe(true);

			const applied = await commit(source);
			expect(applied.preset.isBuiltIn).toBe(false);
			expect(applied.preset.conversationCount).toBe(0);
		}
		expect(await listPresets(app)).toHaveLength(5);
	});

	test("requires an explicit unfamiliar-list choice and keeps conflicting toggles", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{ identifier: "enabled-by-order", name: "Order wins", content: "one", enabled: false, role: "user" },
				{ identifier: "disabled-by-order", name: "Also order", content: "two", enabled: true, role: "assistant" },
			],
			prompt_order: [
				{
					character_id: 7,
					order: [
						{ identifier: "enabled-by-order", enabled: false },
						{ identifier: "disabled-by-order", enabled: true },
					],
				},
				{ character_id: 8, order: [{ identifier: "enabled-by-order", enabled: true }] },
			],
		};
		expect((await review(source)).requiresOrderSelection).toBe(true);
		const committedWithoutChoice = await post("", source);
		expect(committedWithoutChoice.status).toBe(422);
		const chosenPreview = await review(source, "7");
		expect(chosenPreview.native.slots.map((slot) => ("name" in slot ? [slot.name, slot.enabled] : [slot.reference, slot.enabled]))).toEqual(
			[
				["Order wins", false],
				["Also order", true],
			],
		);
	});

	test("reports absent definitions, omits markers, keeps authored built-ins and unlisted text", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{ identifier: "main", name: "Main", content: "main", role: "system", marker: true },
				{ identifier: "jailbreak", name: "Jailbreak", content: "jailbreak", role: "user", marker: true },
				{ identifier: "charPersonality", name: "Personality", content: "duplicate", marker: true },
				{ identifier: "worldInfoBefore", name: "World", content: "world", marker: true },
				{ identifier: "unlisted", name: "Unlisted", content: "later", role: "assistant" },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "main", enabled: true },
						{ identifier: "jailbreak", enabled: true },
						{ identifier: "charPersonality", enabled: true },
						{ identifier: "worldInfoBefore", enabled: true },
						{ identifier: "missing", enabled: true },
					],
				},
			],
		};
		const preview = await review(source);
		expect(preview.native.slots).toEqual([
			{ reference: "instruction", enabled: true, role: "system", name: "Main", content: "main" },
			{ reference: "instruction", enabled: true, role: "user", name: "Jailbreak", content: "jailbreak" },
			{ reference: "lore", enabled: true, role: "system" },
			{ reference: "instruction", enabled: false, role: "assistant", name: "Unlisted", content: "later" },
		]);
		expect(preview.diagnostics.map((item) => item.code)).toEqual(["unsupported-placeholder", "missing-definition"]);
	});

	test("reports lossy authored normalization while preserving the first duplicate", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{ identifier: "missing-role", name: "Missing role", content: "default me" },
				{ identifier: "unsupported-role", name: "Unsupported role", content: "default this", role: "tool" },
				{ identifier: "invalid-position", name: "Invalid position", content: "ordinary order", role: "assistant", injection_position: 2 },
				{ identifier: "duplicate", name: "First", content: "first content", role: "user" },
				{ identifier: "duplicate", name: "Later", content: "later content", role: "assistant" },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "missing-role", enabled: true },
						{ identifier: "unsupported-role", enabled: true },
						{ identifier: "invalid-position", enabled: true },
						{ identifier: "duplicate", enabled: true },
						{ identifier: "duplicate", enabled: false },
						{ identifier: "missing-role", enabled: false },
					],
				},
			],
		};
		const preview = await review(source);
		expect(preview.native.slots).toEqual([
			{ reference: "instruction", enabled: true, role: "system", name: "Missing role", content: "default me" },
			{ reference: "instruction", enabled: true, role: "system", name: "Unsupported role", content: "default this" },
			{ reference: "instruction", enabled: true, role: "assistant", name: "Invalid position", content: "ordinary order" },
			{ reference: "instruction", enabled: true, role: "user", name: "First", content: "first content" },
			{ reference: "instruction", enabled: false, role: "user", name: "First", content: "first content" },
			{ reference: "instruction", enabled: false, role: "system", name: "Missing role", content: "default me" },
		]);
		expect(preview.diagnostics.map(({ code, identifier }) => [code, identifier])).toEqual([
			["duplicate-definition", "duplicate"],
			["default-role", "missing-role"],
			["default-role", "unsupported-role"],
			["invalid-injection-position", "invalid-position"],
		]);
		expect(preview.diagnostics.find((item) => item.code === "default-role")?.message).toContain("system role");
		expect(preview.diagnostics.find((item) => item.code === "invalid-injection-position")?.message).toContain("ordinary recipe order");
		expect(preview.diagnostics.find((item) => item.code === "duplicate-definition")?.message).toContain("first was kept");

		const applied = await commit(source);
		expect(await exportPreset(app, applied.preset.id)).toEqual(preview.native);
		expect(applied.diagnostics).toEqual(preview.diagnostics);
	});

	test("collapses repeated World Info occurrences to the first enabled occurrence", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{ identifier: "worldInfoBefore", name: "Before", content: "", marker: true },
				{ identifier: "worldInfoAfter", name: "After", content: "", marker: true },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "worldInfoBefore", enabled: false },
						{ identifier: "worldInfoBefore", enabled: true },
						{ identifier: "worldInfoAfter", enabled: true },
					],
				},
			],
		};
		const preview = await review(source);
		expect(preview.native.slots).toEqual([{ reference: "lore", enabled: true, role: "system" }]);
		expect(preview.diagnostics).toEqual([
			{ code: "collapsed-world-info", message: "Multiple World Info positions were collapsed into one Lore block." },
		]);
	});

	test("reports every excluded settings family without importing its behavior", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [{ identifier: "main", name: "Main", content: "main", role: "system" }],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
			temperature: 0.7,
			model: "remote-model",
			tools: ["web"],
			regex_scripts: [{ name: "rewrite" }],
		};
		const preview = await review(source);
		expect(preview.diagnostics.map((item) => item.code)).toEqual([
			"excluded-generation-settings",
			"excluded-model-settings",
			"excluded-tool-settings",
			"excluded-scripts",
		]);
	});

	test("translates executable names, preserves comments and converts depth placement", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{
					identifier: "before",
					name: "Before",
					content:
						"{{user}} {{// hidden {{char}} }} {{//}}{{user}} {{char}}{{///}} \\{{char}} \\{{// hidden {{user}} {{char}} }} \\{{//}}{{user}} {{char}}{{///}}",
					role: "user",
					injection_position: 0,
				},
				{ identifier: "chatHistory", name: "History", content: "", marker: true },
				{ identifier: "depth-one", name: "Depth one", content: "one", role: "system", injection_position: 1 },
				{ identifier: "depth-two", name: "Depth two", content: "two", role: "assistant", injection_position: 1 },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "before", enabled: true },
						{ identifier: "depth-one", enabled: false },
						{ identifier: "chatHistory", enabled: true },
						{ identifier: "chatHistory", enabled: false },
						{ identifier: "depth-two", enabled: true },
					],
				},
			],
		};
		const preview = await review(source);
		expect(preview.native.slots.map((slot) => (slot.reference === "instruction" ? slot.content : slot.reference))).toEqual([
			"{{self}} {{// hidden {{char}} }} {{//}}{{user}} {{char}}{{///}} \\{{other}} \\{{// hidden {{user}} {{char}} }} \\{{//}}{{user}} {{char}}{{///}}",
			"history",
			"history",
			"one",
			"two",
		]);
		expect(preview.native.slots.map((slot) => slot.enabled)).toEqual([true, true, false, false, true]);
		expect(preview.diagnostics.some((item) => item.code === "depth-placement")).toBe(true);

		const noHistory: SillyTavernJsonValue = {
			prompts: [{ identifier: "depth", name: "Depth", content: "depth", role: "system", injection_position: 1 }],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "depth", enabled: true }] }],
		};
		const noHistoryReview = await review(noHistory);
		expect(noHistoryReview.diagnostics.some((item) => item.message.includes("no history slot"))).toBe(true);
	});

	test("a committed imported recipe survives selection and reaches the captured model request", async () => {
		const conversation = createChat(database);
		withProfile(database);
		for (const { source, expectedContentInOrder } of samples) {
			const applied = await commit(source);
			expect(applied.selectedOrderId).toBe("100001");
			const authoredContent = applied.native.slots
				.filter((slot) => slot.reference === "instruction" && slot.enabled)
				.map((slot) => ("content" in slot ? slot.content : ""))
				.find((content) => content.trim() !== "");
			expect(authoredContent).toBeDefined();

			const { messages } = await generateWithPreset(conversation.id, applied.preset.id);
			const capturedContent = messages.map((message) => message.content).join("\n");
			const firstPosition = capturedContent.indexOf(expectedContentInOrder[0]);
			const secondPosition = capturedContent.indexOf(expectedContentInOrder[1]);
			expect(firstPosition).toBeGreaterThanOrEqual(0);
			expect(secondPosition).toBeGreaterThan(firstPosition);
		}
	});

	test("preserves unlisted supported references as disabled trailing slots in source order through review, commit and native reimport", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{ identifier: "main", name: "Main", content: "listed instruction", role: "system" },
				{ identifier: "personaDescription", name: "Writer", content: "writer identity", role: "user" },
				{ identifier: "charDescription", name: "Character", content: "model identity", role: "assistant" },
				{ identifier: "chatHistory", name: "History", content: "", marker: true },
				{ identifier: "scenario", name: "Scene", content: "scene", role: "system" },
				{ identifier: "unlisted", name: "Unlisted", content: "instruction", role: "assistant" },
				{ identifier: "charPersonality", name: "Personality", content: "personality", role: "system" },
				{ identifier: "worldInfoBefore", name: "World", content: "world", role: "system" },
			],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
		};
		const preview = await review(source);
		// The unlisted supported references become disabled trailing slots in
		// source definition order; unlisted authored text joins them, and the
		// unsupported placeholders are omitted with one diagnostic each.
		expect(preview.native.slots).toEqual([
			{ reference: "instruction", enabled: true, role: "system", name: "Main", content: "listed instruction" },
			{ reference: "human-identity", enabled: false, role: "user" },
			{ reference: "model-identity", enabled: false, role: "assistant" },
			{ reference: "history", enabled: false },
			{ reference: "model-scenario", enabled: false, role: "system" },
			{ reference: "instruction", enabled: false, role: "assistant", name: "Unlisted", content: "instruction" },
		]);
		expect(preview.diagnostics.map((item) => item.code)).toEqual(["unsupported-placeholder", "collapsed-world-info"]);

		const applied = await commit(source);
		expect(applied.native.slots).toEqual(preview.native.slots);

		// The stored disabled slots survive native export and reimport as
		// references only — no resolved Participant content is embedded.
		const exported = await exportPreset(app, applied.preset.id);
		expect(exported).toEqual(applied.native);
		const reimported = await importNativePreset(app, exported);
		expect(reimported.status).toBe(200);
		const reread = await exportPreset(app, appliedId(reimported));
		expect(reread).toEqual(exported);
	});

	test("translates active user and character macros after even backslash runs and keeps odd-run escapes", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{
					identifier: "main",
					name: "Escapes",
					content: "\\\\{{user}} \\\\\\\\{{char}} \\\\\\{{user}} \\{{char}} {{user}} {{char}}",
					role: "system",
				},
			],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
		};
		const preview = await review(source);
		// A backslash pair is an escaped backslash that leaves the following
		// macro active; an odd run escapes the macro, which stays verbatim.
		expect(preview.native.slots).toEqual([
			{
				reference: "instruction",
				enabled: true,
				role: "system",
				name: "Escapes",
				content: "\\\\{{self}} \\\\\\\\{{other}} \\\\\\{{self}} \\{{other}} {{self}} {{other}}",
			},
		]);

		expect((await commit(source)).native.slots).toEqual(preview.native.slots);
	});

	test("translates nested participant macros inside conditional scopes", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{
					identifier: "main",
					name: "Nested participants",
					content: "{{if::true}}{{user}} begins; {{char}} follows.{{/if}}",
					role: "system",
				},
			],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
		};
		expect((await review(source)).native.slots[0]).toMatchObject({
			content: "{{if::true}}{{self}} begins; {{other}} follows.{{/if}}",
		});
	});

	test("the reproduced two-backslash source reaches the captured Generation request with the escaped backslash and the translated name", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [{ identifier: "main", name: "Two slash", content: "\\\\{{user}} precedes {{self}}.", role: "system" }],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
		};
		const applied = await commit(source);

		const conversation = createChat(database);
		withProfile(database);
		const { messages } = await generateWithPreset(conversation.id, applied.preset.id);

		// The adjacent backslash pair remains authored text, then the active
		// `{{self}}` names the human-controlled Participant.
		expect(messages).toContainEqual({
			role: "system",
			content: "\\\\Writer precedes Writer.",
		});
	});

	test("enabling a retained disabled reference reaches the Conversation's own Participant content in the captured request", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{ identifier: "main", name: "Main", content: "main", role: "system" },
				{ identifier: "charDescription", name: "Character", content: "model identity", role: "assistant" },
				{ identifier: "personaDescription", name: "Writer", content: "writer identity", role: "user" },
				{ identifier: "chatHistory", name: "History", content: "", marker: true },
			],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
		};
		const applied = await commit(source);
		expect(applied.native.slots.map((slot) => ("name" in slot ? slot.name : slot.reference))).toEqual([
			"Main",
			"model-identity",
			"human-identity",
			"history",
		]);
		expect(applied.native.slots.map((slot) => slot.enabled)).toEqual([true, false, false, false]);

		const conversation = createChat(database);
		withProfile(database);
		const conversations = createConversationRoutes(database);
		const revision = (await readConversation(conversations, conversation.id)).revision;
		expect((await selectPreset(conversations, conversation.id, revision, applied.preset.id)).status).toBe(200);

		// The retained model Identity reference is enabled through the existing
		// block toggle; the recipe still stores a reference, never content.
		const resolved = await readPreset(conversations, conversation.id);
		const retained = slotOf(resolved, "model-identity");
		await readOperation(toggleBlock(database, applied.preset.id, retained.id, true));
		const afterToggle = await readPreset(conversations, conversation.id);
		expect(afterToggle.slots.find((slot) => slot.id === retained.id)).toMatchObject({
			reference: "model-identity",
			enabled: true,
			sourceName: "Maren",
			content: "I am {{self}}.",
		});
		const selectedRevision = (await readConversation(conversations, conversation.id)).revision;
		const messages = await captureMessages(database, conversation.id, selectedRevision);

		// This Conversation's own model Participant content reaches the request
		// with the reference's default outgoing role; the disabled history and
		// human Identity slots contribute nothing.
		expect(messages).toEqual([
			{ role: "system", content: "main" },
			{ role: "assistant", content: "I am Maren." },
		]);
	});

	test("preserves inline and scoped comments, multiline bodies, nested delimiters and escaped comments in stored text", async () => {
		const source: SillyTavernJsonValue = {
			prompts: [
				{
					identifier: "main",
					name: "Comments",
					content:
						"Start {{// hidden {{user}} {{char}} }} inline {{//}}{{user}} {{char}}{{///}} scoped {{// line1\nline2 {{user}} }} multi \\{{// kept {{user}} }} \\{{//}} kept {{char}} {{///}} end",
					role: "system",
				},
			],
			prompt_order: [{ character_id: 100001, order: [{ identifier: "main", enabled: true }] }],
		};
		const preview = await review(source);
		const stored = preview.native.slots[0];
		// The comments are preserved verbatim, including their bodies and the
		// escaping backslashes: no active macro translation happens inside them.
		expect(stored).toEqual({
			reference: "instruction",
			enabled: true,
			role: "system",
			name: "Comments",
			content:
				"Start {{// hidden {{user}} {{char}} }} inline {{//}}{{user}} {{char}}{{///}} scoped {{// line1\nline2 {{user}} }} multi \\{{// kept {{user}} }} \\{{//}} kept {{char}} {{///}} end",
		});

		const conversation = createChat(database);
		withProfile(database);
		const applied = await commit(source);
		const { messages, inspection } = await generateWithPreset(conversation.id, applied.preset.id);

		// Compilation drops the active comments whole without evaluating or
		// warning about their contents; the escaped comments stay literal.
		expect(messages).toEqual([
			{
				role: "system",
				content: "Start  inline  scoped  multi \\{{// kept {{user}} }} \\{{//}} kept {{char}} {{///}} end",
			},
		]);
		expect(inspection.promptPlan.warnings).toEqual([]);
	});
});
