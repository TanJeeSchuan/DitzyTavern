import { createFakeModelClient } from "../test-fixtures/model-client";
import { describe, expect, test } from "bun:test";
import { collectModelClientGeneration, ModelClientGenerationError } from ".";
import type { PromptPlan } from "../prompt-compiler";

const plan: PromptPlan = {
	blocks: [
		{
			kind: "system-instruction",
			role: "system",
			content: "Keep this plan opaque to the transport.",
		},
	],
	warnings: [],
	images: [],
};

const testGenerationSettings = {
	temperature: null,
	topP: null,
	frequencyPenalty: null,
	presencePenalty: null,
	thinkingEffort: null,
	contextLimit: 100,
	responseBudget: 16,
	requestOverrides: {},
};

describe("Model Client seam", () => {
	test("collects visible content, separate reasoning, usage, and length metadata", async () => {
		const client = createFakeModelClient(() => [
			{ type: "reasoning", text: "First think. " },
			{ type: "content", text: "Visible " },
			{ type: "usage", usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } },
			{ type: "content", text: "answer." },
			{ type: "finished", finishReason: "length" },
		]);

		await expect(
			collectModelClientGeneration(client, {
				promptPlan: plan,
				modelId: "test-model",
				generationSettings: testGenerationSettings,
			}),
		).resolves.toEqual({
			content: "Visible answer.",
			reasoning: "First think. ",
			usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
			finishReason: "length",
		});
	});

	test("turns normalized failed outcomes into typed generation errors", async () => {
		const client = createFakeModelClient(() => [{ type: "failed", kind: "inactivity", message: "The stream became inactive." }]);

		const result = collectModelClientGeneration(client, {
			promptPlan: plan,
			modelId: "test-model",
			generationSettings: testGenerationSettings,
		});
		await expect(result).rejects.toBeInstanceOf(ModelClientGenerationError);
		await expect(result).rejects.toMatchObject({ kind: "inactivity", message: "The stream became inactive." });
	});
});
