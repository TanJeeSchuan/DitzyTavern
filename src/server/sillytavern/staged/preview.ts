import type { Database } from "bun:sqlite";
import { createCharacterLibraryModule, type CharacterLibrarySummary } from "../../character-library";
import type { SillyTavernDecodedImportSource, SillyTavernExactAuthor } from "../adapter";
import { findPriorImportsBySource } from "../prior-imports";
import { groupImportedAuthors } from "../import-projection";
import { UNKNOWN_IMPORTED_AUTHOR_NAME } from "../../../shared/imported-author";
import type { ChatImportGroup, ChatImportSuggestion } from "../../../shared/contract/chat-import";

type SuggestionMatchKind = ChatImportSuggestion["match"];

// @approved
//  Name-only matching: SillyTavern roles, header fields, avatar data,
// Message content, and `is_user` never influence a Character candidate.
const levenshtein = (a: string, b: string): number => {
	/** @approved Both rows hold b.length + 1 cells, and j never passes b.length. */
	const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i += 1) {
		const current = [i];
		for (let j = 1; j <= b.length; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + cost);
		}
		previous.splice(0, previous.length, ...current);
	}
	return previous[b.length]!;
};

const suggestionTier = (candidateName: string, key: string): SuggestionMatchKind | null => {
	if (candidateName === key) return "exact";
	if (candidateName.toLocaleLowerCase() === key.toLocaleLowerCase()) {
		return "case-insensitive";
	}
	// @approved
	//  Fuzzy tier: a bounded normalized edit distance. Names too dissimilar
	// never cross into the suggestion set.
	const threshold = Math.max(1, Math.floor(Math.max(candidateName.length, key.length) * 0.25));
	return levenshtein(candidateName, key) <= threshold ? "fuzzy" : null;
};

const tierRank = (tier: SuggestionMatchKind): number => (tier === "exact" ? 0 : tier === "case-insensitive" ? 1 : 2);

// @approved
//  Picks the strongest candidate by exact, then case-insensitive, then fuzzy
// tier. The library list is already library-ordered (pinned, then name,
// then id), so the first candidate of the winning tier is the strongest.
const strongestSuggestion = (key: string, characters: readonly CharacterLibrarySummary[]): ChatImportSuggestion | null => {
	let best: ChatImportSuggestion | null = null;
	for (const character of characters) {
		const tier = suggestionTier(character.name, key);
		if (tier === null) continue;
		if (best === null || tierRank(tier) < tierRank(best.match)) {
			best = { characterId: character.id, name: character.name, match: tier };
		}
	}
	return best;
};

const buildGroups = (authors: readonly SillyTavernExactAuthor[], characters: readonly CharacterLibrarySummary[]): ChatImportGroup[] =>
	groupImportedAuthors(authors).map((group) => ({
		// @approved
		//  The single blank group keyed as the empty string; every other
		// group keeps its trimmed captured author string.
		key: group.key ?? "",
		isBlank: group.key === null,
		messagePositions: group.positions,
		messageVariantCounts: group.variantCounts,
		participantNameDefault: group.key ?? UNKNOWN_IMPORTED_AUTHOR_NAME,
		suggestion: group.key === null ? null : strongestSuggestion(group.key, characters),
	}));

export const buildPreviewDetails = (
	database: Database,
	{ report, authors }: Pick<SillyTavernDecodedImportSource, "report" | "authors">,
) => {
	const characters = createCharacterLibraryModule(database).list();
	const matches = findPriorImportsBySource(database, report.source);
	return {
		integrity: report.source.integrity ?? null,
		counts: { ...report.counts },
		warnings: [...report.warnings],
		groups: buildGroups(authors, characters),
		duplicates: matches,
	};
};
