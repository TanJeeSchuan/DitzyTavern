import { Type, type Static } from "@sinclair/typebox";
import {
	boxCatchUp,
	boxSlotStatus,
	invalidOutcome,
	numericWire,
	thinkingEffort,
	MessageId,
	VariantId,
	ParticipantKey,
} from "@/box-sdk/shared";

// @approved
//  A Writer override reaches storage through `set-box-record`, so the record
// schema is what rejects a blank claim, attribution or person label.
const memoryText = Type.String({ minLength: 1, maxLength: 1024, pattern: "\\S" });
export const memoryCandidate = Type.Object({
	claim: memoryText,
	attribution: memoryText,
	people: Type.Array(Type.String({ pattern: "\\S" }), { uniqueItems: true }),
	evidence: Type.Array(Type.Object({ messageId: MessageId, excerpt: Type.String({ maxLength: 1024 }) }), { maxItems: 3 }),
	judgment: Type.Object({
		support: Type.Union([Type.Literal("supported"), Type.Literal("contradicted"), Type.Literal("not_established")]),
		attribution: Type.Union([Type.Literal("correct"), Type.Literal("misattributed"), Type.Literal("unclear")]),
		usefulness: Type.Union([Type.Literal("retain"), Type.Literal("omit")]),
		probabilities: Type.Record(Type.String(), Type.Number()),
		confidence: Type.Object({
			support: Type.Optional(Type.Number()),
			attribution: Type.Optional(Type.Number()),
			usefulness: Type.Optional(Type.Number()),
		}),
	}),
	writerMaintained: Type.Optional(Type.Boolean()),
});
export type MemoryCandidateJudgment = Static<typeof memoryCandidate>;
/** @approved One Variant's Memory record: the claims its digest kept, or the Writer's whole corrected list. */
export const memoryRecord = Type.Object({ claims: Type.Array(memoryCandidate) });
export type MemoryRecord = Static<typeof memoryRecord>;
export const memoryPerson = Type.String({ minLength: 1, maxLength: 1024 });
const memoryIdentity = Type.Union([
	Type.Object({ kind: Type.Literal("themselves") }),
	Type.Object({ kind: Type.Literal("excluded") }),
	Type.Object({ kind: Type.Literal("plays"), person: memoryPerson }),
]);
export type MemoryIdentity = Static<typeof memoryIdentity>;
const memoryIdentities = Type.Record(ParticipantKey, memoryIdentity);
export type MemoryIdentities = Static<typeof memoryIdentities>;
export const memoryIdentityCommand = Type.Object({
	expectedRevision: Type.String(),
	participantId: Type.Integer(),
	identity: memoryIdentity,
});
export type MemoryIdentityCommand = Static<typeof memoryIdentityCommand>;
const memoryLabelMerge = Type.Object({ from: Type.String(), to: Type.String() });
export type MemoryLabelMerge = Static<typeof memoryLabelMerge>;
const memoryLabelMerges = Type.Array(memoryLabelMerge);
// @approved
//  One Variant as the Memories panel lists it: its effective claims as stored
// (labels apply when shown) and its slot status.
const memorySource = Type.Object({
	messageId: MessageId,
	variantId: VariantId,
	selected: Type.Boolean(),
	claims: Type.Union([Type.Array(memoryCandidate), Type.Null()]),
	status: boxSlotStatus,
});
export type MemorySourceView = Static<typeof memorySource>;
// @approved
//  `digestReady` reports whether Memory's Decision Model is selected and
// `embeddingReady` whether an embedding model is, without which no claim is
// recalled.
export const conversationMemories = Type.Object({
	labelRevision: Type.String(),
	identities: memoryIdentities,
	cast: Type.Array(Type.Object({ id: Type.Integer(), names: Type.Array(Type.String(), { minItems: 1, uniqueItems: true }) })),
	labelMerges: memoryLabelMerges,
	sources: Type.Array(memorySource),
	path: Type.Array(
		Type.Object({
			messageId: MessageId,
			author: Type.Union([Type.String(), Type.Null()]),
			authorParticipantId: Type.Union([Type.Integer(), Type.Null()]),
		}),
	),
	digestReady: Type.Boolean(),
	embeddingReady: Type.Boolean(),
	catchUp: Type.Union([boxCatchUp, Type.Null()]),
});
export type ConversationMemories = Static<typeof conversationMemories>;
export const memoryLabelMergeCommand = Type.Object({
	expectedRevision: Type.String(),
	labels: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true }),
	destination: Type.String({ minLength: 1, maxLength: 1024 }),
});
export type MemoryLabelMergeCommand = Static<typeof memoryLabelMergeCommand>;
export const memoryLabelsMerged = Type.Object({ outcome: Type.Literal("applied"), memories: conversationMemories });
export const memoryLabelsConflict = Type.Object({ outcome: Type.Literal("conflict"), memories: conversationMemories });
export const memoryConversationIdParams = Type.Object({ id: numericWire });

