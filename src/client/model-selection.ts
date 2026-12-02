export interface ModelSelectionProfile {
	readonly discoveryCatalog: readonly string[];
	readonly pinnedModels: readonly string[];
	readonly textOnlyModels: readonly string[];
}

export interface ProfileModelGroup<Profile extends ModelSelectionProfile = ModelSelectionProfile> {
	readonly profile: Profile;
	readonly known: string[];
	readonly custom: string | null;
}

// @approved
//  Opening the combobox is intentionally a small curated view. Once the user
// types, the complete advisory catalog becomes searchable without turning it
// into an allowlist; pinned IDs absent from discovery remain available too.
// Text-only marks stay listed so a mistaken mark is always reachable to undo.
function suggestModels(profile: ModelSelectionProfile, query: string) {
	const trimmed = query.trim();
	const curated = unique([...profile.pinnedModels, ...profile.textOnlyModels]);
	if (trimmed.length === 0) return { known: curated, custom: null };
	const lowered = trimmed.toLocaleLowerCase();
	const known = unique([...profile.discoveryCatalog, ...curated]).filter((model) =>
		model.toLocaleLowerCase().includes(lowered),
	);
	const exactIndex = known.indexOf(trimmed);
	if (exactIndex > 0) {
		known.splice(exactIndex, 1);
		known.unshift(trimmed);
	}
	return { known, custom: exactIndex === -1 ? trimmed : null };
}

export function orderProfileModelGroups<Profile extends ModelSelectionProfile>(
	profiles: readonly Profile[],
	query: string,
): ProfileModelGroup<Profile>[] {
	const trimmed = query.trim();
	const groups = profiles
		.map((profile) => ({ profile, ...suggestModels(profile, query) }))
		.filter(({ known, custom }) => known.length > 0 || custom !== null);
	if (trimmed.length === 0) return groups;
	const rank = (group: ProfileModelGroup<Profile>) =>
		group.known[0] === trimmed ? 0 : group.known.length > 0 ? 1 : 2;
	return groups.sort((left, right) => rank(left) - rank(right));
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
