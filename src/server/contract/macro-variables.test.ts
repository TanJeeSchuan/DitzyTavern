import { pairChat, openObservedDatabase } from "../test-fixtures/conversation";
import { executeConversationCommand, readConversationSummary } from "../conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Value } from "@sinclair/typebox/value";
import { createConversationRoutes } from "./conversation";
import { captureModelFetch, completeGeneration, startGeneration, withProfile, key } from "./prompt-preset-test-fixtures";
import { macroVariables, macroVariablesAppliedResponse } from "../../shared/contract/macro-variables";
import type { GenerationJsonObject } from "../../shared/contract/json-value";

const createChat = (database: Database) => pairChat(database, "Variables Chat");

const edit = (app: ReturnType<typeof createConversationRoutes>, conversationId: number, body: GenerationJsonObject) =>
	app.handle(
		new Request(`http://localhost/api/conversations/${conversationId}/macro-variables`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);

describe("Macro Variables transport", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
	});
	afterEach(() => database.close());

	test("reads initial values, records Variant provenance, and masks inherited values on delete", async () => {
		const conversation = createChat(database);
		const app = createConversationRoutes(database);
		let response = await edit(app, conversation.id, {
			expectedRevision: 0,
			promptPresetId: 1,
			position: 0,
			operation: "set",
			name: "mood",
			value: "calm",
		});
		expect(response.status).toBe(200);
		// SAFETY: the route response is validated by its declared macro-variable contract.
		const initial = Value.Decode(macroVariablesAppliedResponse, await response.json());

		const message = executeConversationCommand(database, {
			conversationId: conversation.id,
			expectedRevision: initial.conversation.revision,
			action: {
				type: "create-message",
				timestamp: "2026-09-12T00:00:00.000Z",
				variantContents: ["A direction."],
				authorParticipantId: conversation.cast[0]!.id,
			},
		});

		response = await edit(app, conversation.id, {
			expectedRevision: message.revision,
			promptPresetId: 1,
			position: 1,
			operation: "set",
			name: "mood",
			value: "stormy\nwith rain",
		});
		expect(response.status).toBe(200);
		// SAFETY: the route response is validated by its declared macro-variable contract.
		const changed = Value.Decode(macroVariablesAppliedResponse, await response.json());
		expect(changed.variables.variables).toEqual([
			{
				name: "mood",
				value: "stormy\nwith rain",
				source: {
					type: "variant",
					messageId: 1,
					messagePosition: 1,
					variantId: 1,
					variantPosition: 1,
				},
			},
		]);

		response = await edit(app, conversation.id, {
			expectedRevision: changed.conversation.revision,
			promptPresetId: 1,
			position: 1,
			operation: "delete",
			name: "mood",
		});
		expect(response.status).toBe(200);
		// SAFETY: the route response is validated by its declared macro-variable contract.
		const deleted = Value.Decode(macroVariablesAppliedResponse, await response.json());
		expect(deleted.variables.variables).toEqual([]);
	});

	test("rejects stale edits without changing Macro State", async () => {
		const conversation = createChat(database);
		const app = createConversationRoutes(database);
		const response = await edit(app, conversation.id, {
			expectedRevision: 4,
			promptPresetId: 1,
			position: 0,
			operation: "set",
			name: "ignored",
			value: "value",
		});
		expect(response.status).toBe(409);
		const read = await app.handle(new Request(`http://localhost/api/conversations/${conversation.id}/macro-variables`));
		// SAFETY: the route response is validated by its declared macro-variable contract.
		expect(Value.Decode(macroVariables, await read.json()).variables).toEqual([]);
	});

	test("rejects invalid names and object values without changing Macro State", async () => {
		const conversation = createChat(database);
		const app = createConversationRoutes(database);
		const invalidName = await edit(app, conversation.id, {
			expectedRevision: conversation.revision,
			promptPresetId: 1,
			position: 0,
			operation: "set",
			name: "not valid",
			value: "ignored",
		});
		expect(invalidName.status).toBe(422);
		const invalidValue = await edit(app, conversation.id, {
			expectedRevision: conversation.revision,
			promptPresetId: 1,
			position: 0,
			operation: "set",
			name: "valid",
			value: { nested: true },
		});
		expect(invalidValue.status).toBe(422);

		const read = await app.handle(new Request(`http://localhost/api/conversations/${conversation.id}/macro-variables`));
		expect(Value.Decode(macroVariables, await read.json()).variables).toEqual([]);
		expect(readConversationSummary(database, conversation.id)?.revision).toBe(conversation.revision);
	});

	test("retains scalar and nested-array Macro Value types through storage and reads", async () => {
		const conversation = createChat(database);
		const app = createConversationRoutes(database);
		const response = await edit(app, conversation.id, {
			expectedRevision: conversation.revision,
			promptPresetId: 1,
			position: 0,
			operation: "set",
			name: "typed",
			value: [1, ["two", false, null]],
		});
		expect(response.status).toBe(200);
		const payload = Value.Decode(macroVariablesAppliedResponse, await response.json());
		expect(payload.variables.variables).toEqual([
			{
				name: "typed",
				value: [1, ["two", false, null]],
				source: { type: "initial" },
			},
		]);
	});

	test("feeds an HTTP-edited selected Variant value into the next Generation", async () => {
		const conversation = createChat(database);
		database
			.query("UPDATE participant_prompt SET system_instruction = ? WHERE participant_id = ?")
			.run("mood={{getvar::mood}}", conversation.cast[1]!.id);
		withProfile(database);
		const provider = captureModelFetch();
		const app = createConversationRoutes(database, { masterKey: key, fetch: provider.fetch });

		let response = await edit(app, conversation.id, {
			expectedRevision: conversation.revision,
			promptPresetId: 1,
			position: 0,
			operation: "set",
			name: "mood",
			value: "calm",
		});
		// SAFETY: the route response is validated by its declared macro-variable contract.
		const initial = Value.Decode(macroVariablesAppliedResponse, await response.json());
		const message = executeConversationCommand(database, {
			conversationId: conversation.id,
			expectedRevision: initial.conversation.revision,
			action: {
				type: "create-message",
				timestamp: "2026-09-12T00:00:00.000Z",
				variantContents: ["A direction."],
				authorParticipantId: conversation.cast[0]!.id,
			},
		});
		response = await edit(app, conversation.id, {
			expectedRevision: message.revision,
			promptPresetId: 1,
			position: 1,
			operation: "set",
			name: "mood",
			value: "stormy\nwith rain",
		});
		expect(response.status).toBe(200);
		const changed = Value.Decode(macroVariablesAppliedResponse, await response.json());
		const generationId = await startGeneration(app, conversation.id, changed.conversation.revision);
		await completeGeneration(app, conversation.id, generationId);
		expect((await provider.captured).messages).toContainEqual({
			role: "system",
			content: "mood=stormy\nwith rain",
		});
	});
});
