import type { GenerationFailureKind } from "../../shared/contract/generation-events";
import type { StoredGenerationIntent } from "../../shared/contract/generation-intent";
import type { BoxRecords, BoxTraces } from "../../shared/contract/box-generation";
import type { Static } from "@sinclair/typebox";
import type { artifactMetadata } from "../../shared/contract/chat-import";
import type {
	CastParticipant,
	ConversationAction as SharedConversationAction,
	ConversationControlValidity,
	ConversationGenerationSettings,
	ConversationSummary,
	GenerationBudgetInspection,
	GenerationFormattingContext,
	GenerationTarget,
	MessageSwipeEligibility,
	ParticipantDefinition,
	PromptPlan,
} from "../../shared/contract/conversation-schema";
import type { MacroVariableWrite } from "../../shared/contract/macro-variable-write";
import type { LoreActivationRecord } from "../../shared/contract/lore-activation";

export type {
	ActiveGenerationDetails,
	CapabilityAvailability,
	CastParticipant as CastParticipantSnapshot,
	ChatHistoryAuthorStamp as AuthorStampSnapshot,
	ChatHistoryMessage,
	ChatHistoryPage,
	ChatHistoryVariant,
	ConversationCapabilities,
	ConversationControl as ConversationControlSnapshot,
	ConversationControlValidity,
	ConversationDataScope,
	ConversationGenerationSettings,
	ConversationSummary,
	HistoricalControlSnapshot,
	MessageSwipeEligibility,
	ParticipantDefinition,
	VariantDetails,
	VariantText,
} from "../../shared/contract/conversation-schema";

// Public contract of the deep Conversation seam. The module owns Cast,
// Control, Messages, Variants, authorship, and derived capabilities;
// callers see only these types plus command execution outcomes.

export interface ConversationDataEntry {
	namespace: string;
	key: string;
	value: string;
}

export type { GenerationJsonObject as GenerationRequestOverrides } from "../../shared/contract/json-value";

// Suffixes are intentionally a closed set. They are request-time formatting
// choices, not authored Conversation content. The domain alias stays derived
// from the canonical declaration it rides on.
export type ContinuationPrefillSuffix = ConversationGenerationSettings["continuationPrefillSuffix"];

// Narrowing for the on-demand Conversation data read. The filter is
// vocabulary-free: namespace and key strings pass through uninterpreted, so
// the owning domain (the import adapter, etc.) keeps deciding their meaning.
export interface ConversationDataReadFilter {
	// Restrict to one namespace; omitted reads every namespace.
	namespace?: string | undefined;
	// Restrict to an explicit key set; omit to read every key. An empty set reads none.
	keys?: readonly string[] | undefined;
}

// The narrow Conversation-scoped data read: the Conversation's name plus
// the (namespace, key) entries matching the filter. The full snapshot is
// the heavy read; this is the deliberate on-demand read for detail
// operations like Import Details provenance.
export interface ConversationDataRead {
	name: string;
	entries: ConversationDataEntry[];
}

export interface SelectedHistoryReadRequest {
	conversationData?: boolean;
	ids?: readonly number[];
	position?: number | undefined;
	targetMessageId?: number | undefined;
	conversationDataNamespace?: string | undefined;
	conversationDataKeyPrefix?: string | undefined;
}

// @approved
// Generic filesystem artifact ownership seed. The metadata row commits
// atomically with the Conversation through the creation seam; the exact
// bytes live outside SQLite under the caller-provided unique managed
// relative path and are never automatically deleted. Identity is unique per
// Conversation by (namespace, key).
//  Derived from the canonical shared artifact metadata schema so the
// creation seam and the Chat Import wire contract cannot drift.
export type ConversationArtifactSeed = Static<typeof artifactMetadata>;

export type ParticipantRemovalEligibility = CastParticipant["removal"];
export type ControlValidityReason = NonNullable<ConversationControlValidity["reason"]>;
export type MessageSwipeBlockReason = Extract<MessageSwipeEligibility, { eligible: false }>["reason"];

export interface ChatHistoryPageRequest {
	aroundMessageId?: number;
	// 1-based page within the stable position-ordered chronology, counted
	// backward from the newest Message (page 1 = latest window).
	page?: number;
	// Page size; bounded by the module default and maximum.
	pageSize?: number;
}

// Only server-owned Character forks can supply sourceCharacterId.
export type ConversationAction =
	| Exclude<SharedConversationAction, { type: "add-participant" }>
	| (Extract<SharedConversationAction, { type: "add-participant" }> & {
			sourceCharacterId?: number | undefined;
	  });

export interface ConversationCommand {
	conversationId: number;
	expectedRevision: number;
	action: ConversationAction;
}