export const conversationMemoryAllowance = Type.Object({ revision: Type.String(), allowance: Type.Integer(), note: Type.String() });
export const conversationMemoryAllowanceCommand = Type.Object({ expectedRevision: Type.String(), allowance: Type.Integer() });
export type ConversationMemoryAllowanceCommand = Static<typeof conversationMemoryAllowanceCommand>;
export const conversationMemoryNoteCommand = Type.Object({ expectedRevision: Type.String(), note: Type.String() });
export const conversationMemoryAllowanceApplied = Type.Object({ outcome: Type.Literal("applied"), settings: conversationMemoryAllowance });
export const conversationMemoryAllowanceConflict = Type.Object({
	outcome: Type.Literal("conflict"),
	expectedRevision: Type.String(),
	actualRevision: Type.String(),
	currentSettings: conversationMemoryAllowance,
});
export type ConversationMemoryAllowance = Static<typeof conversationMemoryAllowance>;
// @approved
//  Memory's stored per-Chat values in conversation_data under `box:memory`;
// each key's row carries the revision.
export const memoryChatSettings = Type.Omit(conversationMemoryAllowance, ["revision"]);
export const memoryLabels = Type.Object({ identities: memoryIdentities, merges: memoryLabelMerges });

export const memoryExtractionCandidate = Type.Object(
	{
		claim: Type.String(),
		attribution: Type.String(),
		people: Type.Array(Type.String()),
		evidence: Type.Array(Type.Object({ messageId: Type.Integer(), excerpt: Type.String() }, { additionalProperties: false })),
	},
	{ additionalProperties: false },
);
/** A reply as it is read: each candidate is then checked alone, so a malformed one costs only itself. */
export const memoryExtractionReply = Type.Object({ candidates: Type.Array(Type.Unknown()) });
export const memoryExtractionResponse = Type.Object(
	{ candidates: Type.Array(memoryExtractionCandidate, { maxItems: 16 }) },
	{ additionalProperties: false },
);
export type MemoryExtractionResponse = Static<typeof memoryExtractionResponse>;
export type MemoryCandidate = MemoryExtractionResponse["candidates"][number];
/** @approved A Message as extraction reads it: `speaker` is its captured author name. */
export type CapturedMemoryMessage = { readonly messageId: number; readonly speaker: string | null; readonly content: string };

// @approved
//  The Conversation memory command families' modeled error unions: the
// composed 409/422 envelopes each route declares, so the client decodes an
// error body against exactly the union its route models.
export const memoryLabelsCommandErrors = Type.Union([memoryLabelsConflict, invalidOutcome]);
export const memoryAllowanceCommandErrors = Type.Union([conversationMemoryAllowanceConflict, invalidOutcome]);

// @approved
//  The stored Memory Settings value, kept in library_data under `box:memory`.
// Memory's Decision Model is the host's selection for the Box.
export const memorySettingsValue = Type.Object({
	extractionProfileId: Type.Union([Type.Integer(), Type.Null()]),
	extractionModel: Type.String(),
	thinkingEffort,
	contextLimit: Type.Integer(),
	outputReserve: Type.Integer(),
	safetyAllowance: Type.Integer(),
	retainProbabilityMinimum: Type.Number(),
	recallRelevanceMinimum: Type.Number(),
	embeddingProfileId: Type.Union([Type.Integer(), Type.Null()]),
	embeddingModel: Type.String(),
});
export type MemorySettingsValue = Static<typeof memorySettingsValue>;
export const memorySettingsResponse = Type.Composite([memorySettingsValue, Type.Object({ revision: Type.Integer() })]);
export type MemorySettingsPayload = Static<typeof memorySettingsResponse>;

export const memorySettingsApplied = Type.Object({ outcome: Type.Literal("applied"), settings: memorySettingsResponse });
export const memorySettingsConflict = Type.Object({
	outcome: Type.Literal("conflict"),
	expectedRevision: Type.Integer(),
	actualRevision: Type.Integer(),
	currentSettings: memorySettingsResponse,
});

// @approved
//  The Memory Settings command route's modeled error union: the composed
// 409/422 envelopes the command route declares, so the client decodes an
// error body against exactly that union.
export const memorySettingsCommandErrors = Type.Union([memorySettingsConflict, invalidOutcome]);
export const memorySettingsCommandBody = Type.Composite([Type.Object({ expectedRevision: Type.Integer() }), memorySettingsValue]);
export type MemorySettingsCommand = Static<typeof memorySettingsCommandBody>;

