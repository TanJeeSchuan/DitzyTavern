// @approved
//  The principal Generation Plan Compiler (ADR-0032).
// One deterministic interface turns captured Conversation state, Generation
// intent, canonical Generation Settings, and the safe Connection facts into
// the complete Generation Plan used by inspection and execution. The pure
// Prompt Compiler from ADR-0014 remains the internal implementation: this
// module owns intent applicability, budgeting, and the active API Format
// selection for Request Overrides, while the Prompt Compiler keeps
// named-block ordering, macro expansion, and selected history.
// The module is pure: it never touches SQLite, HTTP, credentials, or
// provider vocabulary. Effective means DitzyTavern used a value locally or
// supplied it to the selected Model Client adapter — never that a remote
// provider honored it.

import { thinkingEffortOverrides } from "../../shared/generation-overrides";
import {
	budgetPromptPlan,
	compilePrompt,
	PromptBudgetExceededError,
	promptPlanEstimator,
	type GenerationIntent,
	type PromptPlan,
	type PromptContextEntry,
	type PromptLoreEntry,
} from "../prompt-compiler";
import type { CanonicalGenerationSettings } from "../../shared/contract/generation-settings";
import { hasEnabledLoreSlot } from "../../shared/contract/prompt-preset";
import type { GenerationJsonValue } from "../../shared/contract/json-value";
import type { CompileGenerationPlanInput, EffectiveGenerationSettings, GenerationConnectionFacts, GenerationPlan } from "./types";
import type { BoxTrace, BoxTraces } from "../../shared/contract/box-generation";
import { admitDynamicBlocks, type LoreBudgetDecision } from "./admission";
import type { BoxItems, BoxResults } from "../box/registry";

/** @approved
 * The Continuation intent one configured strategy produces. Instruction
 * Continuations carry the editable instruction and assistant-prefill
 * Continuations carry the closed Prefill suffix; the other operand never
 * applies. Inspection exposes this exact intent for the selected strategy.
 */
export const continuationIntentFor = (settings: CanonicalGenerationSettings): Extract<GenerationIntent, { type: "continuation" }> =>
	settings.continuationStrategy === "instruction"
		? {
				type: "continuation",
				strategy: "instruction",
				instruction: settings.continuationInstruction,
			}
		: {
				type: "continuation",
				strategy: "assistant-prefill",
				suffix: settings.continuationPrefillSuffix,
			};

// @approved
//  The applicable Continuation operands for one attempt. Tail and Sibling
// attempts have none; a Continuation retains exactly the operand its
// strategy uses, so the effective settings can never imply that an
// inapplicable operand participated.
const continuationOperands = (
	intent: GenerationIntent | undefined,
): Pick<EffectiveGenerationSettings, "continuationStrategy" | "continuationInstruction" | "continuationPrefillSuffix"> => {
	if (intent === undefined || intent.type === "sibling") {
		return {
			continuationStrategy: null,
			continuationInstruction: null,
			continuationPrefillSuffix: null,
		};
	}
	return intent.strategy === "instruction"
		? {
				continuationStrategy: "instruction",
				continuationInstruction: intent.instruction,
				continuationPrefillSuffix: null,
			}
		: {
				continuationStrategy: "assistant-prefill",
				continuationInstruction: null,
				continuationPrefillSuffix: intent.suffix,
			};
};

