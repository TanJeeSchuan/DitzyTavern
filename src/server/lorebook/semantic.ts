import type { Database } from "bun:sqlite";
import type { ModelFetch } from "../model-client";
import { splitByTokens } from "tokenx";
import {
	decisionRequest,
	packDecisions,
	requestDecisions,
	tryResolveDecisionSelection,
	type DecisionSelectionResolution,
} from "../decision-model";
import { createSemanticTriggerSettingsModule } from "./semantic-settings";
import type { ConnectionSettingsModuleOptions } from "../connection-settings";
import { tokenxEstimator } from "../prompt-compiler";
import type { LoreScanMessage, LoreSemanticEvaluation } from "./matching";
import type { Lorebook } from "../../shared/contract/lorebook";
import type { SemanticTriggerSettingsPayload } from "../../shared/contract/semantic-trigger-settings";

export type SemanticSettingsSnapshot = SemanticTriggerSettingsPayload & DecisionSelectionResolution;

export const captureSemanticSettings = (database: Database, options?: ConnectionSettingsModuleOptions): SemanticSettingsSnapshot => {
	const settings = createSemanticTriggerSettingsModule(database).get();
	return { ...settings, ...tryResolveDecisionSelection(database, settings, options) };
};

type SceneFits = (scene: readonly string[]) => boolean;

const splitMessage = (sceneFits: SceneFits, text: string): string[] => {
	if (sceneFits([text])) return [text];
	for (let size = tokenxEstimator(text); size > 0; size = Math.floor(size / 2)) {
		const pieces = splitByTokens(text, size);
		if (pieces.every((piece) => sceneFits([piece]))) return pieces;
	}
	throw new Error("A scene character exceeds the Decision Model state token limit.");
};

const sceneChunks = (sceneFits: SceneFits, messages: readonly LoreScanMessage[]): string[][] => {
	let current: string[] = [];
	const chunks = [current];
	for (const piece of messages.flatMap((message) => splitMessage(sceneFits, message.content))) {
		if (sceneFits([...current, piece])) current.push(piece);
		else {
			current = [piece];
			chunks.push(current);
		}
	}
	return chunks;
};

const triggerQuestion = (trigger: string) => ({
	type: "noul",
	instructions: { situation: trigger, question: "Does `situation` happen or get discussed in `scene`?" },
});

export interface SemanticEvaluationOptions {
	readonly fetch?: ModelFetch;
	readonly signal?: AbortSignal;
	readonly beforeDecision?: () => void;
}

export async function evaluateSemanticLore(
	input: SemanticEvaluationOptions & {
		readonly entries: readonly Pick<Lorebook["entries"][number], "enabled" | "semanticTriggers">[];
		readonly messages: readonly LoreScanMessage[];
		readonly settings: SemanticSettingsSnapshot;
	},
): Promise<LoreSemanticEvaluation> {
	const { settings } = input;
	const triggers = [
		...new Set(
			input.entries
				.filter((entry) => entry.enabled)
				.flatMap((entry) => entry.semanticTriggers)
				.filter((text) => text.length > 0),
		),
	];
	if (triggers.length === 0) return { available: true, threshold: settings.triggerThreshold, matches: [] };
	switch (settings.kind) {
		case "off":
			return {
				available: false,
				threshold: settings.triggerThreshold,
				fallbackReason: "Semantic Triggers are turned off. Choose a Decision Model under Connections.",
			};
		case "unavailable":
			return { available: false, threshold: settings.triggerThreshold, fallbackReason: settings.reason };
		case "ready":
			break;
	}
	input.beforeDecision?.();
	const triggerItems = triggers.map((trigger, index) => ({ id: `trigger_${index}`, question: triggerQuestion(trigger) }));
	const selection = settings.decision;
	const measured = triggerItems.map((item) => {
		const text = JSON.stringify(item.question);
		return {
			...item,
			tokens: tokenxEstimator(text),
			bytes: new TextEncoder().encode(JSON.stringify({ [item.id]: item.question })).byteLength,
		};
	});
	const largestByTokens = measured.reduce((largest, item) => (item.tokens > largest.tokens ? item : largest));
	const largestByBytes = measured.reduce((largest, item) => (item.bytes > largest.bytes ? item : largest));
	const sizingItems = [...new Set([largestByTokens, largestByBytes])];
	const sceneFits: SceneFits = (scene) =>
		sizingItems.every(({ id, question }) => decisionRequest(selection, { scene }, { [id]: question }).fits);
	const requestsFor = (scene: readonly string[]) =>
		packDecisions(
			triggerItems,
			(batch) => decisionRequest(selection, { scene }, Object.fromEntries(batch.map(({ id, question }) => [id, question]))),
			"A Semantic Trigger exceeds the bounded Decision Model request.",
		);
	const controller = new AbortController();
	const signal = input.signal === undefined ? controller.signal : AbortSignal.any([input.signal, controller.signal]);
	try {
		const scored = triggerItems.map((item) => ({ ...item, score: 0 }));
		const requests = sceneChunks(sceneFits, input.messages).flatMap(requestsFor);
		let next = 0;
		const worker = async () => {
			for (let batch = requests[next++]; batch !== undefined; batch = requests[next++]) {
				for (const [id, answer] of await requestDecisions({
					request: batch.request,
					questions: batch.questions,
					selection,
					fetch: input.fetch,
					signal,
				})) {
					if (answer.type !== "noul") throw new Error("Decision Model returned a malformed Semantic Trigger answer.");
					const item = scored.find((candidate) => candidate.id === id);
					if (item !== undefined) item.score = Math.max(item.score, answer.noul);
				}
			}
		};
		await Promise.all([worker(), worker()]);
		const matches = scored.map(
			({
				question: {
					instructions: { situation },
				},
				score,
			}) => ({ trigger: situation, score }),
		);
		return { available: true, threshold: settings.triggerThreshold, matches };
	} catch (error) {
		controller.abort();
		input.signal?.throwIfAborted();
		return {
			available: false,
			threshold: settings.triggerThreshold,
			fallbackReason: error instanceof Error ? error.message : "Semantic matching was unavailable.",
		};
	}
}
