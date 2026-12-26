import { openObservedDatabase } from "../test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createConversationRoutes } from "./conversation";
import { createPromptPresetRoutes } from "./prompt-preset-routes";
import {
	addInstruction,
	appliedId,
	captureMessages,
	createChat,
	duplicateBlock,
	readConversation,
	moveBlock,
	readOperation,
	readPreset,
	readStoredRecipe,
	removeBlock,
	saveInstructionContent,
	slotOf,
	runPresetCommand,
	selectPreset,
	toggleBlock,
	withProfile,
} from "./prompt-preset-test-fixtures";

// @approved
//  Authored instruction coverage through the public routes and captured
// Generation requests: recipe operations on authored instruction blocks,
// and the shared-and-copied recipe lifecycle. The authored instruction
// macro language and its warnings live in the instruction macros suite.
describe("Prompt Preset authored instructions", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
	});
	afterEach(() => database.close());

	test("add, save, move, toggle, duplicate and remove work for authored instruction blocks", async () => {
		const conversation = createChat(database);
		const preset = await readPreset(createConversationRoutes(database), conversation.id);

		await readOperation(addInstruction(database, preset.id));
		const added = readStoredRecipe(database, preset.id);
		const instruction = added.slots.at(-1);
		expect(instruction).toEqual({
			id: expect.any(Number),
			reference: "instruction",
			enabled: true,
			role: "system",
			name: "Instruction",
			content: "",
		});

		// The one block-level save persists name, text, and role together.
		await readOperation(
			saveInstructionContent(
				database,
				preset.id,
				// SAFETY: the occurrence above exists in the authoritative stored recipe.
				(instruction as { id: number }).id,
				{ name: "Tone", content: "Write like {{self}}.", role: "assistant" },
			),
		);
		const saved = readStoredRecipe(database, preset.id);
		const savedSlot = slotOf(saved, "instruction");
		expect(savedSlot).toEqual({
			id: expect.any(Number),
			reference: "instruction",
			enabled: true,
			role: "assistant",
			name: "Tone",
			content: "Write like {{self}}.",
		});

		// Instruction blocks participate in the same ordered recipe operations.
		// Move it to the front, then duplicate it while both copies are enabled.
		await readOperation(moveBlock(database, preset.id, savedSlot.id, 1));
		const moved = readStoredRecipe(database, preset.id);
		expect(moved.slots[0]?.reference).toBe("instruction");
		await readOperation(duplicateBlock(database, preset.id, savedSlot.id));
		const duplicated = readStoredRecipe(database, preset.id);
		expect(duplicated.slots.filter((slot) => slot.reference === "instruction")).toHaveLength(2);

		// disabling one occurrence leaves the other enabled and in place.
		await readOperation(toggleBlock(database, preset.id, savedSlot.id, false));
		const toggled = readStoredRecipe(database, preset.id);
		expect(slotOf(toggled, "instruction").enabled).toBe(false);

		// A deliberate duplicate is independently editable: saving the second
		// copy's text and role leaves the disabled original untouched.
		const copy = slotOf(toggled, "instruction", 1);
		await readOperation(saveInstructionContent(database, preset.id, copy.id, { name: "Copy", content: "Independent text.", role: "user" }));
		const copySaved = readStoredRecipe(database, preset.id);
		const copies = copySaved.slots.filter((slot) => slot.reference === "instruction");
		expect(copies[0]).toEqual({
			id: expect.any(Number),
			reference: "instruction",
			enabled: false,
			role: "assistant",
			name: "Tone",
			content: "Write like {{self}}.",
		});
		expect(copies[1]).toEqual({
			id: expect.any(Number),
			reference: "instruction",
			enabled: true,
			role: "user",
			name: "Copy",
			content: "Independent text.",
		});

		// Removing one occurrence leaves the other exactly where it was.
		await readOperation(removeBlock(database, preset.id, copies[0]!.id));
		const removed = readStoredRecipe(database, preset.id);
		expect(removed.slots.filter((slot) => slot.reference === "instruction")).toEqual([copies[1]!]);
	});

	test("refuses a text save on a referenced occurrence", async () => {
		const conversation = createChat(database);
		const preset = await readPreset(createConversationRoutes(database), conversation.id);
		const identity = slotOf(preset, "human-identity");

		const response = await saveInstructionContent(database, preset.id, identity.id, {
			name: "Nope",
			content: "Nope",
			role: "system",
		});
		expect(response.status).toBe(422);
		// SAFETY: the route's typed invalid outcome.
		const outcome = (await response.json()) as { outcome: string; reason: string };
		expect(outcome.outcome).toBe("invalid");
		expect(outcome.reason).toContain("instruction");
	});
	test("shared authored text reaches every selecting Chat while a duplicated preset stays independent", async () => {
		const first = createChat(database);
		const second = createChat(database);
		const third = createChat(database);
		withProfile(database);
		const app = createConversationRoutes(database);
		const preset = await readPreset(app, first.id);

		// The third Chat uses an independent copy of the shared preset.
		const duplicated = await runPresetCommand(createPromptPresetRoutes(database), {
			type: "duplicate",
			presetId: preset.id,
			expectedRevision: 1,
			name: "Copy",
		});
		expect(duplicated.status).toBe(200);
		const copyId = appliedId(duplicated);
		expect((await selectPreset(app, third.id, third.revision, copyId)).status).toBe(200);
		const selected = await readConversation(app, third.id);

		for (const [id, content] of [
			[preset.id, "Write like {{self}}."],
			[copyId, "Only the copy has this."],
		] as const) {
			await readOperation(addInstruction(database, id));
			const instruction = readStoredRecipe(database, id).slots.at(-1);
			if (instruction === undefined) throw new Error("The instruction was not added.");
			await readOperation(saveInstructionContent(database, id, instruction.id, { name: "Tone", content, role: "assistant" }));
		}

		for (const chat of [first, second]) {
			const messages = await captureMessages(database, chat.id, chat.revision);
			expect(messages).toContainEqual({ role: "assistant", content: "Write like Writer." });
			expect(messages.some((message) => message.content === "Only the copy has this.")).toBe(false);
		}
		const copy = await captureMessages(database, third.id, selected.revision);
		expect(copy).toContainEqual({ role: "assistant", content: "Only the copy has this." });
		expect(copy.some((message) => message.content.startsWith("Write like"))).toBe(false);
	});
});
