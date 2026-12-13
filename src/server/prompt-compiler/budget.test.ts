import { describe, expect, test } from "bun:test";
import type { PromptContextEntry, PromptPlan } from ".";
import { budgetPromptPlan, measurePromptPlan, toEstimationTranscript } from "./budget";

// Each entry carries its own role, so a compiled block is the entry itself
// rather than an entry paired with a role from somewhere else.
const entry = (speakerName: string | null, content: string, role: PromptContextEntry["role"]): PromptContextEntry => ({
	kind: "message",
	speakerName,
	content,
	role,
});

const planFor = (context: readonly PromptContextEntry[]): PromptPlan => ({
	blocks: [
		{ kind: "system-instruction", role: "system", content: "Fixed system prompt." },
		...context.map(({ kind: _kind, ...rest }) => ({ kind: "history" as const, ...rest })),
		{ kind: "post-history-instruction", role: "system", content: "Fixed post-history prompt." },
	],
	warnings: [],
	images: [],
});

describe("Prompt Plan budget", () => {
	test("counts one deterministic transcript for the complete candidate", () => {
		const calls: string[] = [];
		const estimator = (transcript: string) => {
			calls.push(transcript);
			return 3;
		};
		const history = [entry("Writer", "A human line.", "human"), entry("Maren", "A model line.", "model")];

		const result = budgetPromptPlan({
			plan: planFor(history),
			context: history,
			compile: (nextContext) => planFor(nextContext),
			contextLimit: 32,
			responseBudget: 8,
			safetyAllowance: 2,
			estimator,
		});

		expect(calls).toEqual([toEstimationTranscript(planFor(history))]);
		expect(result.omittedContext).toEqual([]);
		expect(result.budget).toMatchObject({
			fits: true,
			breakdown: { tokenEstimate: 3, responseBudget: 8, safetyAllowance: 2, totalRequiredTokens: 13 },
		});
	});

	test("drops the oldest whole history entry and recompiles until it fits", () => {
		const estimates = [200, 100];
		const estimator = () => estimates.shift() ?? 100;
		const history = [entry("Old", "old history", "model"), entry("Writer", "latest human input", "human")];
		const result = budgetPromptPlan({
			plan: planFor(history),
			context: history,
			compile: (nextContext) => planFor(nextContext),
			contextLimit: 120,
			responseBudget: 1,
			safetyAllowance: 1,
			estimator,
		});

		expect(result.budget.fits).toBe(true);
		expect(result.omittedContext).toEqual([history[0]!]);
		expect(result.promptPlan.blocks.filter((block) => block.kind === "history")).toEqual([
			{ kind: "history", speakerName: "Writer", content: "latest human input", role: "human" },
		]);
	});

	test("protects the latest human entry and reports an inspectable failure", () => {
		const estimator = () => 20;
		const history = [entry("Writer", "protected input", "human")];
		const result = budgetPromptPlan({
			plan: planFor(history),
			context: history,
			compile: (nextContext) => planFor(nextContext),
			contextLimit: 30,
			responseBudget: 7,
			safetyAllowance: 5,
			estimator,
		});

		expect(result.budget.fits).toBe(false);
		expect(result.budget.failure).toBe("protected-history-too-large");
		expect(result.budget.breakdown).toMatchObject({
			tokenEstimate: 20,
			responseBudget: 7,
			safetyAllowance: 5,
			contextLimit: 30,
			totalRequiredTokens: 32,
		});
	});

	test("finds the oldest-first history cutoff with logarithmic estimator work", () => {
		const history = Array.from({ length: 1_024 }, (_, index) =>
			entry(index % 2 === 0 ? "Writer" : "Maren", `History ${index}`, index === 1_023 ? "human" : "model"),
		);
		let estimateCalls = 0;
		const estimator = (transcript: string) => {
			if (transcript.startsWith("ditzytavern-estimation-transcript")) estimateCalls += 1;
			const historyBlocks = transcript.split("\u001fhistory").length - 1;
			return historyBlocks * 10;
		};

		const result = budgetPromptPlan({
			plan: planFor(history),
			context: history,
			compile: (nextContext) => planFor(nextContext),
			contextLimit: 81,
			responseBudget: 1,
			safetyAllowance: 0,
			estimator,
		});

		const historyBlocks = result.promptPlan.blocks.filter((block) => block.kind === "history");
		expect(historyBlocks).toHaveLength(8);
		expect(historyBlocks[0]?.content).toBe("History 1016");
		expect(historyBlocks.at(-1)?.content).toBe("History 1023");
		expect(estimateCalls).toBeLessThanOrEqual(12);
	});

	test("keeps the oldest retained entry while later Sends still fit", () => {
		// Ten tokens per entry; the limit leaves room for 39 entries and puts a
		// grid line every 50 tokens, so the cut holds for five entries at a time.
		const historyOf = (length: number) =>
			Array.from({ length }, (_, index) => entry("Maren", `${index}:${"x".repeat(10)}`, index === length - 1 ? "human" : "model"));
		const estimator = (transcript: string) => transcript.split("x").length - 1;
		const oldestRetained = (length: number) => {
			const history = historyOf(length);
			const result = budgetPromptPlan({
				plan: planFor(history),
				context: history,
				compile: planFor,
				contextLimit: 400,
				responseBudget: 1,
				safetyAllowance: 0,
				estimator,
			});
			expect(result.budget.fits).toBe(true);
			return result.promptPlan.blocks.find((block) => block.kind === "history")?.content;
		};

		expect(oldestRetained(62)).toBe(oldestRetained(60));
		expect(oldestRetained(60)).toBe(`25:${"x".repeat(10)}`);
	});

	test("prices each history entry by the block the whole-plan estimate already cached", () => {
		const history = Array.from({ length: 60 }, (_, index) =>
			entry("Maren", `${index}:${"x".repeat(10)}`, index === 59 ? "human" : "model"),
		);
		const calls: string[] = [];
		const estimator = (transcript: string) => {
			calls.push(transcript);
			return transcript.split("x").length - 1;
		};
		budgetPromptPlan({
			plan: planFor(history),
			context: history,
			compile: planFor,
			contextLimit: 400,
			responseBudget: 1,
			safetyAllowance: 0,
			estimator,
		});

		const [wholePlans, entries] = [
			calls.filter((call) => call.startsWith("ditzytavern")),
			calls.filter((call) => !call.startsWith("ditzytavern")),
		];
		const blocks = new Set(wholePlans.flatMap((transcript) => transcript.split("\u001eBLOCK\u001f")));
		expect(entries.length).toBeGreaterThan(0);
		expect(entries.filter((part) => !blocks.has(part))).toEqual([]);
	});

	test("uses the same measurement fields for an inspected intent", () => {
		const instruction = "Continue this scene.";
		const plan = {
			...planFor([]),
			intent: { type: "continuation" as const, strategy: "instruction" as const, instruction },
		};
		const result = measurePromptPlan({
			plan,
			contextLimit: 20,
			responseBudget: 2,
			safetyAllowance: 1,
			estimator: () => 4,
		});

		expect(result.breakdown).toMatchObject({
			tokenEstimate: 4,
			fixedPromptCharacters: "Fixed system prompt.".length + "Fixed post-history prompt.".length + instruction.length,
			totalRequiredTokens: 7,
		});
	});
});
