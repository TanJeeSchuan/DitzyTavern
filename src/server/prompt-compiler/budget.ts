import { estimateTokenCount } from "tokenx";
import { projectImageAnchors } from "../../shared/image-reference";
import { sentImageTokens } from "./images";
import type { PromptContextEntry, PromptPlan } from "./types";

// @approved
//  The application owns this small synchronous boundary. The heuristic library
// can be replaced without changing Prompt Compiler or Generation code.
export type TokenEstimator = (transcript: string) => number;

// @approved
//  tokenx is deliberately imported in one place. Its estimate is an
// approximation for preflight, never a provider tokenization guarantee.
export const tokenxEstimator: TokenEstimator = estimateTokenCount;

const BLOCK = "\u001eBLOCK\u001f";
const ESTIMATE_CACHE_ENTRIES = 8192;
const blockEstimates = new Map<string, number>();

// @approved
//  A Prompt Plan's estimate is the sum of its blocks' estimates, each kept
// in a bounded cache keyed by the block's transcript text. History blocks
// repeat across budget trials and across Sends, so a long Chat estimates
// only the text it has not seen before instead of rescanning megabytes.
// The sum differs from one whole-transcript scan by a few tokens at block
// boundaries, which this estimate, an approximation anyway, accepts.
export const promptPlanEstimator: TokenEstimator = (transcript) =>
	transcript.split(BLOCK).reduce((total, part) => {
		let estimate = blockEstimates.get(part);
		if (estimate === undefined) estimate = estimateTokenCount(part);
		else blockEstimates.delete(part);
		blockEstimates.set(part, estimate);
		if (blockEstimates.size > ESTIMATE_CACHE_ENTRIES) blockEstimates.delete(blockEstimates.keys().next().value!); // @approved The cache is over its bound, so it holds a first key.
		return total + estimate;
	}, 0);

export interface PromptBudgetInput extends PromptBudgetMeasurementInput {
	// @approved
	//  `plan` is the first candidate. The callback recompiles the same
	// provider-neutral plan after each whole-history omission.
	compile: (context: readonly PromptContextEntry[]) => PromptPlan;
	context: readonly PromptContextEntry[];
	protectedHistoryIndex: number | undefined;
}

export interface PromptBudgetMeasurementInput {
	plan: PromptPlan;
	contextLimit: number;
	responseBudget: number;
	safetyAllowance: number;
	estimator?: TokenEstimator;
}

export type PromptBudgetMeasurement = ReturnType<typeof measurePromptPlan>;

/** @approved
 *
 * Creates the one text representation that token estimation is allowed to
 * count. Block, role, and content separators are fixed by this versioned
 * format so equivalent Prompt Plans produce equivalent estimates.
 */
export function toEstimationTranscript(plan: PromptPlan): string {
	const blocks = plan.blocks.map((block) => {
		// @approved
		//  Definition blocks carry the outgoing role their recipe slot chose;
		// history blocks carry no presentation role of their own, only a
		// speaker name.
		const role = block.kind === "history" ? "none" : block.role;
		const speaker = block.kind === "history" ? (block.speakerName ?? "none") : "none";
		return [`${BLOCK}${block.kind}`, `\u001eROLE\u001f${role}`, `\u001eSPEAKER\u001f${speaker}`, "\u001eCONTENT\u001f", block.content].join(
			"\n",
		);
	});
	const intent =
		plan.intent === undefined
			? []
			: plan.intent.type === "sibling"
				? ["\u001eINTENT\u001fsibling"]
				: plan.intent.strategy === "instruction"
					? ["\u001eINTENT\u001fcontinuation", "\u001eSTRATEGY\u001finstruction", "\u001eINSTRUCTION\u001f", plan.intent.instruction]
					: ["\u001eINTENT\u001fcontinuation", "\u001eSTRATEGY\u001fassistant-prefill", "\u001eSUFFIX\u001f", plan.intent.suffix];
	return projectImageAnchors(["ditzytavern-estimation-transcript-v3", ...blocks, ...intent].join("\n"));
}

export function budgetPromptPlan(input: PromptBudgetInput) {
	validateBudgetFields(input.contextLimit, input.responseBudget, input.safetyAllowance);

	const estimator = input.estimator ?? promptPlanEstimator;
	const allIndexes = input.context.map((_, index) => index);
	const removableIndexes = allIndexes.filter((index) => index !== input.protectedHistoryIndex);
	const candidateAfterRemoving = (count: number) => {
		const removed = new Set(removableIndexes.slice(0, count));
		const promptPlan = count === 0 ? input.plan : input.compile(input.context.filter((_, index) => !removed.has(index)));
		return {
			removed,
			promptPlan,
			budget: measurePromptPlan({
				plan: promptPlan,
				contextLimit: input.contextLimit,
				responseBudget: input.responseBudget,
				safetyAllowance: input.safetyAllowance,
				estimator,
			}),
		};
	};
	let candidate = candidateAfterRemoving(0);

	if (!candidate.budget.fits && removableIndexes.length > 0) {
		// @approved
		//  Removing oldest whole history blocks only shortens this compiler's
		// estimation transcript. Find the smallest fitting removal count without
		// rebuilding and rescanning a multi-megabyte prompt once per Message.
		let lower = 1;
		let upper = removableIndexes.length;
		let fitting: { count: number; candidate: ReturnType<typeof candidateAfterRemoving> } | undefined;
		while (lower <= upper) {
			const middle = Math.floor((lower + upper) / 2);
			const inspected = candidateAfterRemoving(middle);
			if (inspected.budget.fits) {
				fitting = { count: middle, candidate: inspected };
				upper = middle - 1;
			} else {
				lower = middle + 1;
			}
		}
		if (fitting === undefined) candidate = candidateAfterRemoving(removableIndexes.length);
		else {
			// Each history entry's part of the first candidate's transcript, the key the block estimates are cached by.
			const parts = historyParts(input.plan);
			const count = stableRemovalCount(
				fitting.count,
				removableIndexes.map((index) => parts[index]!),
				input.contextLimit,
				estimator,
			);
			candidate = count === fitting.count ? fitting.candidate : candidateAfterRemoving(count);
		}
	}

	const { removed, promptPlan, budget } = candidate;
	return {
		promptPlan,
		budget,
		omittedContext: input.context.filter((_, index) => removed.has(index)),
	};
}

