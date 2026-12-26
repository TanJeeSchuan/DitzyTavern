import type { PromptChannels } from "../../shared/contract/prompt-schema";
import type { PromptPresetSlot } from "../../shared/contract/prompt-preset";
import type { PromptHistoryRole } from "../../shared/contract/conversation-schema";
import type { AttemptEnvironment } from "../../shared/prompt-macro-engine";
import type { PromptImageResolution } from "./images";
import type { BoxItems } from "../box/registry";
import type { SystemPlacement } from "../connection-settings/types";

export type { MacroAttemptState } from "../../shared/prompt-macro-engine";
export type { GenerationIntent, PromptBlock, PromptImage, PromptPlan, PromptWarning } from "../../shared/contract/conversation-schema";

// A Definition as the compiler consumes it. The Prompt is the canonical
// shared contract, so callers pass Conversation-local and library
// Definitions through without translation while the compiler stays
// independent of both seams.
export interface CompilePromptDefinition {
	name: string;
	prompt: PromptChannels;
	sendAppearanceImages: boolean;
}

/** A captured, already-admitted lore entry. Matching is owned by the lore domain. */
export interface PromptLoreEntry {
	readonly content: string;
	readonly always?: boolean;
	readonly priority?: number;
	readonly bookOrder?: number;
	readonly entryOrder?: number;
	/** Stable source identity retained for activation-budget evidence. */
	readonly bookId?: number;
	readonly entryId?: number;
}

// Each entry carries final text from a selected Variant. The compiler never
// expands it. The immutable Author Stamp supplies the name when available.
export type PromptContextEntry = {
	speakerName: string | null;
	content: string;
	// Null when neither current nor historical Control identifies the author,
	// as in a preservation import or after a Participant has changed seats.
	role: PromptHistoryRole;
};

export type LiteralPromptMessage = { content: string; role: Exclude<PromptHistoryRole, null> };

export interface CompilePromptInput {
	/** What each Box with an enabled block contributed, captured before compilation. */
	boxes: BoxItems;
	/** The Boxes whose captured version renders its block with no items. */
	alwaysRender?: ReadonlySet<string>;
	human: CompilePromptDefinition;
	model: CompilePromptDefinition;
	castAppearance?: readonly (CompilePromptDefinition & { otherName: string })[];
	context?: readonly PromptContextEntry[];
	readonly trailingMessages?: readonly LiteralPromptMessage[];
	// The selected Prompt Preset's ordered recipe. It decides which blocks the
	// plan contains and in what order; the compiler holds no order of its own.
	recipe: readonly PromptPresetSlot[];
	/** Captured lore selected by the generation workflow; rendered literally. */
	lore: readonly PromptLoreEntry[];
	// Captured once for one assembly. Environment and state are one invariant:
	// budget recompilation must reuse both or create both together.
	attempt: AttemptEnvironment;
	/** How References are resolved once Prompt Macros have expanded, mapped to
	 * the attempt's effective sending policy. */
	images: PromptImageResolution;
	/** How system blocks are laid out; absent, the plan keeps the recipe's order and roles. */
	systemPlacement?: SystemPlacement;
}
