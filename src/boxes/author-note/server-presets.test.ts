import { openObservedDatabase } from "../../server/test-fixtures/conversation";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
	addBlock,
	appliedId,
	createRoutes,
	exportPreset,
	importPreset,
	readOperation,
} from "../../server/contract/prompt-preset-test-fixtures";

let database: Database;
beforeEach(() => {
	database = openObservedDatabase();
});
afterEach(() => database.close());

test("Add Author Note Block preserves the recipe and inserts after its last history slot", async () => {
	const { library } = createRoutes(database);
	const id = appliedId(
		await importPreset(library, {
			name: "Older recipe",
			slots: [
				{ reference: "history", enabled: true },
				{ reference: "model-identity", enabled: true, role: "assistant" },
				{ reference: "history", enabled: false },
				{ reference: "model-post-history-instruction", enabled: true, role: "user" },
			],
		}),
	);
	expect((await exportPreset(library, id)).slots).toHaveLength(4);
	await readOperation(addBlock(database, id, "box:author-note"));
	const duplicate = await addBlock(database, id, "box:author-note");
	expect(await duplicate.json()).toEqual({ outcome: "invalid", reason: "A Prompt Preset may contain at most one Author Note block." });
	expect(await exportPreset(library, id)).toEqual({
		name: "Older recipe",
		slots: [
			{ reference: "history", enabled: true },
			{ reference: "model-identity", enabled: true, role: "assistant" },
			{ reference: "history", enabled: false },
			{ reference: "box:author-note", enabled: true, role: "system", content: "" },
			{ reference: "model-post-history-instruction", enabled: true, role: "user" },
		],
	});
});

test("Add Author Note Block appends when the recipe has no history", async () => {
	const { library } = createRoutes(database);
	const id = appliedId(
		await importPreset(library, { name: "No history", slots: [{ reference: "model-identity", enabled: false, role: "user" }] }),
	);
	await readOperation(addBlock(database, id, "box:author-note"));
	expect((await exportPreset(library, id)).slots).toEqual([
		{ reference: "model-identity", enabled: false, role: "user" },
		{ reference: "box:author-note", enabled: true, role: "system", content: "" },
	]);
});
