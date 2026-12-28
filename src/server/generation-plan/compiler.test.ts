import { defaultGenerationSettings } from "../test-fixtures/conversation";
import { emptyPromptChannels } from "../../shared/definition";
import { describe, expect, test } from "bun:test";
import { assertGenerationPlan, compileGenerationPlan, continuationIntentFor, type GenerationPlan } from ".";
import { PromptBudgetExceededError, type CompilePromptDefinition, type PromptContextEntry } from "../prompt-compiler";
import type { CanonicalGenerationSettings } from "../../shared/contract/generation-settings";
import { testMacroAttempt } from "../../shared/test-fixtures/prompt-macros";
import { toMessages } from "../model-client/chat-messages";

// Deterministic Generation Plan Compiler tests (ADR-0032). Every Generation
// intent, the budget outcomes, the active API Format selection for Request
// Overrides, and the secret exclusion of the compiled plan are exercised
// through the one principal planning interface with fixed inputs.

const human: CompilePromptDefinition = {
	name: "Writer",
	prompt: { ...emptyPromptChannels(), identity: "I am Writer." },
	sendAppearanceImages: true,
};

const model: CompilePromptDefinition = {
	name: "Maren",
	prompt: {
		...emptyPromptChannels(),
		systemInstruction: "Keep the reply literary.",
		identity: "I am Maren.",
	},
	sendAppearanceImages: true,
};

const configuredSettings = (overrides: Partial<CanonicalGenerationSettings> = {}): CanonicalGenerationSettings => ({
	...defaultGenerationSettings,
	contextLimit: 100_000,
	responseBudget: 1024,
	continuationInstruction: "Carry the scene forward.",
	repeatedImagePlacement: "last",
	requestOverrides: {
		"chat-completions": { logit_bias: { "50256": -100 } },
		responses: { metadata: { workspace: "responses-only" } },
		"anthropic-messages": { metadata: { workspace: "anthropic-only" } },
	},
	...overrides,
});

const entry = (speakerName: string, content: string, role: PromptContextEntry["role"]): PromptContextEntry => ({
	speakerName,
	content,
	role,
});

// The transcript length is a monotone stand-in for a tokenizer: a longer
// Prompt Plan estimates higher, so budget outcomes stay deterministic.
const transcriptLengthEstimator = (transcript: string) => transcript.length;

// The order the stored Default preset ships with, restated here so the pure
// compiler can be exercised without a database.
const defaultRecipe: Parameters<typeof compileGenerationPlan>[0]["recipe"] = [
	{ reference: "model-system-instruction", enabled: true, role: "system" },
	{ reference: "human-identity", enabled: true, role: "user" },
	{ reference: "model-identity", enabled: true, role: "assistant" },
	{ reference: "model-scenario", enabled: true, role: "system" },
	{ reference: "model-example-dialogue", enabled: true, role: "user" },
	{ reference: "history", enabled: true },
	{ reference: "model-post-history-instruction", enabled: true, role: "system" },
];

const compile = (overrides: Partial<Parameters<typeof compileGenerationPlan>[0]> = {}): GenerationPlan =>
	compileGenerationPlan({
		boxes: {},
		lore: [],
		loreAllowance: 2_048,
		attempt: testMacroAttempt(),
		human,
		model,
		recipe: defaultRecipe,
		context: [entry("Maren", "The lamp turns above you.", "model")],
		settings: configuredSettings(),
		connection: { apiFormat: "chat-completions", systemPlacement: "none" },
		estimator: transcriptLengthEstimator,
		images: { lookup: () => undefined, placement: "last", sendImages: true },
		...overrides,
	});

