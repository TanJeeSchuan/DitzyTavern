import { openObservedDatabase } from "../test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { ConversationSummary } from "../../shared/contract/conversation-schema";
import type { PromptPresetConflict, PromptPresetSummary } from "../../shared/contract/prompt-preset";
import { createPromptPresetRoutes } from "./prompt-preset-routes";
import {
	chatBoxBlocks,
	createChat,
	createRoutes,
	listPresets,
	readConversation,
	readSelectedPreset,
	runPresetCommand,
	selectPreset,
} from "./prompt-preset-test-fixtures";

// @approved
// SAFETY: the applied create outcome carries the new preset's summary.
const createPreset = async (app: ReturnType<typeof createPromptPresetRoutes>, name: string) =>
	((await runPresetCommand(app, { type: "create", name })).body as { preset: PromptPresetSummary }).preset.id;

const cacheSaving = { id: 2, name: "Default (cache-saving)", revision: 0, isBuiltIn: false, conversationCount: 0 };

describe("Prompt Preset library transport", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
	});
	afterEach(() => database.close());

	test("lists the library with the Default preset first and its Conversation count", async () => {
		const app = createPromptPresetRoutes(database);
		createChat(database);
		createChat(database, { name: "Second Chat" });

		const presets = await listPresets(app);

		expect(presets).toEqual([
			{ id: 1, name: "Default", revision: 1, isBuiltIn: true, conversationCount: 2 },
			cacheSaving,
			{ id: 3, name: "Default (Paint)", revision: 0, isBuiltIn: true, conversationCount: 2 },
		]);
	});

	test("creates a blank preset that stays an empty ordinary library object", async () => {
		const routes = createRoutes(database);
		const conversation = createChat(database);

		const applied = await runPresetCommand(routes.library, { type: "create", name: "Blank" });
		expect(applied.status).toBe(200);
		// SAFETY: the applied create outcome carries the new preset's summary.
		const blankId = (applied.body as { preset: PromptPresetSummary }).preset.id;
		expect(applied.body).toEqual({
			outcome: "applied",
			preset: { id: blankId, name: "Blank", revision: 0, isBuiltIn: false, conversationCount: 0 },
		});

		// The blank preset is selectable and its recipe stays empty: no required
		// history or character slot is silently acquired.
		const selected = await selectPreset(routes.conversations, conversation.id, conversation.revision, blankId);
		expect(selected.status).toBe(200);
		const resolved = await readSelectedPreset(routes.conversations, conversation.id);
		expect(resolved?.name).toBe("Blank");
		expect(resolved?.slots).toEqual([]);

		const presets = await listPresets(routes.library);
		expect(presets.map((preset) => [preset.name, preset.conversationCount])).toEqual([
			["Default", 0],
			["Default (cache-saving)", 0],
			["Default (Paint)", 1],
			["Blank", 1],
		]);
	});

	test("rejects a blank preset name as invalid", async () => {
		const app = createPromptPresetRoutes(database);
		const applied = await runPresetCommand(app, { type: "create", name: "   " });
		expect(applied.status).toBe(422);
		// SAFETY: the invalid outcome carries a reason string.
		expect(applied.body).toMatchObject({ outcome: "invalid" });
	});

	test("renames through the durable command and rereads the new name", async () => {
		const app = createPromptPresetRoutes(database);
		const presetId = await createPreset(app, "Working Title");

		const applied = await runPresetCommand(app, {
			type: "rename",
			presetId,
			expectedRevision: 0,
			name: "Renamed",
		});
		expect(applied.status).toBe(200);
		expect(applied.body).toEqual({
			outcome: "applied",
			preset: { id: presetId, name: "Renamed", revision: 1, isBuiltIn: false, conversationCount: 0 },
		});

		const presets = await listPresets(app);
		expect(presets.find((preset) => preset.id === presetId)?.name).toBe("Renamed");
	});

	test("conflicts a stale rename with the authoritative preset", async () => {
		const app = createPromptPresetRoutes(database);
		const presetId = await createPreset(app, "Original");

		const applied = await runPresetCommand(app, {
			type: "rename",
			presetId,
			expectedRevision: 7,
			name: "Stale",
		});
		expect(applied.status).toBe(409);
		// SAFETY: the route's conflict schema is the typed stale payload.
		const conflict = applied.body as PromptPresetConflict;
		expect(conflict).toMatchObject({
			outcome: "conflict",
			reason: "stale-revision",
			expectedRevision: 7,
			actualRevision: 0,
			current: { name: "Original" },
		});
	});

	test("duplicates the complete recipe into an independent library object", async () => {
		const routes = createRoutes(database);
		const conversation = createChat(database);

		const applied = await runPresetCommand(routes.library, {
			type: "duplicate",
			presetId: 1,
			expectedRevision: 1,
			name: "Copy of Default",
		});
		expect(applied.status).toBe(200);
		// SAFETY: the applied duplicate outcome carries the new preset's summary.
		const copyId = (applied.body as { preset: PromptPresetSummary }).preset.id;
		expect(applied.body).toEqual({
			outcome: "applied",
			preset: { id: copyId, name: "Copy of Default", revision: 0, isBuiltIn: false, conversationCount: 0 },
		});

		// The copy preserves the recipe as references, so selecting it on this
		// Chat resolves the same slots from this Chat's own Participants —
		// never the rendered content of another Chat.
		await selectPreset(routes.conversations, conversation.id, conversation.revision, copyId);
		const resolved = await readSelectedPreset(routes.conversations, conversation.id);
		expect(resolved?.name).toBe("Copy of Default");
		expect(resolved?.slots.map((slot) => slot.reference)).toEqual([
			"model-system-instruction",
			"human-identity",
			"human-appearance",
			"model-identity",
			"model-appearance",
			"model-scenario",
			"model-example-dialogue",
			"lore",
			"box:memory",
			"history",
			...chatBoxBlocks,
			"model-post-history-instruction",
		]);
		expect(resolved?.slots.every((slot) => slot.enabled)).toBe(true);
	});

	test("source renaming and deletion leave the duplicate untouched", async () => {
		const app = createPromptPresetRoutes(database);
		const sourceId = await createPreset(app, "Source");
		const duplicated = await runPresetCommand(app, {
			type: "duplicate",
			presetId: sourceId,
			expectedRevision: 0,
			name: "Duplicate",
		});
		expect(duplicated.status).toBe(200);

		const renamed = await runPresetCommand(app, {
			type: "rename",
			presetId: sourceId,
			expectedRevision: 0,
			name: "Source renamed",
		});
		expect(renamed.status).toBe(200);
		const deleted = await runPresetCommand(app, {
			type: "delete",
			presetId: sourceId,
			expectedRevision: 1,
			expectedConversationCount: 0,
		});
		expect(deleted.status).toBe(200);

		const presets = await listPresets(app);
		expect(presets.map((preset) => preset.name)).toEqual(["Default", "Default (cache-saving)", "Default (Paint)", "Duplicate"]);
		expect(presets.find((preset) => preset.name === "Duplicate")).toMatchObject({
			revision: 0,
			conversationCount: 0,
		});
	});

	test("refuses to delete the Default preset", async () => {
		const app = createPromptPresetRoutes(database);
		const deleted = await runPresetCommand(app, {
			type: "delete",
			presetId: 1,
			expectedRevision: 1,
			expectedConversationCount: 0,
		});
		expect(deleted.status).toBe(409);
		// SAFETY: the not-removable outcome carries a reason string.
		expect(deleted.body).toMatchObject({ outcome: "not-removable" });

		const presets = await listPresets(app);
		expect(presets.map((preset) => preset.id)).toEqual([1, 2, 3]);
	});

	test("reports the affected Conversation count and reassigns exactly those Chats to Default", async () => {
		const routes = createRoutes(database);
		const chatA = createChat(database);
		const chatB = createChat(database, { name: "Chat B" });
		const chatC = createChat(database, { name: "Chat C" });
		const storyId = await createPreset(routes.library, "Story");
		await selectPreset(routes.conversations, chatA.id, chatA.revision, storyId);
		await selectPreset(routes.conversations, chatB.id, chatB.revision, storyId);

		const before = await listPresets(routes.library);
		expect(before.find((preset) => preset.id === storyId)?.conversationCount).toBe(2);

		const deleted = await runPresetCommand(routes.library, {
			type: "delete",
			presetId: storyId,
			expectedRevision: 0,
			expectedConversationCount: 2,
		});
		expect(deleted.status).toBe(200);
		expect(deleted.body).toEqual({
			outcome: "deleted",
			result: { presetId: storyId, reassignedConversationCount: 2 },
		});

		// Only the two affected Conversations move, in the same authoritative
		// operation, and they land on a valid Default selection.
		const afterA = await readSelectedPreset(routes.conversations, chatA.id);
		const afterB = await readSelectedPreset(routes.conversations, chatB.id);
		const afterC = await readSelectedPreset(routes.conversations, chatC.id);
		expect(afterA?.id).toBe(1);
		expect(afterA?.name).toBe("Default");
		expect(afterB?.id).toBe(1);
		expect(afterC?.id).toBe(1);
		const after = await listPresets(routes.library);
		expect(after).toEqual([
			{ id: 1, name: "Default", revision: 1, isBuiltIn: true, conversationCount: 3 },
			cacheSaving,
			{ id: 3, name: "Default (Paint)", revision: 0, isBuiltIn: true, conversationCount: 3 },
		]);
	});

	test("conflicts a stale deletion without touching any selection", async () => {
		const routes = createRoutes(database);
		const conversation = createChat(database);
		const storyId = await createPreset(routes.library, "Story");
		await selectPreset(routes.conversations, conversation.id, conversation.revision, storyId);

		const deleted = await runPresetCommand(routes.library, {
			type: "delete",
			presetId: storyId,
			expectedRevision: 5,
			expectedConversationCount: 1,
		});
		expect(deleted.status).toBe(409);
		// SAFETY: the stale deletion maps onto the typed conflict payload.
		const conflict = deleted.body as PromptPresetConflict;
		expect(conflict).toMatchObject({
			reason: "stale-revision",
			expectedRevision: 5,
			actualRevision: 0,
			current: { conversationCount: 1 },
		});

		const resolved = await readSelectedPreset(routes.conversations, conversation.id);
		expect(resolved?.id).toBe(storyId);
	});

	test("conflicts a deletion when the affected-Conversation count increased without a revision change", async () => {
		const routes = createRoutes(database);
		const conversation = createChat(database);
		const storyId = await createPreset(routes.library, "Story");

		// The author confirmed an unused preset, then this Chat selected it
		// without changing the preset's metadata revision.
		await selectPreset(routes.conversations, conversation.id, conversation.revision, storyId);

		const deleted = await runPresetCommand(routes.library, {
			type: "delete",
			presetId: storyId,
			expectedRevision: 0,
			expectedConversationCount: 0,
		});
		expect(deleted.status).toBe(409);
		// SAFETY: the changed deletion impact maps onto the typed conflict payload.
		const conflict = deleted.body as PromptPresetConflict;
		expect(conflict).toMatchObject({
			reason: "deletion-impact",
			current: { revision: 0, conversationCount: 1 },
		});

		expect((await readSelectedPreset(routes.conversations, conversation.id))?.id).toBe(storyId);
		expect((await listPresets(routes.library)).map((preset) => preset.id)).toEqual([1, 2, 3, storyId]);
	});

	test("conflicts a deletion when the affected-Conversation count decreased without a revision change", async () => {
		const routes = createRoutes(database);
		const chatA = createChat(database);
		const chatB = createChat(database, { name: "Chat B" });
		const storyId = await createPreset(routes.library, "Story");
		await selectPreset(routes.conversations, chatA.id, chatA.revision, storyId);
		await selectPreset(routes.conversations, chatB.id, chatB.revision, storyId);

		// The author confirmed two affected Chats, then one switched away
		// without changing the preset's metadata revision.
		const currentA = await readConversation(routes.conversations, chatA.id);
		await selectPreset(routes.conversations, chatA.id, currentA.revision, 1);

		const deleted = await runPresetCommand(routes.library, {
			type: "delete",
			presetId: storyId,
			expectedRevision: 0,
			expectedConversationCount: 2,
		});
		expect(deleted.status).toBe(409);
		// SAFETY: the changed deletion impact maps onto the typed conflict payload.
		const conflict = deleted.body as PromptPresetConflict;
		expect(conflict).toMatchObject({
			reason: "deletion-impact",
			current: { revision: 0, conversationCount: 1 },
		});

		expect((await readSelectedPreset(routes.conversations, chatA.id))?.id).toBe(1);
		expect((await readSelectedPreset(routes.conversations, chatB.id))?.id).toBe(storyId);
		expect((await listPresets(routes.library)).map((preset) => preset.id)).toEqual([1, 2, 3, storyId]);
	});

	test("selects independently for each Conversation and survives a fresh read", async () => {
		const routes = createRoutes(database);
		const chatA = createChat(database);
		const chatB = createChat(database, { name: "Chat B" });
		const storyId = await createPreset(routes.library, "Story");

		const applied = await selectPreset(routes.conversations, chatA.id, chatA.revision, storyId);
		expect(applied.status).toBe(200);
		// SAFETY: the applied command carries the authoritative summary.
		const appliedBody = applied.body as { outcome: string; conversation: ConversationSummary };
		expect(appliedBody.outcome).toBe("applied");
		expect(appliedBody.conversation.revision).toBe(chatA.revision + 1);

		// Chat A moved; Chat B's selection is untouched even though both
		// previously selected the same Default preset.
		const afterA = await readSelectedPreset(routes.conversations, chatA.id);
		const afterB = await readSelectedPreset(routes.conversations, chatB.id);
		expect(afterA?.id).toBe(storyId);
		expect(afterA?.name).toBe("Story");
		expect(afterB?.id).toBe(1);
		expect(afterB?.name).toBe("Default");
	});

	test("rejects selecting a preset that is not in the library", async () => {
		const routes = createRoutes(database);
		const conversation = createChat(database);
		const applied = await selectPreset(routes.conversations, conversation.id, conversation.revision, 424242);
		expect(applied.status).toBe(422);
		// SAFETY: the invalid outcome carries a reason string.
		expect(applied.body).toMatchObject({ outcome: "invalid" });
	});
});
