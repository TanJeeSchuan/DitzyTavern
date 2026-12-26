import type {
	CharacterCommand,
	CharacterDeletionImpact,
	CharacterDeletionResult,
	CharacterDefinition,
	CharacterLibrarySummary,
	CharacterSnapshot,
} from "../../shared/contract/character-library";

export type {
	CharacterCommand,
	CharacterDefinition,
	CharacterDeletionImpact,
	CharacterDeletionResult,
	CharacterLibrarySummary,
	CharacterSnapshot,
};

export type CharacterDeletionCommand = Extract<CharacterCommand, { type: "delete" }>;
export type CharacterMutationCommand = Exclude<CharacterCommand, { type: "delete" }>;

export interface CharacterLibraryModule {
	list(): CharacterLibrarySummary[];
	get(characterId: number): CharacterSnapshot | undefined;
	// Every mutation except creation requires the expected revision. All
	// commands except deletion return the authoritative updated Character;
	// deletion returns the typed result stating the deletion mode, because a
	// tombstoned or hard-deleted Character no longer has a snapshot. The
	// overloads keep every call site's return type precise.
	execute(command: CharacterDeletionCommand): CharacterDeletionResult;
	execute(command: CharacterMutationCommand): CharacterSnapshot;
	execute(command: CharacterCommand): CharacterSnapshot | CharacterDeletionResult;
}
