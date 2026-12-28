import { readTestConversationSnapshot, shortReplyPrompt, pairChat, acceptTestGeneration } from "../test-fixtures/conversation";
import { resolveConversationGeneration, readActiveGenerationDetails, readVariantDetails } from "../conversation";
import { openObservedDatabase } from "../test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { cleanupRetainedGenerationInspections, GENERATION_REPLAY_RETENTION_MS } from "../conversation";
import { createConversationRoutes } from "./conversation";

const prompt = shortReplyPrompt({ scenario: "A quiet room." });

describe("Generation detail transport", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
	});
	afterEach(() => database.close());

	test("exposes exact active inspection and only compact safe terminal provenance", () => {
		const conversation = pairChat(database, "Details Chat", { prompt });
		const module = database;
		const accepted = acceptTestGeneration(
			module,
			conversation,
			{ kind: "send", expectedRevision: conversation.revision, content: "Guide the scene." },
			{
				timestamp: "2026-08-27T10:00:00Z",
				promptPlan: {
					blocks: [
						{
							kind: "history",
							speakerName: "Writer",
							content: "Guide the scene.",
							role: "human",
						},
					],
					warnings: [],
					images: [],
				},
				promptInspection: {
					tokenEstimate: 19,
					responseBudget: 64,
					safetyAllowance: 5,
					contextLimit: 128,
					totalRequiredTokens: 88,
					omittedContext: [{ speakerName: "Older", content: "Omitted." }],
				},
				provenance: {
					namespace: "generation",
					key: "provenance",
					value: JSON.stringify({
						connectionProfileId: 3,
						connectionSettingsRevision: 4,
						modelBackend: "ai-sdk",
						adapter: "deepseek",
						modelId: "details-model",
						generationSettings: {
							temperature: 0.2,
							topP: null,
							frequencyPenalty: null,
							presencePenalty: null,
							contextLimit: 128,
							responseBudget: 64,
							safetyAllowance: 5,
							siblingGenerationLimit: null,
							continuationStrategy: null,
							continuationInstruction: null,
							continuationPrefillSuffix: null,
							repeatedImagePlacement: "last",
							thinkingEffort: null,
							requestOverrides: { credential: "credential-do-not-expose" },
						},
						usage: null,
						finishReason: null,
						status: null,
						interruptionCause: null,
					}),
				},
			},
		);
		const app = createConversationRoutes(database);

		return app
			.handle(new Request(`http://localhost/api/conversations/${conversation.id}/generations/${accepted.generationId}/inspection`))
			.then(async (inspection) => {
				expect(inspection.status).toBe(200);
				const body = await inspection.text();
				expect(body).toContain('"modelId":"fixture-model"');
				expect(body).toContain('"tokenEstimate":19');
				expect(body).toContain("Omitted.");
				expect(body).not.toContain("credential-do-not-expose");

				database.run("UPDATE active_generation SET box_traces_json = ? WHERE id = ?", ["[]", accepted.generationId]);
				const corruptInspection = await app.handle(
					new Request(`http://localhost/api/conversations/${conversation.id}/generations/${accepted.generationId}/inspection`),
				);
				expect(corruptInspection.status).toBe(422);
				expect(await corruptInspection.json()).toEqual({ outcome: "invalid", reason: "Persisted Box traces do not match their schema." });
				database.run("UPDATE active_generation SET box_traces_json = ? WHERE id = ?", ["{}", accepted.generationId]);

				resolveConversationGeneration(module, {
					conversationId: conversation.id,
					generationId: accepted.generationId,
					timestamp: "2026-08-27T10:00:01Z",
					content: "The scene shifts.",
					data: [
						{ namespace: "generation", key: "outcome", value: "length-limited" },
						{ namespace: "generation", key: "finish", value: JSON.stringify({ reason: "length", raw: "raw-provider-body-do-not-expose" }) },
						{ namespace: "generation", key: "usage", value: JSON.stringify({ inputTokens: 10, outputTokens: 4, totalTokens: 14 }) },
					],
				});
				const terminalInspection = await app.handle(
					new Request(`http://localhost/api/conversations/${conversation.id}/generations/${accepted.generationId}/inspection`),
				);
				expect(terminalInspection.status).toBe(200);
				const terminalInspectionBody = await terminalInspection.text();
				expect(terminalInspectionBody).toContain('"status":"length-limited"');
				expect(terminalInspectionBody).toContain("Guide the scene.");
				expect(terminalInspectionBody).toContain("Omitted.");
				expect(terminalInspectionBody).not.toContain("credential-do-not-expose");
				const message = readTestConversationSnapshot(module, conversation.id)?.messages.at(-1);
				const variant = message?.variants.at(-1);
				if (variant === undefined || message === undefined) throw new Error("Variant missing.");
				const details = await app.handle(
					new Request(`http://localhost/api/conversations/${conversation.id}/messages/${message.id}/variants/${variant.id}/details`),
				);
				expect(details.status).toBe(200);
				const detailsBody = await details.text();
				expect(detailsBody).toContain('"connectionProfileId":3');
				expect(detailsBody).toContain('"connectionSettingsRevision":4');
				expect(detailsBody).toContain('"modelBackend":"ai-sdk"');
				expect(detailsBody).toContain('"adapter":"deepseek"');
				expect(detailsBody).toContain('"modelId":"details-model"');
				expect(detailsBody).toContain('"responseBudget":64');
				expect(detailsBody).toContain('"status":"length-limited"');
				expect(detailsBody).toContain('"finishReason":"length"');
				expect(detailsBody).toContain('"interruptionCause":null');
				expect(detailsBody).toContain('"inputTokens":10');
				expect(detailsBody).not.toContain("credential-do-not-expose");
				expect(detailsBody).not.toContain("requestOverrides");
				expect(detailsBody).not.toContain("raw-provider-body-do-not-expose");

				cleanupRetainedGenerationInspections(database, new Date(Date.now() + GENERATION_REPLAY_RETENTION_MS + 1));
				expect(readActiveGenerationDetails(module, conversation.id, accepted.generationId)).toBeUndefined();
				const expiredInspection = await app.handle(
					new Request(`http://localhost/api/conversations/${conversation.id}/generations/${accepted.generationId}/inspection`),
				);
				expect(expiredInspection.status).toBe(404);
				expect(readVariantDetails(module, conversation.id, message.id, variant.id)?.provenance?.status).toBe("length-limited");

				const detailsUrl = `http://localhost/api/conversations/${conversation.id}/messages/${message.id}/variants`;
				database.run(
					"INSERT INTO message_variant_data (message_variant_id, namespace, key, value) VALUES (?, 'lore-activation', 'record', '{}')",
					[variant.id],
				);
				const corruptDetails = await app.handle(new Request(`${detailsUrl}/${variant.id}/details`));
				expect(corruptDetails.status).toBe(422);
				expect(await corruptDetails.json()).toEqual({
					outcome: "invalid",
					reason: "Persisted Lore Activation Record does not match the canonical schema.",
				});
				const missingDetails = await app.handle(new Request(`${detailsUrl}/${variant.id + 1}/details`));
				expect(missingDetails.status).toBe(404);
				expect(await missingDetails.json()).toEqual({ outcome: "not-found" });
			});
	});
});
