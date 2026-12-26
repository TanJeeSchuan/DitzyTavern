import { openObservedDatabase } from "../test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createConnectionSettingsModule } from "../connection-settings";
import { createConversationRoutes } from "./conversation";
import {
	completeGeneration,
	createChat,
	createRoutes,
	gatedProvider,
	key,
	moveBlock,
	profile,
	readConversation,
	readOperation,
	readPreset,
	readSelectedPreset,
	runPresetCommand,
	appliedId,
	selectPreset,
	slotOf,
	startGeneration,
} from "./prompt-preset-test-fixtures";

const readActiveInspection = async (
	app: ReturnType<typeof createConversationRoutes>,
	conversationId: number,
	generationId: number,
): Promise<{ kind: string }[]> => {
	const inspected = await app.handle(
		new Request(`http://localhost/api/conversations/${conversationId}/generations/${generationId}/inspection`),
	);
	expect(inspected.status).toBe(200);
	// @approved
	//  SAFETY: the route's response schema is the active inspection payload.
	const inspection = (await inspected.json()) as {
		promptPlan: { blocks: { kind: string }[] };
	};
	return inspection.promptPlan.blocks;
};

const phoneItem =
	'Write each text on its own line as <sms from="Maren" to="Writer">message</sms>, with the sender in from and the recipient in to. Narrate around a text; never restate it in the prose.\nWriter has a phone and can text Maren.';