const memoryRelevanceScore = Type.Union([
	Type.Literal("irrelevant"),
	Type.Literal("incidental"),
	Type.Literal("useful"),
	Type.Literal("central"),
]);

// @approved
//  How far recall took a claim: `admitted` ones were offered to the prompt,
// where the host's admission of their text decides the rest.
const memoryAdmissionReason = Type.Union([
	Type.Literal("admitted"),
	Type.Literal("not-retained"),
	Type.Literal("duplicate-rendering"),
	Type.Literal("request-limit"),
]);

const memoryRecallCandidate = Type.Object(
	{
		identity: Type.String(),
		messageId: MessageId,
		variantId: VariantId,
		writer: Type.Boolean(),
		sourceChanged: Type.Boolean(),
		claimIndex: Type.Integer(),
		sourcePosition: Type.Integer(),
		semanticSimilarity: Type.Union([Type.Number(), Type.Null()]),
		semanticRank: Type.Union([Type.Integer(), Type.Null()]),
		recentRank: Type.Union([Type.Integer(), Type.Null()]),
		relevance: Type.Union([memoryRelevanceScore, Type.Null()]),
		relevanceScore: Type.Union([Type.Number(), Type.Null()]),
		admission: memoryAdmissionReason,
	},
	{ additionalProperties: false },
);

/** @approved Memory's trace: what recall read and how it ranked each claim. The host keeps the text it admitted beside it. */
export const memoryActivationRecord = Type.Object({
	state: Type.Union([
		Type.Literal("allowance-zero"),
		Type.Literal("empty"),
		Type.Literal("rebuilding"),
		Type.Literal("partial"),
		Type.Literal("ready"),
		Type.Literal("source-failed"),
		Type.Literal("unconfigured"),
	]),
	allowance: Type.Integer(),
	eligibleSourceCount: Type.Integer(),
	readyRecordCount: Type.Integer(),
	embeddingModel: Type.String(),
	embeddingDeadlineMs: Type.Integer(),
	decisionProfileName: Type.Union([Type.String(), Type.Null()]),
	decisionModel: Type.String(),
	decisionConfigured: Type.Boolean(),
	relevanceMinimum: Type.Number(),
	pendingSourceCount: Type.Integer(),
	failedSourceCount: Type.Integer(),
	sourceSnapshotFingerprint: Type.String(),
	embeddingConfigurationFingerprint: Type.String(),
	scanMessageIds: Type.Array(MessageId),
	scanTruncated: Type.Boolean(),
	scene: Type.String(),
	semanticShortlistCount: Type.Integer(),
	recentShortlistCount: Type.Integer(),
	candidates: Type.Array(memoryRecallCandidate, { maxItems: 64 }),
});

export type MemoryActivationRecord = Static<typeof memoryActivationRecord>;
export type MemoryRecallCandidateRecord = Static<typeof memoryRecallCandidate>;

// @approved
//  Which Messages and Variants a trace cites are still in the Chat, so its
// view links only to those. Each list is comma-separated ids.
const idList = Type.String({ pattern: "^(\\d+(,\\d+)*)?$" });
export const memorySourcesQuery = Type.Object({ messageIds: idList, variantIds: idList });
const publicClaim = Type.Pick(memoryCandidate, ["claim", "attribution", "people", "evidence"]);
export const memorySources = Type.Object({
	messageIds: Type.Array(Type.Integer()),
	variantIds: Type.Array(Type.Integer()),
	records: Type.Array(Type.Object({ variantId: VariantId, fingerprint: Type.String(), claims: Type.Array(publicClaim) })),
});
export type MemorySources = Static<typeof memorySources>;

// @approved
//  Memory's Exports, which another Box's route handler reads through the
// `exportsOf` its routes receive. Both answer from the effective Claims on the Selected
// narrative path, resolved under the Chat's Cast labels exactly as the
// Memories panel resolves them: identities and label merges apply to the
// answer, never to stored records. `people` takes no input, so its input
// schema is `undefined` itself, as is the input for `selectedClaims`.
export const memoryExportInput = Type.Undefined();
/** @approved The output contract for Memory's `people()` Export. */
export const memoryPeople = Type.Array(Type.String());
export type MemoryPeople = Static<typeof memoryPeople>;
export const memorySelectedClaims = Type.Array(Type.Object({ messageId: MessageId, ...publicClaim.properties }));
export type MemorySelectedClaims = Static<typeof memorySelectedClaims>;