// @approved
//  The Effective Generation Settings for one attempt. The literal is
// compile-locked to the canonical vocabulary: adding a canonical field fails
// typecheck until the compiler states how it participates.
const effectiveGenerationSettingsFor = (
	settings: CanonicalGenerationSettings,
	intent: GenerationIntent | undefined,
	connection: GenerationConnectionFacts | null,
): EffectiveGenerationSettings => ({
	modelId: settings.modelId,
	temperature: settings.temperature,
	topP: settings.topP,
	frequencyPenalty: settings.frequencyPenalty,
	presencePenalty: settings.presencePenalty,
	thinkingEffort:
		connection !== null && thinkingEffortOverrides(settings.requestOverrides[connection.apiFormat]).length > 0
			? null
			: settings.thinkingEffort,
	contextLimit: settings.contextLimit,
	responseBudget: settings.responseBudget,
	safetyAllowance: settings.safetyAllowance,
	// @approved
	//  No production policy currently consumes this configured limit, and the
	// Model Client projection excludes it. It therefore did not participate in
	// this attempt and must not appear as an effective value.
	siblingGenerationLimit: null,
	...continuationOperands(intent),
	repeatedImagePlacement: settings.repeatedImagePlacement,
	// @approved
	//  Only the namespace matching the selected Connection Profile's format is
	// merged into a request; the other namespaces stay editable and are never
	// transmitted. Without a selected Profile no namespace applies.
	requestOverrides: connection === null ? {} : settings.requestOverrides[connection.apiFormat],
});

/** @approved
 * Compiles the complete Generation Plan for one attempt from captured
 * inputs. The returned plan always describes a real budget candidate — a
 * plan that cannot fit carries its failure inside the budget decision
 * instead of throwing, so read-only inspection can report it.
 */
export const compileGenerationPlan = (input: CompileGenerationPlanInput): GenerationPlan => {
	const { attempt, intent, loreAllowance } = input;
	const systemPlacement = input.connection?.systemPlacement ?? "none";
	const placedIntent =
		intent?.type === "continuation" && intent.strategy === "instruction" && systemPlacement === "strict"
			? { ...intent, demoted: true as const }
			: intent;
	// @approved
	//  Every budget candidate recompiles through the internal Prompt Compiler
	// with the attempt's intent attached, so an omitted-history candidate
	// keeps describing the same Generation.
	const loreSlotEnabled = hasEnabledLoreSlot(input.recipe);
	const candidates = loreSlotEnabled ? orderedLore(input.lore) : [];
	if (!Number.isInteger(loreAllowance) || loreAllowance < 0) {
		throw new Error("Lore allowance must be a non-negative whole number.");
	}
	const alwaysRender = new Set(
		Object.entries(input.boxes).flatMap(([reference, result]) => (result?.alwaysRender === true ? [reference] : [])),
	);
	const compileWith = (context: readonly PromptContextEntry[], lore: readonly PromptLoreEntry[], boxes: BoxItems): PromptPlan => {
		const compiled = compilePrompt({
			boxes,
			alwaysRender,
			human: input.human,
			model: input.model,
			castAppearance: input.castAppearance,
			context,
			trailingMessages: input.trailingMessages,
			recipe: input.recipe,
			lore,
			attempt,
			images: input.images,
			systemPlacement,
		});
		return intent === undefined ? compiled : { ...compiled, intent: placedIntent };
	};
	// @approved
	//  Intent applicability decides the protected history: an assistant-prefill
	// Continuation must retain the prefixed model text it continues from;
	// every other intent protects the latest human entry by default. A prefill
	// intent without preceding model history has no prefix to continue from,
	// so the compilation fails clearly instead of misreporting a budget index.
	const prefill = intent?.type === "continuation" && intent.strategy === "assistant-prefill";
	if (prefill && input.context.length === 0) {
		throw new Error("An assistant-prefill Continuation requires preceding model history to prefill from.");
	}
	const protectedHistoryIndex = prefill ? input.context.length - 1 : (input.protectedHistoryIndex ?? latestHumanIndex(input.context));
	const protectedEntry = protectedHistoryIndex === undefined ? undefined : input.context[protectedHistoryIndex];
	if (protectedHistoryIndex !== undefined && protectedEntry === undefined) {
		throw new Error("The protected Prompt history index is outside the candidate history.");
	}
	const admissions = admitDynamicBlocks({
		recipe: input.recipe,
		lore: candidates,
		boxes: input.boxes,
		loreAllowance,
		protectedContext: protectedEntry === undefined ? [] : [protectedEntry],
		compile: compileWith,
		expansions: attempt.state.expansionCache,
		contextLimit: input.settings.contextLimit,
		responseBudget: input.settings.responseBudget,
		safetyAllowance: input.settings.safetyAllowance,
		estimator: input.estimator ?? promptPlanEstimator,
	});
	const compile = (context: readonly PromptContextEntry[]): PromptPlan => compileWith(context, admissions.lore.selected, admissions.boxes);
	const budgeted = budgetPromptPlan({
		plan: compile(input.context),
		compile,
		context: input.context,
		contextLimit: input.settings.contextLimit,
		responseBudget: input.settings.responseBudget,
		safetyAllowance: input.settings.safetyAllowance,
		estimator: input.estimator,
		protectedHistoryIndex,
	});
	return {
		...budgeted,
		loreActivation:
			input.loreActivation === undefined || input.loreActivation === null
				? null
				: withLoreBudgetEvidence(input.loreActivation, candidates, admissions.lore.decisions, loreAllowance),
		boxTraces: boxBudgetEvidence(input.boxes, admissions.decisions, budgeted.promptPlan),
		effectiveSettings: effectiveGenerationSettingsFor(input.settings, intent, input.connection),
	};
};

