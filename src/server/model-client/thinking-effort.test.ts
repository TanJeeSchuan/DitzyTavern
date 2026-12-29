import { expect, test } from "bun:test";
import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { THINKING_EFFORTS, type ThinkingEffort } from "../../shared/contract/generation-settings";
import type { GenerationJsonObject } from "../../shared/contract/json-value";
import { sseReply } from "../contract/prompt-preset-test-fixtures";
import { collectModelClientGeneration, createModelClient } from ".";

type Adapter = "deepseek" | "openrouter" | "openai-compatible";

/** The fields one request carries thinking effort in. */
const effortFields = async (adapter: Adapter, thinkingEffort: ThinkingEffort, requestOverrides: GenerationJsonObject = {}) => {
	let body: GenerationJsonObject = {};
	const client = createModelClient({
		profile: {
			...blankConnectionProfileDraft,
			id: 1,
			providerId: 1,
			displayName: adapter,
			requestUrl: "http://127.0.0.1:43127/v1/",
			adapter,
			discoveryCatalog: [],
			textOnlyModels: [],
			credentialState: "none",
			headers: [],
		},
		secrets: null,
		fetch: async (_input, init) => {
			body = JSON.parse(String(init?.body));
			return sseReply([{ content: "OK" }]);
		},
	});
	await collectModelClientGeneration(client, {
		promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Answer." }], warnings: [], images: [] },
		modelId: "deepseek-flash",
		generationSettings: {
			temperature: null,
			topP: null,
			frequencyPenalty: null,
			presencePenalty: null,
			thinkingEffort,
			contextLimit: 100,
			responseBudget: 42,
			requestOverrides,
		},
	});
	return Object.fromEntries(Object.entries(body).filter(([key]) => /reason|think|effort/i.test(key)));
};

test("the provider default sends no thinking field through any adapter", async () => {
	for (const adapter of ["deepseek", "openrouter", "openai-compatible"] as const) expect(await effortFields(adapter, null)).toEqual({});
});

test("each level is sent as the adapter's own parameter", async () => {
	for (const effort of THINKING_EFFORTS) {
		expect(await effortFields("openai-compatible", effort)).toEqual({ reasoning_effort: effort });
		expect(await effortFields("openrouter", effort)).toEqual({ reasoning: { effort } });
	}
	expect(await effortFields("deepseek", "low")).toEqual({ reasoning_effort: "low" });
	expect(await effortFields("deepseek", "medium")).toEqual({ reasoning_effort: "high" });
	expect(await effortFields("deepseek", "high")).toEqual({ reasoning_effort: "high" });
});

test("a Request Override reaches the provider as written", async () => {
	expect(await effortFields("openai-compatible", null, { reasoning_effort: "xhigh" })).toEqual({ reasoning_effort: "xhigh" });
	expect(await effortFields("openrouter", null, { reasoning: { max_tokens: 2000 } })).toEqual({ reasoning: { max_tokens: 2000 } });
	expect(await effortFields("deepseek", null, { thinking: { type: "disabled" } })).toEqual({ thinking: { type: "disabled" } });
});