// Captured, provider-neutral input stored with an Active Generation. The
// domain treats the plan/settings/connection values as opaque JSON so this
// seam never imports provider protocol types.
export interface GenerationAcceptanceCapture {
	seed: string;
	boxRecords?: BoxRecords;
	conversationId: number;
	timestamp: string;
	humanParticipantId: number;
	modelParticipantId: number;
	capturedHumanName: string;
	capturedModelName: string;
	modelId: string;
	promptPlan: PromptPlan;
	promptInspection: GenerationBudgetInspection;
	/** Captured server-owned lore evidence retained with the terminal Variant. */
	loreActivation?: LoreActivationRecord | null;
	boxTraces?: BoxTraces;
	provenance?: ConversationDataEntry | undefined;
	// Captured macro state belongs to this originating preset and is attached to the target only
	// when its Variant is retained. Direct domain callers may omit it for non-macro generations.
	macro?: { readonly presetId: number; readonly writes: readonly MacroVariableWrite[] };
}

export type CapturedGenerationTarget =
	| (Extract<GenerationTarget, { kind: "send" }> & { readonly reuseHumanMessageId?: number | undefined })
	| (Extract<GenerationTarget, { kind: "continuation" }> & {
			readonly precedingMessageId: number;
			readonly precedingVariantId: number;
			readonly intent: Extract<StoredGenerationIntent, { type: "continuation" }>;
	  })
	| Extract<GenerationTarget, { kind: "sibling" }>;

export type GenerationAcceptanceTarget =
	| Extract<CapturedGenerationTarget, { kind: "sibling" }>
	| (Exclude<CapturedGenerationTarget, { kind: "sibling" }> & { readonly expectedRevision: number });

export interface AcceptedGeneration {
	generationId: number;
	humanMessageId: number | null;
	messageId: number;
	provisionalVariantId: number;
	priorVariantId: number | null;
	conversation: ConversationSummary;
}

export interface ResolveGenerationInput {
	conversationId: number;
	generationId: number;
	timestamp: string;
	content: string;
	reasoning?: string | undefined;
	data?: readonly ConversationDataEntry[] | undefined;
}

/** @approved The only local terminal causes used by startup and graceful shutdown. */
export type GenerationRecoveryCause = "server-restart" | "server-shutdown";

// Explicit Stop is a server-owned lifecycle transition. The checkpoint is
// read from the Active Generation row, so a client cannot forge partial
// output or target another Conversation's Generation.
export interface StopGenerationInput {
	cause: GenerationFailureKind | "user-stop" | GenerationRecoveryCause;
	conversationId: number;
	generationId: number;
	timestamp?: string | undefined;
}

// Stop All is one Conversation-owned lifecycle transition. The target set is
// read inside the same transaction that resolves/removes every active target,
// so callers never observe a partially stopped response position.
export interface StopGenerationsInput {
	conversationId: number;
	timestamp?: string | undefined;
}

export interface StoppedGenerations {
	generationIds: number[];
	conversation: ConversationSummary;
}

// Checkpointing is mutable execution state, not a Conversation edit. The
// latest event position is monotonic so a delayed write cannot regress a
// crash-recovery boundary.
/** @approved Each stream's text since the previous checkpoint, and the stream length it starts at. */
export interface CheckpointGenerationInput {
	conversationId: number;
	generationId: number;
	contentOffset: number;
	contentDelta: string;
	reasoningOffset: number;
	reasoningDelta: string;
	latestEventId: number;
	timestamp?: string | undefined;
}

export interface ConversationCreationVariant {
	content: string;
	timestamp: string;
	selected: boolean;
	data?: readonly ConversationDataEntry[];
}

export interface ConversationCreationMessage {
	timestamp: string;
	variants: readonly ConversationCreationVariant[];
	// Immutable Author Stamp for explicit history: references the authoring
	// Participant by its zero-based seed order (see ConversationParticipantSeed).
	// Preservation records without a resolved author omit this, mirroring the
	// null stamp allowed by the snapshot. Never carries historical Control
	// context: only native generation captures a pair.
	authorParticipantIndex?: number | undefined;
	data?: readonly ConversationDataEntry[];
}

// One ordered Cast entry. Either an ad-hoc complete Definition or the
// already-resolved fork of a Character (with immutable provenance).
export interface ConversationParticipantSeed {
	definition: ParticipantDefinition;
	sourceCharacterId?: number | undefined;
}

// Seats reference Cast entries by their zero-based seed order. Both seats
// are required for native creation; a partial assignment (one seat only) is
// the narrow incomplete-import exception that reserves the first resolved
// Participant's seat before the missing seat is filled by adding the second.
// No seat at all preserves an empty archive without fabricating Control.
export interface ConversationControlSeed {
	human?: number | undefined;
	model?: number | undefined;
}

export interface ConversationCreationInput {
	name: string;
	participants?: readonly ConversationParticipantSeed[];
	control?: ConversationControlSeed | undefined;
	messages?: readonly ConversationCreationMessage[];
	data?: readonly ConversationDataEntry[];
	// Filesystem artifact metadata committed with the Conversation. The
	// physical bytes themselves are placed by the caller before creation
	// and are never part of ordinary Conversation snapshots.
	artifacts?: readonly ConversationArtifactSeed[];
	// Base time for Conversations whose history does not carry timestamps.
	createdAt?: string | undefined;
	// Native creation captures the initiating client's formatting context for
	// the one opening assembly; imported/preservation records leave it unset.
	formatting?: GenerationFormattingContext | undefined;
}