export const latestHumanIndex = (context: readonly PromptContextEntry[]) => {
	const index = context.findLastIndex(({ role }) => role === "human");
	return index === -1 ? undefined : index;
};

const withLoreBudgetEvidence = (
	record: NonNullable<CompileGenerationPlanInput["loreActivation"]>,
	candidates: readonly PromptLoreEntry[],
	decisions: readonly LoreBudgetDecision[],
	allowance: number,
): NonNullable<CompileGenerationPlanInput["loreActivation"]> => {
	const evidence = Array.isArray(record.evidence) ? [...record.evidence] : [record.evidence];
	const admissionEvidence: GenerationJsonValue = {
		budget: {
			allowance,
			candidates: candidates.map((candidate) => ({
				bookId: candidate.bookId ?? null,
				entryId: candidate.entryId ?? null,
				admitted: decisions.find((decision) => decision.candidate === candidate)?.reason === "admitted",
				reason: decisions.find((decision) => decision.candidate === candidate)?.reason ?? "allowance",
			})),
		},
	};
	return { ...record, evidence: [...evidence, admissionEvidence] };
};

// @approved
//  Each captured Box's trace beside the host's admission of its items and its
// block's budgeted text; the text as sent starts the same.
const boxBudgetEvidence = (boxes: BoxResults, decisions: ReturnType<typeof admitDynamicBlocks>["decisions"], plan: PromptPlan): BoxTraces =>
	Object.fromEntries(
		Object.entries(boxes).flatMap(([reference, result]) => {
			const admissions = decisions[reference];
			if (result === undefined || admissions === undefined) return [];
			const text = plan.blocks.find((block) => block.kind === reference)?.content ?? "";
			/** @approved Admission decides each of a Box's items, so it holds one decision per item, in order. */
			const trace: BoxTrace = {
				items: result.items.map((item, index) => ({ text: item.text, admission: admissions[index]! })),
				automaticText: text,
				finalText: text,
			};
			if (result.trace !== undefined) trace.trace = result.trace;
			if (result.allowance !== undefined) trace.allowance = result.allowance;
			return [[reference, trace]];
		}),
	);

const orderedLore = (entries: readonly PromptLoreEntry[]): PromptLoreEntry[] =>
	[...entries].sort((left, right) => {
		if (left.always !== right.always) return left.always === true ? -1 : 1;
		const priority = (right.priority ?? 0) - (left.priority ?? 0);
		if (priority !== 0) return priority;
		const book = (left.bookOrder ?? 0) - (right.bookOrder ?? 0);
		if (book !== 0) return book;
		return (left.entryOrder ?? 0) - (right.entryOrder ?? 0);
	});

/** @approved
 * Enforces the budget decision before an attempt executes. Inspection
 * compiles without this assertion to report impossible budgets; generation
 * workflows call it so an over-budget plan never contacts a Model Client.
 */
export const assertGenerationPlan = (plan: GenerationPlan): GenerationPlan => {
	if (!plan.budget.fits) throw new PromptBudgetExceededError();
	return plan;
};
