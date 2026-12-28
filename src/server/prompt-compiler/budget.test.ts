import { describe, expect, test } from "bun:test";
import type { PromptContextEntry, PromptPlan } from ".";
import { budgetPromptPlan, keptHistoryCount, measurePromptPlan, type TokenEstimator } from "./budget";

// Each entry carries its own role, so a compiled block is the entry itself
// rather than an entry paired with a role from somewhere else.
const entry = (speakerName: string | null, content: string, role: PromptContextEntry["role"]): PromptContextEntry => ({
	speakerName,
	content,
	role,
});

const planFor = (context: readonly PromptContextEntry[]): PromptPlan => ({
	blocks: [
		{ kind: "system-instruction", role: "system", content: "Fixed system prompt." },
		...context.map((item) => ({ kind: "history" as const, ...item })),
		{ kind: "post-history-instruction", role: "system", content: "Fixed post-history prompt." },
	],
	warnings: [],
	images: [],
});

const budget = (
	history: readonly PromptContextEntry[],
	estimator: TokenEstimator,
	limits: { contextLimit: number; responseBudget?: number; safetyAllowance?: number },
) =>
	budgetPromptPlan({
		plan: planFor(history),
		context: history,
		protectedHistoryIndex: history.length - 1,
		compile: planFor,
		responseBudget: 1,
		safetyAllowance: 0,
		estimator,
		...limits,
	});

describe("Prompt Plan budget", () => {
	test("drops the oldest whole history entry and recompiles until it fits", () => {
		const estimates = [200, 100];
		const estimator = () => estimates.shift() ?? 100;
		const history = [entry("Old", "old history", "model"), entry("Writer", "latest human input", "human")];
		const result = budget(history, estimator, { contextLimit: 120, safetyAllowance: 1 });

		expect(result.budget.fits).toBe(true);
		expect(result.omittedContext).toEqual([history[0]!]);
		expect(result.promptPlan.blocks.filter((block) => block.kind === "history")).toEqual([
			{ kind: "history", speakerName: "Writer", content: "latest human input", role: "human" },
		]);
	});

	test("keeps the protected entry even when it alone exceeds the budget", () => {
		const estimator = () => 20;
		const history = [entry("Writer", "protected input", "human")];
		const result = budget(history, estimator, { contextLimit: 30, responseBudget: 7, safetyAllowance: 5 });

		expect(result.budget.fits).toBe(false);
		expect(result.omittedContext).toEqual([]);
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

		const result = budget(history, estimator, { contextLimit: 81 });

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
			const result = budget(history, estimator, { contextLimit: 400 });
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
		budget(history, estimator, { contextLimit: 400 });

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
		const estimate = (text: string) => (text.includes(instruction) ? 4 : 0);
		const plan = {
			...planFor([]),
			intent: { type: "continuation" as const, strategy: "instruction" as const, instruction },
		};
		const result = measurePromptPlan({
			plan,
			contextLimit: 20,
			responseBudget: 2,
			safetyAllowance: 1,
			estimator: estimate,
		});

		expect(result.breakdown).toMatchObject({
			tokenEstimate: 4,
			totalRequiredTokens: 7,
		});
	});

	test("counts as kept only Messages that trimming then keeps, whatever joins the prompt within the reserve", () => {
		const estimator: TokenEstimator = (transcript) => (transcript.match(/x/g) ?? []).length;
		const history = Array.from({ length: 40 }, (_, index) =>
			entry("Maren", "x".repeat(5 + ((index * 7) % 11)), index % 2 ? "human" : "model"),
		);
		for (const contextLimit of [100, 180, 260, 340, 420, 1_000]) {
			const reserve = 40;
			const kept = keptHistoryCount({ plan: planFor(history), contextLimit, responseBudget: 10, safetyAllowance: 0, estimator, reserve });
			const withBlock = (context: readonly PromptContextEntry[]) => {
				const plan = planFor(context);
				return { ...plan, blocks: [{ kind: "lore" as const, role: "system" as const, content: "x".repeat(reserve) }, ...plan.blocks] };
			};
			const sent = budgetPromptPlan({
				plan: withBlock(history),
				context: history,
				protectedHistoryIndex: history.length - 1,
				compile: withBlock,
				contextLimit,
				responseBudget: 10,
				safetyAllowance: 0,
				estimator,
			});
			const actual = history.length - sent.omittedContext.length;
			expect(kept).toBeLessThanOrEqual(actual);
			// Not a uselessly low promise: at most the grid step and one Message short of what is sent.
			expect(
				history.slice(history.length - actual, history.length - kept).reduce((sum, { content }) => sum + content.length, 0),
			).toBeLessThanOrEqual(2 * Math.ceil(contextLimit / 8) + 15);
		}
	});
});