const historyParts = (plan: PromptPlan): string[] =>
	toEstimationTranscript(plan)
		.split(BLOCK)
		.slice(1)
		.filter((_, block) => plan.blocks[block]!.kind === "history");

/** How many of `plan`'s newest history entries trimming is sure to keep once blocks of at most `reserve` tokens join it. It makes the cut `budgetPromptPlan` would make beside blocks that fill the reserve; smaller blocks never cut more. */
export function keptHistoryCount(
	input: PromptBudgetMeasurementInput & { reserve: number; protectedHistoryIndex: number | undefined },
): number {
	const estimator = input.estimator ?? promptPlanEstimator;
	const parts = historyParts(input.plan);
	let excess = measurePromptPlan(input).breakdown.totalRequiredTokens + input.reserve - input.contextLimit;
	if (excess <= 0) return parts.length;
	const removable = parts.filter((_, index) => index !== input.protectedHistoryIndex);
	let minimum = 0;
	while (excess > 0 && minimum < removable.length) excess -= estimator(removable[minimum++]!);
	const count = excess > 0 ? minimum : stableRemovalCount(minimum, removable, input.contextLimit, estimator);
	const { protectedHistoryIndex = parts.length } = input;
	return parts.length - (count > protectedHistoryIndex ? count + 1 : count);
}

/** @approved
 * Measures one ordered Prompt Plan. Both the trimming
 * path and the inspected path use this step, so their token estimate,
 * breakdown, and fit decision cannot drift apart.
 */
export function measurePromptPlan(input: PromptBudgetMeasurementInput) {
	validateBudgetFields(input.contextLimit, input.responseBudget, input.safetyAllowance);
	const tokenEstimate = estimateCandidate(input.estimator ?? promptPlanEstimator, input.plan);
	const { contextLimit, responseBudget, safetyAllowance } = input;
	const totalRequiredTokens = tokenEstimate + responseBudget + safetyAllowance;
	return {
		fits: totalRequiredTokens <= contextLimit,
		breakdown: { tokenEstimate, responseBudget, safetyAllowance, contextLimit, totalRequiredTokens },
	};
}

const validateBudgetFields = (contextLimit: number, responseBudget: number, safetyAllowance: number): void => {
	if (!Number.isInteger(contextLimit) || contextLimit <= 0) {
		throw new Error("Prompt context limit must be a positive whole number.");
	}
	if (!Number.isInteger(responseBudget) || responseBudget <= 0) {
		throw new Error("Prompt response budget must be a positive whole number.");
	}
	if (!Number.isInteger(safetyAllowance) || safetyAllowance < 0) {
		throw new Error("Prompt Safety allowance must be a non-negative whole number.");
	}
};

export class PromptBudgetExceededError extends Error {
	readonly outcome = "invalid" as const;
	readonly details = { reason: this.message };

	constructor() {
		super("Prompt Plan exceeds the Conversation context limit.");
		this.name = "PromptBudgetExceededError";
	}
}

// The smallest fitting cut moves forward on every Send, so the first retained
// entry changes each time and a provider's prefix cache stops where history
// starts. The cut instead rounds up to the first entry past a grid line every
// eighth of the context limit, counted in tokens from the oldest entry. Old
// entries never change, so the grid holds still, and successive Sends keep the
// same oldest entry until history grows past the next line. Removing more
// still fits. If no entry reaches the line, the smallest cut stands.
function stableRemovalCount(minimum: number, removable: readonly string[], contextLimit: number, estimator: TokenEstimator): number {
	const step = Math.ceil(contextLimit / 8);
	let removed = removable.slice(0, minimum).reduce((total, part) => total + Math.ceil(estimator(part)), 0);
	const line = Math.ceil(removed / step) * step;
	let count = minimum;
	while (removed < line && count < removable.length) removed += Math.ceil(estimator(removable[count++]!));
	return removed >= line ? count : minimum;
}

function estimateCandidate(estimator: TokenEstimator, plan: PromptPlan): number {
	const estimate = estimator(toEstimationTranscript(plan));
	if (!Number.isFinite(estimate) || estimate < 0) {
		throw new Error("The Prompt Token Estimator returned an invalid estimate.");
	}
	return Math.ceil(estimate) + sentImageTokens(plan.images);
}