// @approved
//  Generation capture coverage: an Active Generation keeps the Prompt Plan
// it captured, whatever the shared recipe or the Conversation selection does
// while the attempt streams, and later attempts compile the latest saved
// state.
describe("Prompt Preset selection around an Active Generation", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
	});
	afterEach(() => database.close());

	test("edits and selection changes preserve the active Prompt Plan and the next Generation uses the new preset", async () => {
		const routes = createRoutes(database);
		const conversation = createChat(database);
		createConnectionSettingsModule(database, { masterKey: key }).createProfile({
			expectedRevision: 0,
			profile,
			credential: "preset-secret",
		});
		const copyId = appliedId(
			await runPresetCommand(routes.library, {
				type: "duplicate",
				presetId: 1,
				expectedRevision: 1,
				name: "Copy of Default",
			}),
		);
		database.exec(`UPDATE prompt_preset_block SET enabled = 0 WHERE preset_id = ${copyId} AND reference = 'model-example-dialogue'`);
		const gate = gatedProvider();
		const app = createConversationRoutes(database, { masterKey: key, fetch: gate.fetch });

		const firstGenerationId = await startGeneration(app, conversation.id, conversation.revision, gate);
		const firstSubscription = await app.handle(
			new Request(`http://localhost/api/conversations/${conversation.id}/generations/${firstGenerationId}/events`),
		);
		const firstBody = firstSubscription.text();

		const preset = await readPreset(app, conversation.id);
		const postHistory = slotOf(preset, "model-post-history-instruction");
		if (postHistory === undefined) throw new Error("Missing Post-History Instruction.");
		await readOperation(moveBlock(database, preset.id, postHistory.id, 1));

		// While that attempt runs, the Chat switches to the copy: the switch
		// commits durably even with an Active Generation present.
		const summary = await readConversation(app, conversation.id);
		const switched = await selectPreset(app, conversation.id, summary.revision, copyId);
		expect(switched.status).toBe(200);
		const switchedRead = await readSelectedPreset(app, conversation.id);
		expect(switchedRead?.id).toBe(copyId);

		expect((await readActiveInspection(app, conversation.id, firstGenerationId)).map((block) => block.kind)).toEqual([
			"system-instruction",
			"identity",
			"identity",
			"scenario",
			"example-dialogue",
			"history",
			"box:phone",
			"box:world-clock",
			"post-history-instruction",
		]);
		gate.release();
		await firstBody;

		// Later attempts use the new valid selection: the copy's stored recipe
		// is missing the Example Dialogue block the test disabled.
		const afterGeneration = await readConversation(app, conversation.id);
		const secondGenerationId = await startGeneration(app, conversation.id, afterGeneration.revision, gate, 2);
		gate.release();
		await completeGeneration(app, conversation.id, secondGenerationId);
		expect(gate.requests[1]?.messages).toEqual([
			{ role: "system", content: "Answer briefly." },
			{ role: "user", content: "I write as Writer opposite Maren." },
			{ role: "assistant", content: "I am Maren." },
			{ role: "system", content: "A quiet room." },
			// The attempt's own captured history: the first human Message and the
			// model output the first attempt resolved, then the new tail.
			{ role: "user", content: "Set the scene." },
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "Set the scene." },
			{ role: "system", content: phoneItem },
			{ role: "system", content: "8:00 AM | 🗓️ Sunday, June 1, 2025 AD" },
			{ role: "system", content: "Continue." },
		]);
	});

	test("deleting the selected preset during an attempt reassigns atomically and keeps the captured plan", async () => {
		const routes = createRoutes(database);
		const conversation = createChat(database);
		createConnectionSettingsModule(database, { masterKey: key }).createProfile({
			expectedRevision: 0,
			profile,
			credential: "preset-secret",
		});
		// Stand-in recipe difference, exactly like the established transport
		// tests: the copy loses its Example Dialogue slot, so the captured
		// request and the reassigned Default request are distinguishable.
		const copyId = appliedId(
			await runPresetCommand(routes.library, {
				type: "duplicate",
				presetId: 1,
				expectedRevision: 1,
				name: "Copy of Default",
			}),
		);
		database.exec(`UPDATE prompt_preset_block SET enabled = 0 WHERE preset_id = ${copyId} AND reference = 'model-example-dialogue'`);
		await selectPreset(routes.conversations, conversation.id, conversation.revision, copyId);

		const gate = gatedProvider();
		const app = createConversationRoutes(database, { masterKey: key, fetch: gate.fetch });

		const generationId = await startGeneration(app, conversation.id, (await readConversation(app, conversation.id)).revision, gate);
		const subscription = await app.handle(
			new Request(`http://localhost/api/conversations/${conversation.id}/generations/${generationId}/events`),
		);
		const attemptBody = subscription.text();

		// The Active attempt holds the copy's captured plan.
		expect((await readActiveInspection(app, conversation.id, generationId)).map((block) => block.kind)).toEqual([
			"system-instruction",
			"identity",
			"identity",
			"scenario",
			"history",
			"box:phone",
			"box:world-clock",
			"post-history-instruction",
		]);

		// The confirmed deletion reassigns this Chat to Default in the same
		// authoritative operation, while the attempt keeps running.
		const deleted = await runPresetCommand(routes.library, {
			type: "delete",
			presetId: copyId,
			expectedRevision: 0,
			expectedConversationCount: 1,
		});
		expect(deleted.status).toBe(200);
		expect(deleted.body).toEqual({
			outcome: "deleted",
			result: { presetId: copyId, reassignedConversationCount: 1 },
		});
		const reassigned = await readSelectedPreset(app, conversation.id);
		expect(reassigned?.id).toBe(1);
		expect(reassigned?.name).toBe("Default");
		// The Active attempt still reports the plan it captured, untouched.
		expect((await readActiveInspection(app, conversation.id, generationId)).map((block) => block.kind)).toEqual([
			"system-instruction",
			"identity",
			"identity",
			"scenario",
			"history",
			"box:phone",
			"box:world-clock",
			"post-history-instruction",
		]);
		gate.release();
		await attemptBody;

		// The next attempt assembles through Default again.
		const afterGeneration = await readConversation(app, conversation.id);
		const nextGenerationId = await startGeneration(app, conversation.id, afterGeneration.revision, gate, 2);
		gate.release();
		await completeGeneration(app, conversation.id, nextGenerationId);
		expect(gate.requests[1]?.messages.map((message) => message.content)).toEqual([
			"Answer briefly.",
			"I write as Writer opposite Maren.",
			"I am Maren.",
			"A quiet room.",
			// Default again: the Example Dialogue returns, and the resolved first
			// attempt joins the selected history ahead of the new tail.
			"Writer: Hello\nMaren: Hello back",
			"Set the scene.",
			"Done.",
			"Set the scene.",
			phoneItem,
			"8:00 AM | 🗓️ Sunday, June 1, 2025 AD",
			"Continue.",
		]);
	});

	test("an attempt through a blank preset captures the actual empty recipe", async () => {
		const routes = createRoutes(database);
		const conversation = createChat(database);
		createConnectionSettingsModule(database, { masterKey: key }).createProfile({
			expectedRevision: 0,
			profile,
			credential: "preset-secret",
		});
		const blankId = appliedId(await runPresetCommand(routes.library, { type: "create", name: "Blank" }));
		await selectPreset(routes.conversations, conversation.id, conversation.revision, blankId);

		// A recipe without slots reaches the structural request rules with an
		// empty plan: acceptance commits, the captured plan stays empty, and no
		// provider request is assembled. The gate must not wait for a captured
		// request that never happens.
		const gate = gatedProvider();
		const app = createConversationRoutes(database, { masterKey: key, fetch: gate.fetch });
		const generationId = await startGeneration(app, conversation.id, (await readConversation(app, conversation.id)).revision, gate, 0);

		expect(await readActiveInspection(app, conversation.id, generationId)).toEqual([]);

		gate.release();
		await completeGeneration(app, conversation.id, generationId);
		// The zero-block attempt produced no usable output, so the existing
		// zero-output policy removes it; the Chat keeps its valid Default
		// selection for later attempts.
		const settled = await readSelectedPreset(app, conversation.id);
		expect(settled?.id).toBe(blankId);
		expect(gate.requests).toHaveLength(0);
	});
});