describe("Generation Plan Compiler", () => {
	test("admits Lore by Always, priority, and stable source order", () => {
		const recipe = [{ reference: "lore", enabled: true, role: "system" }] as const;
		const entries = [
			{ content: "priority", priority: 5, bookOrder: 2, entryOrder: 1 },
			{ content: "always", always: true, priority: -10, bookOrder: 9, entryOrder: 9 },
			{ content: "tie-first", priority: 5, bookOrder: 1, entryOrder: 3 },
			{ content: "tie-second", priority: 5, bookOrder: 1, entryOrder: 4 },
		];
		const plan = compile({
			recipe,
			context: [],
			lore: entries,
			loreAllowance: 2_048,
		});

		expect(plan.promptPlan.blocks).toEqual([
			{
				kind: "lore",
				role: "system",
				content: "always\n\ntie-first\n\ntie-second\n\npriority",
			},
		]);
	});

	test("retains Lore budget admissions and omissions in activation evidence", () => {
		const plan = compile({
			recipe: [{ reference: "lore", enabled: true, role: "system" }],
			lore: [
				{ content: "too-large", bookId: 4, entryId: 8 },
				{ content: "ok", bookId: 4, entryId: 9 },
			],
			loreAllowance: 3,
			estimator: (transcript) => (transcript.split("\u001eCONTENT\u001f")[1] ?? "").length,
			loreActivation: {
				version: 1,
				mode: "keyword-fallback",
				scan: [],
				evidence: [],
				automaticLoreText: "",
				finalLoreText: "",
				manuallyEdited: false,
			},
		});

		expect(plan.promptPlan.blocks).toEqual([{ kind: "lore", role: "system", content: "ok" }]);
		expect(plan.loreActivation?.evidence).toContainEqual({
			budget: {
				allowance: 3,
				candidates: [
					{ bookId: 4, entryId: 8, admitted: false, reason: "oversized" },
					{ bookId: 4, entryId: 9, admitted: true, reason: "admitted" },
				],
			},
		});
	});

	test("measures the complete admitted Lore set instead of summing rounded totals", () => {
		const plan = compile({
			recipe: [{ reference: "lore", enabled: true, role: "system" }],
			context: [],
			lore: [{ content: "a" }, { content: "b" }],
			loreAllowance: 4,
			estimator: (transcript) => {
				const content = transcript.split("\u001eCONTENT\u001f")[1] ?? "";
				return content.length;
			},
		});

		expect(plan.promptPlan.blocks).toEqual([
			{
				kind: "lore",
				role: "system",
				content: "a",
			},
		]);
	});

	test("expands Box items before allowance admission and keeps pinned items outside it", () => {
		const plan = compile({
			recipe: [{ reference: "box:author-note", enabled: true, role: "system", content: "" }],
			context: [],
			boxes: {
				"box:author-note": {
					allowance: 6,
					items: [
						{ text: "pinned", priority: 0, pinned: true },
						{ text: "{{self}}", priority: 2 },
						{ text: "extra", priority: 1 },
					],
				},
			},
			estimator: (transcript) =>
				(transcript.includes("Writer") ? 6 : 0) + (transcript.includes("extra") ? 5 : 0) + (transcript.includes("pinned") ? 6 : 0),
		});
		expect(plan.promptPlan.blocks).toEqual([{ kind: "box:author-note", role: "system", content: "pinned\n\nWriter" }]);
	});

	test("expands identical Box item occurrences independently and only once while budgeting", () => {
		const attempt = testMacroAttempt({ variables: new Map([["count", 0]]) });
		const plan = compile({
			recipe: [
				{ reference: "box:author-note", enabled: true, role: "system", content: "" },
				{ reference: "instruction", enabled: true, role: "system", name: "Counter", content: "{{getvar::count}}" },
			],
			context: [],
			boxes: {
				"box:author-note": {
					items: [
						{ text: "{{setvar::count::10}}", priority: 0, pinned: true },
						{ text: "{{incvar::count}}", priority: 0 },
						{ text: "{{incvar::count}}", priority: 0 },
					],
				},
			},
			attempt,
		});
		expect(plan.promptPlan.blocks[0]?.content).toBe("11\n\n12");
		expect(plan.promptPlan.blocks[1]?.content).toBe("12");
		expect(attempt.state.writes).toHaveLength(3);
	});

	test("lets Prompt Preset order decide which dynamic block wins shared context space", () => {
		const estimate = (transcript: string) => (transcript.includes("lore fact") ? 60 : 0) + (transcript.includes("memory fact") ? 60 : 0);
		const lore = { reference: "lore", enabled: true, role: "system" } as const;
		const memory = { reference: "box:memory", enabled: true, role: "system", content: "" } as const;
		const inOrder = (...recipe: typeof defaultRecipe) =>
			compile({
				recipe,
				context: [],
				lore: [{ content: "lore fact" }],
				loreAllowance: 100,
				boxes: { "box:memory": { allowance: 100, items: [{ text: "memory fact", priority: 0 }] } },
				settings: configuredSettings({ contextLimit: 70, responseBudget: 1, safetyAllowance: 0 }),
				estimator: estimate,
			});
		const loreFirst = inOrder(lore, memory);
		const memoryFirst = inOrder(memory, lore);

		expect(loreFirst.promptPlan.blocks.map((block) => block.kind)).toEqual(["lore"]);
		expect(loreFirst.boxTraces["box:memory"]?.items[0]?.admission).toBe("context-limit");
		expect(memoryFirst.promptPlan.blocks.map((block) => block.kind)).toEqual(["box:memory"]);
		expect(memoryFirst.loreActivation).toBeNull();
	});

	test("budgets Lore against the protected history before trimming older history", () => {
		const recipe = [
			{ reference: "lore", enabled: true, role: "system" },
			{ reference: "history", enabled: true },
		] as const;
		const plan = compile({
			recipe,
			context: [entry("Maren", "old", "model"), entry("Writer", "latest", "human")],
			lore: [{ content: "fact" }],
			loreAllowance: 2_048,
			settings: configuredSettings({ contextLimit: 180, responseBudget: 1, safetyAllowance: 0 }),
			estimator: (transcript) => transcript.length,
		});

		expect(plan.budget.fits).toBe(true);
		expect(plan.omittedContext).toEqual([entry("Maren", "old", "model")]);
		expect(plan.promptPlan.blocks).toEqual([
			{ kind: "lore", role: "system", content: "fact" },
			{ kind: "history", speakerName: "Writer", content: "latest", role: "human" },
		]);
	});

	test("compiles the ordinary Tail plan with no applicable Continuation operand", () => {
		const plan = compile({ intent: undefined });

		expect(plan.promptPlan.blocks.map((block) => block.kind)).toEqual(["system-instruction", "identity", "identity", "history"]);
		expect(plan.promptPlan.intent).toBeUndefined();
		// Effective settings describe the attempt: the Continuation group is
		// not applicable to a Tail Generation and is absent, not copied.
		expect(plan.effectiveSettings).toEqual({
			modelId: "deepseek-chat",
			temperature: null,
			topP: null,
			frequencyPenalty: null,
			presencePenalty: null,
			thinkingEffort: null,
			contextLimit: 100_000,
			responseBudget: 1024,
			safetyAllowance: 500,
			siblingGenerationLimit: null,
			continuationStrategy: null,
			continuationInstruction: null,
			continuationPrefillSuffix: null,
			repeatedImagePlacement: "last",
			requestOverrides: { logit_bias: { "50256": -100 } },
		});
		expect(plan.budget.fits).toBe(true);
		expect(plan.budget.breakdown.contextLimit).toBe(100_000);
		expect(plan.budget.breakdown.responseBudget).toBe(1024);
		expect(plan.budget.breakdown.safetyAllowance).toBe(500);
	});

	test("a Request Override of any thinking field replaces the Thinking Effort setting, and only when its namespace is sent", () => {
		const effective = (chatCompletions: CanonicalGenerationSettings["requestOverrides"]["chat-completions"], responses = {}) =>
			compile({
				settings: configuredSettings({
					thinkingEffort: "low",
					requestOverrides: { "chat-completions": chatCompletions, responses, "anthropic-messages": {} },
				}),
				intent: undefined,
			}).effectiveSettings;
		expect(effective({ temperature: 1 }).thinkingEffort).toBe("low");
		expect(effective({}, { reasoning: { effort: "high" } }).thinkingEffort).toBe("low");
		const overrides: CanonicalGenerationSettings["requestOverrides"]["chat-completions"][] = [
			{ reasoning_effort: "high" },
			{ reasoning: { max_tokens: 2000 } },
			{ thinking: { type: "disabled" } },
		];
		for (const override of overrides) expect(effective(override)).toMatchObject({ thinkingEffort: null, requestOverrides: override });
	});

	test("compiles the Sibling plan with the sibling intent and no Continuation operand", () => {
		const plan = compile({ settings: configuredSettings({ siblingGenerationLimit: 9 }), intent: { type: "sibling" } });

		expect(plan.promptPlan.intent).toEqual({ type: "sibling" });
		expect(plan.effectiveSettings.siblingGenerationLimit).toBeNull();
		expect(plan.effectiveSettings.continuationStrategy).toBeNull();
		expect(plan.effectiveSettings.continuationInstruction).toBeNull();
		expect(plan.effectiveSettings.continuationPrefillSuffix).toBeNull();
	});

	for (const { intent, inputSuffix, instruction, suffix } of [
		{
			intent: { type: "continuation", strategy: "instruction", instruction: "Carry the scene forward." },
			inputSuffix: "\n\n",
			instruction: "Carry the scene forward.",
			suffix: null,
		},
		{ intent: { type: "continuation", strategy: "assistant-prefill", suffix: "\n" }, inputSuffix: "\n", instruction: null, suffix: "\n" },
	] as const)
		test(`retains only the applicable operand for a ${intent.strategy} Continuation`, () => {
			const settings = configuredSettings({ continuationStrategy: intent.strategy, continuationPrefillSuffix: inputSuffix });
			const plan = compile({ intent: continuationIntentFor(settings) });
			expect(plan.promptPlan.intent).toEqual(intent);
			expect(plan.effectiveSettings.continuationStrategy).toBe(intent.strategy);
			expect(plan.effectiveSettings.continuationInstruction).toBe(instruction);
			expect(plan.effectiveSettings.continuationPrefillSuffix).toBe(suffix);
		});

	test("sends a strictly placed instruction Continuation as the trailing user message", () => {
		const intent = continuationIntentFor(
			configuredSettings({
				continuationStrategy: "instruction",
				continuationInstruction: "Carry the scene forward.",
			}),
		);
		const plan = compile({ intent, connection: { apiFormat: "chat-completions", systemPlacement: "strict" } });

		expect(toMessages({ promptPlan: plan.promptPlan }, () => undefined).slice(-2)).toEqual([
			{ role: "assistant", content: "The lamp turns above you.", providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } },
			{ role: "user", content: "Carry the scene forward." },
		]);
	});

	test("selects Request Overrides only from the active API Format", () => {
		const chatCompletions = compile({
			connection: { apiFormat: "chat-completions", systemPlacement: "none" },
		});
		const responses = compile({
			connection: { apiFormat: "responses", systemPlacement: "none" },
		});
		const anthropicMessages = compile({
			connection: { apiFormat: "anthropic-messages", systemPlacement: "none" },
		});

		expect(chatCompletions.effectiveSettings.requestOverrides).toEqual({
			logit_bias: { "50256": -100 },
		});
		expect(responses.effectiveSettings.requestOverrides).toEqual({
			metadata: { workspace: "responses-only" },
		});
		expect(anthropicMessages.effectiveSettings.requestOverrides).toEqual({
			metadata: { workspace: "anthropic-only" },
		});
		// Inactive namespaces never enter the plan at all.
		expect(JSON.stringify(chatCompletions)).not.toContain("responses-only");
		expect(JSON.stringify(chatCompletions)).not.toContain("anthropic-only");
		expect(JSON.stringify(responses)).not.toContain("logit_bias");
		expect(JSON.stringify(anthropicMessages)).not.toContain("logit_bias");
	});

	test("applies no Request Overrides without a selected Profile", () => {
		const plan = compile({ connection: null });

		expect(plan.effectiveSettings.requestOverrides).toEqual({});
	});

	test("reuses one macro attempt while trimming history", () => {
		const randomValues = [0, 0.999];
		let randomCalls = 0;
		const plan = compile({
			human: {
				...human,
				prompt: { ...human.prompt, identity: "{{random::a::b}}" },
			},
			context: [entry("Maren", "old", "model"), entry("Writer", "keep", "human")],
			recipe: [
				{ reference: "human-identity", enabled: true, role: "user" },
				{ reference: "history", enabled: true },
			],
			settings: configuredSettings({ contextLimit: 50, responseBudget: 1, safetyAllowance: 0 }),
			attempt: testMacroAttempt({ random: () => randomValues[randomCalls++] ?? 0.999 }),
			estimator: (transcript) => (transcript.includes("old") ? 100 : 0),
		});

		expect(randomCalls).toBe(1);
		expect(plan.omittedContext).toEqual([entry("Maren", "old", "model")]);
		expect(plan.promptPlan.blocks[0]?.content).toBe("a");
	});

	const prefillPlan = (contextLimit: number) => {
		const settings = configuredSettings({
			contextLimit,
			responseBudget: 10,
			safetyAllowance: 0,
			continuationStrategy: "assistant-prefill",
			continuationPrefillSuffix: " ",
		});
		return compile({
			settings,
			intent: continuationIntentFor(settings),
			context: [entry("Writer", "h".repeat(400), "human"), entry("Maren", "p".repeat(400), "model")],
		});
	};

	test("protects the prefill prefix instead of the latest human entry", () => {
		const plan = prefillPlan(1000);

		// The history shrank before the prefix: the human entry was omitted
		// while the prefill prefix stayed protected.
		expect(plan.budget.fits).toBe(true);
		expect(plan.omittedContext).toEqual([entry("Writer", "h".repeat(400), "human")]);
		expect(plan.promptPlan.blocks.filter((block) => block.kind === "history")).toEqual([
			{ kind: "history", speakerName: "Maren", content: "p".repeat(400), role: "model" },
		]);
	});

	test("Lore that fits beside the latest human Message gives way to an assistant prefill", () => {
		const human = entry("Writer", "Go on.", "human");
		const prefix = entry("Maren", "p".repeat(400), "model");
		const lore = "l".repeat(250);
		const settings = configuredSettings({
			contextLimit: 650,
			responseBudget: 10,
			safetyAllowance: 0,
			continuationStrategy: "assistant-prefill",
			continuationPrefillSuffix: " ",
		});
		const input = {
			settings,
			context: [entry("Writer", "Earlier.", "human"), human, prefix],
			lore: [{ content: lore }],
			recipe: [
				{ reference: "lore", role: "system", enabled: true },
				{ reference: "history", enabled: true },
			] as const,
		};
		const ordinary = compile(input);
		expect(ordinary.promptPlan.blocks.map((block) => block.content)).toEqual([lore, human.content]);
		const prefill = compile({ ...input, intent: continuationIntentFor(settings) });
		expect(prefill.budget.fits).toBe(true);
		expect(prefill.promptPlan.blocks.map((block) => block.content)).toEqual([prefix.content]);
	});

	test("reports an impossible protected prefill prefix as a budget failure", () => {
		const plan = prefillPlan(200);

		expect(plan.budget.fits).toBe(false);
		// The failing candidate still protects the prefill prefix and omits
		// the human entry, so the breakdown describes a real candidate.
		expect(plan.promptPlan.blocks.filter((block) => block.kind === "history")).toEqual([
			{ kind: "history", speakerName: "Maren", content: "p".repeat(400), role: "model" },
		]);
		expect(plan.omittedContext).toEqual([entry("Writer", "h".repeat(400), "human")]);
	});

	test("recompiles omitted history with the Continuation intent intact", () => {
		const settings = configuredSettings({
			contextLimit: 1000,
			responseBudget: 10,
			safetyAllowance: 0,
		});
		const plan = compile({
			settings,
			intent: continuationIntentFor(settings),
			context: [entry("Writer", "h".repeat(400), "human"), entry("Maren", "m".repeat(400), "model")],
		});

		expect(plan.budget.fits).toBe(true);
		// The latest human entry stays protected; the older model entry is the
		// whole-history omission.
		expect(plan.omittedContext).toEqual([entry("Maren", "m".repeat(400), "model")]);
		expect(plan.promptPlan.intent).toEqual({
			type: "continuation",
			strategy: "instruction",
			instruction: "Carry the scene forward.",
		});
	});

	test("fails clearly when an assistant-prefill Continuation has no preceding model history", () => {
		const settings = configuredSettings({
			continuationStrategy: "assistant-prefill",
			continuationPrefillSuffix: " ",
			repeatedImagePlacement: "last",
		});
		expect(() =>
			compile({
				intent: continuationIntentFor(settings),
				context: [],
			}),
		).toThrow("An assistant-prefill Continuation requires preceding model history to prefill from.");
	});

	test("assertGenerationPlan enforces the budget decision for execution", () => {
		const fitting = compile();
		expect(assertGenerationPlan(fitting)).toEqual(fitting);

		const impossible = compile({
			settings: configuredSettings({ contextLimit: 200 }),
			context: [entry("Writer", "h".repeat(400), "human"), entry("Maren", "m".repeat(400), "model")],
		});
		expect(impossible.budget.fits).toBe(false);
		expect(() => assertGenerationPlan(impossible)).toThrow(PromptBudgetExceededError);
	});
});
