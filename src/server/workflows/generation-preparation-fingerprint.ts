import { fingerprintBoxes } from "../box/registry";
import type { PreparationSnapshot } from "./generate-capture";

const loreFingerprintOf = (lore: PreparationSnapshot["lore"]) => {
	if (lore === null) return null;
	const { allowance, scanMessages, eligibleUses, books, semanticSettings } = lore;
	const { decisionProfileId, triggerThreshold, decisionModel, decisionStateTokenLimit } = semanticSettings;
	return { allowance, scanMessages, eligibleUses, books, decisionProfileId, triggerThreshold, decisionModel, decisionStateTokenLimit };
};

export const generationPreparationFingerprint = (snapshot: PreparationSnapshot): string => {
	const fields = {
		conversationId: snapshot.conversationId,
		target: snapshot.target,
		seed: snapshot.seed,
		settings: snapshot.settings,
		connection: snapshot.connection,
		recipe: snapshot.recipe,
		formatting: snapshot.formatting,
		derivation: snapshot.derivation,
		pendingHumanText: snapshot.pendingHumanText,
		semanticTriggerRevision: snapshot.semanticTriggerRevision,
		boxWarnings: snapshot.boxWarnings,
		lore: loreFingerprintOf(snapshot.lore),
		boxes: fingerprintBoxes(snapshot.boxes),
		boxImages: [...snapshot.boxImages]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([reference, { label, hashes }]) => [reference, { label, hashes: [...hashes].sort() }]),
		macroState: [...snapshot.macroState.entries()].sort(([left], [right]) => left.localeCompare(right)),
	};
	return JSON.stringify(fields satisfies Record<keyof PreparationSnapshot, (typeof fields)[keyof typeof fields]>);
};
