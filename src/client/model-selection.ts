export interface ModelSelectionInput {
	readonly query: string;
	readonly discoveryCatalog: readonly string[];
	readonly pinnedModels: readonly string[];
	readonly textOnlyModels: readonly string[];
}

export function matchModelOptions(options: readonly string[], query: string): string[] {
	const trimmed = query.trim();
	if (trimmed.length === 0) return unique(options);
	const lowered = trimmed.toLocaleLowerCase();
	const matches = unique(options.filter((model) => model.toLocaleLowerCase().includes(lowered)));
	return matches.includes(trimmed) ? matches : [...matches, trimmed];
}

// @approved
//  Opening the combobox is intentionally a small curated view. Once the user
// types, the complete advisory catalog becomes searchable without turning it
// into an allowlist; pinned IDs absent from discovery remain available too.
// Text-only marks stay listed so a mistaken mark is always reachable to undo.
export function modelSuggestions(input: ModelSelectionInput): string[] {
	const curated = unique([...input.pinnedModels, ...input.textOnlyModels]);
	if (input.query.trim().length === 0) return curated;
	return matchModelOptions([...input.discoveryCatalog, ...curated], input.query);
}

export function commitModelId(value: string): string | null {
	const modelId = value.trim();
	return modelId.length === 0 ? null : modelId;
}

export function togglePinnedModel(
	pinnedModels: readonly string[],
	modelId: string,
	): string[] {
	const normalized = commitModelId(modelId);
	if (normalized === null) return [...pinnedModels];
	const existing = pinnedModels.indexOf(normalized);
	if (existing !== -1) return pinnedModels.filter((_, index) => index !== existing);
	return [...pinnedModels, normalized];
}

function unique(values: readonly string[]): string[] {
	const seen = new Set<string>();
	return values.filter((value) => {
		if (seen.has(value)) return false;
		seen.add(value);
		return true;
	});
}
