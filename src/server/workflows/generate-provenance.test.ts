import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { createFakeModelClient } from "../test-fixtures/model-client";
import { DEFAULT_CONVERSATION_GENERATION_SETTINGS, executeConversationCommand, readConversationGenerationSettings } from "../conversation";
import { GenerationCoordinator } from "../application/generation-coordinator";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openObservedDatabase, pairChat, participantSeed, requireSnapshot } from "../test-fixtures/conversation";
import { projectModelClientGenerationSettings, type ModelClientGenerationInput } from "../model-client";
import { createConnectionSettingsModule } from "../connection-settings";
import { runGenerationLifecycle } from ".";
import { generateTerminalTailFixture } from "./test-fixtures";
import { createGenerationPreviewAsync } from "./generation-preview";

describe("Generation capture and provenance", () => {
	let database: Database;
	let conversationId: number;

	beforeEach(() => {
		database = openObservedDatabase();
		conversationId = pairChat(database, "Generating Chat", {
			participants: [participantSeed("Writer"), participantSeed("Maren Voss", { openings: ["The lamp turns above you."] })],
		}).id;
	});

	afterEach(() => {
		database.close();
	});

	test("captures effective settings and safe Profile provenance before a streamed request", async () => {
		const key = new Uint8Array(32).fill(19);
		const settingsModule = createConnectionSettingsModule(database, { masterKey: key });
		const profile = {
			...blankConnectionProfileDraft,
			displayName: "DeepSeek",
			requestUrl: "https://api.deepseek.com/",
			modelsUrl: "https://api.deepseek.com/models",
			adapter: "deepseek" as const,
			pinnedModels: ["custom-before-discovery"],
		};
		const created = settingsModule.createProfile({
			expectedRevision: 0,
			profile,
			credential: "credential-never-stored-in-provenance",
		});
		const configuredConversation = executeConversationCommand(database, {
			conversationId,
			expectedRevision: 0,
			action: {
				type: "update-generation-settings",
				settings: {
					...DEFAULT_CONVERSATION_GENERATION_SETTINGS,
					modelId: "custom-before-discovery",
					temperature: 0.4,
					contextLimit: 8192,
					responseBudget: 128,
					requestOverrides: {
						"chat-completions": { response_format: { type: "text" } },
						responses: {},
						"anthropic-messages": {},
					},
				},
			},
		});
		const profileId = created.profiles[0]!.id;
		executeConversationCommand(database, {
			conversationId,
			expectedRevision: configuredConversation.revision,
			action: { type: "set-generation-model", connectionProfileId: profileId, modelId: "custom-before-discovery" },
		});

		const release = Promise.withResolvers<void>();
		let receivedInput: { modelId?: string; generationSettings?: unknown } | undefined;
		const generation = generateTerminalTailFixture(database, {
			connection: new GenerationCoordinator(database, { masterKey: key }).resolveTransport(
				readConversationGenerationSettings(database, conversationId)?.connectionProfileId ?? null,
			).connection,
			conversationId,
			connectionSettings: { masterKey: key },
			modelClient: {
				async *generate(input) {
					receivedInput = input;
					await release.promise;
					yield { type: "content", text: "Streamed response." };
					yield { type: "finished", finishReason: "stop" };
				},
			},
		});

		// A Profile edit during transport is authoritative for the next
		// Generation, never for the already captured one.
		settingsModule.applyProfile({
			expectedRevision: created.revision,
			profileId,
			profile: { ...profile, displayName: "Edited after start" },
		});
		release.resolve();
		await generation;
		expect(receivedInput?.modelId).toBe("custom-before-discovery");
		expect(receivedInput?.generationSettings).toMatchObject({
			responseBudget: 128,
			contextLimit: 8192,
		});
		const variant = requireSnapshot(database, conversationId).messages.at(-1)?.variants.at(-1);
		const provenance = variant?.data.find((entry) => entry.namespace === "generation" && entry.key === "provenance");
		if (provenance === undefined) throw new Error("Generation provenance missing.");
		// SAFETY: the provenance value was written by the workflow immediately
		// above and this test reads only its safe identity and settings fields.
		const parsed = JSON.parse(provenance.value) as {
			connectionProfileId: number;
			connectionSettingsRevision: number;
			modelBackend: string;
			adapter: string;
			modelId: string;
			generationSettings: { responseBudget: number };
		};
		expect(parsed).toMatchObject({
			connectionProfileId: profileId,
			connectionSettingsRevision: created.revision,
			modelBackend: "ai-sdk",
			adapter: "deepseek",
			modelId: "custom-before-discovery",
			generationSettings: { responseBudget: 128 },
		});
		expect(provenance.value).not.toContain("credential-never-stored-in-provenance");
		expect(provenance.value).not.toContain("api.deepseek.com");
	});

	test("supplies only the active API Format's Request Overrides and matches the inspected effective settings", async () => {
		const key = new Uint8Array(32).fill(23);
		const settingsModule = createConnectionSettingsModule(database, { masterKey: key });
		const created = settingsModule.createProfile({
			expectedRevision: 0,
			profile: {
				...blankConnectionProfileDraft,
				displayName: "Chat Completions",
				requestUrl: "https://api.example.invalid/v1/",
				modelsUrl: "https://api.example.invalid/models",
				adapter: "deepseek" as const,
				timeoutMs: null,
			},
		});
		const configuredConversation = executeConversationCommand(database, {
			conversationId,
			expectedRevision: 0,
			action: {
				type: "update-generation-settings",
				settings: {
					...DEFAULT_CONVERSATION_GENERATION_SETTINGS,
					modelId: "override-model",
					temperature: 0.25,
					contextLimit: 8192,
					responseBudget: 128,
					requestOverrides: {
						"chat-completions": { logit_bias: { "50256": -100 } },
						responses: { metadata: { workspace: "responses-only" } },
						"anthropic-messages": { metadata: { workspace: "anthropic-only" } },
					},
				},
			},
		});
		executeConversationCommand(database, {
			conversationId,
			expectedRevision: configuredConversation.revision,
			action: {
				type: "set-generation-model",
				connectionProfileId: created.profiles[0]!.id,
				modelId: "override-model",
			},
		});

		const preview = await createGenerationPreviewAsync(database, {
			connection: new GenerationCoordinator(database, { masterKey: key }).resolveTransport(
				readConversationGenerationSettings(database, conversationId)?.connectionProfileId ?? null,
			).connection,
			conversationId,
			target: { kind: "send", content: "Send with narrowed overrides." },
			connectionSettings: { masterKey: key },
		});
		if (preview.capture.preparation.target.kind !== "send") throw new Error("Expected a Send preview.");
		const effectiveSettings = preview.capture.plan.effectiveSettings;

		let receivedSettings: ModelClientGenerationInput["generationSettings"] | undefined;
		await runGenerationLifecycle(database, {
			connection: new GenerationCoordinator(database, { masterKey: key }).resolveTransport(
				readConversationGenerationSettings(database, conversationId)?.connectionProfileId ?? null,
			).connection,
			conversationId,
			expectedRevision: 2,
			target: { kind: "send", content: "Send with narrowed overrides." },
			connectionSettings: { masterKey: key },
			modelClient: createFakeModelClient((input) => {
				receivedSettings = input.generationSettings;
				return "Narrowed overrides output.";
			}),
		});

		// Only the active API Format namespace reaches the Model Client input;
		// the inactive namespaces stay editable and are never transmitted.
		if (receivedSettings === undefined) throw new Error("Expected the Model Client input.");
		expect(receivedSettings.requestOverrides).toEqual({ logit_bias: { "50256": -100 } });
		// Preview and execution produce equivalent settings from the same
		// captured inputs.
		expect(projectModelClientGenerationSettings(effectiveSettings)).toEqual(receivedSettings);

		const message = requireSnapshot(database, conversationId).messages.at(-1);
		const variant = message?.variants[0];
		if (message === undefined || variant === undefined) throw new Error("Variant missing.");
		const provenance = variant.data.find((entry) => entry.namespace === "generation" && entry.key === "provenance");
		if (provenance === undefined) throw new Error("Generation provenance missing.");
		// SAFETY: the provenance value was written by the workflow immediately
		// above and this test reads only its retained settings projection.
		const parsed = JSON.parse(provenance.value) as {
			generationSettings: { continuationStrategy: string | null };
		};
		// A Tail attempt records no applicable Continuation strategy operand.
		expect(parsed.generationSettings.continuationStrategy).toBeNull();
		// Provenance is a positive allow-list: no Request Overrides namespace is
		// retained at all.
		expect(provenance.value).not.toContain("responses-only");
		expect(provenance.value).not.toContain("anthropic-only");
		expect(provenance.value).not.toContain("logit_bias");
	});

	test("stores independent safe settings provenance for sibling Variants", async () => {
		executeConversationCommand(database, {
			conversationId,
			expectedRevision: 0,
			action: {
				type: "update-generation-settings",
				settings: { ...DEFAULT_CONVERSATION_GENERATION_SETTINGS, modelId: "first-model", contextLimit: 4096, responseBudget: 64 },
			},
		});
		const first = await generateTerminalTailFixture(database, {
			connection: null,
			conversationId,
			modelClient: createFakeModelClient(() => "first generation"),
		});
		const targetId = first.messages.at(-1)?.id;
		if (targetId === undefined) throw new Error("Expected a generated Message.");
		executeConversationCommand(database, {
			conversationId,
			expectedRevision: first.revision,
			action: {
				type: "update-generation-settings",
				settings: { ...DEFAULT_CONVERSATION_GENERATION_SETTINGS, modelId: "second-model", contextLimit: 2048, responseBudget: 128 },
			},
		});
		await runGenerationLifecycle(database, {
			connection: null,
			conversationId,
			target: { kind: "sibling", messageId: targetId },
			modelClient: createFakeModelClient(() => "sibling generation"),
		});
		const target = requireSnapshot(database, conversationId).messages.find((message) => message.id === targetId);
		if (target === undefined) throw new Error("Target Message disappeared.");
		const provenance = target.variants.map((variant) => {
			const entry = variant.data.find((item) => item.key === "provenance");
			if (entry === undefined) throw new Error("Sibling provenance missing.");
			// SAFETY: both entries were written by the generation workflow and this
			// test reads only the captured model id.
			return (JSON.parse(entry.value) as { modelId: string }).modelId;
		});
		expect(provenance).toEqual(["first-model", "second-model"]);
	});
});
