import type {
	ChatHistoryMessage,
	ChatHistoryPage,
	ChatHistoryVariant,
	ConversationGenerationSettings,
	ConversationSummary,
} from "../../shared/contract/conversation-schema";
import type { GenerationStatePayload } from "../../shared/contract/generation-events";
import type { GenerationSessionTarget } from "../generation-sessions";
import { boxes, boxSetups } from "./box-setups";

export const conversationSummary = (overrides: Partial<ConversationSummary> = {}): ConversationSummary => ({
	id: 1,
	name: "Seaside Letters",
	revision: 7,
	boxSetups,
	boxes,
	boxVersions: {},
	forkedFrom: null,
	background: null,
	cast: [],
	control: { humanParticipantId: null, modelParticipantId: null },
	controlValidity: { valid: false, reason: "missing-seat" },
	playable: false,
	capabilities: {
		compose: { available: false, reason: "conversation-not-playable" },
		generate: { available: false, reason: "conversation-not-playable" },
		swipe: { available: false, reason: "conversation-not-playable" },
	},
	activeGenerations: [],
	...overrides,
});

export const historyPage = ({
	page,
	...overrides
}: Omit<Partial<ChatHistoryPage>, "page"> & { page?: Partial<ChatHistoryPage["page"]> } = {}): ChatHistoryPage => ({
	conversationId: 7,
	name: "Lantern House",
	revision: 3,
	cast: [{ id: 1, position: 1, name: "Writer" }],
	page: { index: 1, pageSize: 2, totalMessages: 4, totalPages: 2, hasOlder: true, hasNewer: false, ...page },
	messages: [],
	...overrides,
});

const timestamp = "2026-01-01T00:00:00.000Z";

export const historyVariant = (overrides: Partial<ChatHistoryVariant> = {}): ChatHistoryVariant => ({
	id: 100,
	position: 1,
	content: "Once",
	empty: false,
	hasReasoning: false,
	selected: true,
	timestamp,
	...overrides,
});

export const historyMessage = (overrides: Partial<ChatHistoryMessage> = {}): ChatHistoryMessage => ({
	id: 10,
	position: 1,
	timestamp,
	authorRole: "model",
	modelParticipantIdAtCreation: null,
	continuable: true,
	swipe: { eligible: true, reason: null },
	author: { participantId: 1, capturedName: "Writer", inCast: true },
	variants: [historyVariant()],
	moves: {},
	...overrides,
});

export const generationTarget = (generationId: number, overrides: Partial<GenerationSessionTarget> = {}): GenerationSessionTarget => ({
	generationId,
	messageId: 900 + generationId,
	variantId: 9_000 + generationId,
	...overrides,
});

export const generationSettings = (overrides: Partial<ConversationGenerationSettings> = {}): ConversationGenerationSettings => ({
	connectionProfileId: 7,
	modelId: "deepseek-chat",
	temperature: null,
	topP: null,
	frequencyPenalty: null,
	presencePenalty: null,
	contextLimit: 32768,
	responseBudget: 1024,
	safetyAllowance: 500,
	siblingGenerationLimit: 4,
	continuationStrategy: "instruction",
	continuationInstruction: "Continue the narrative naturally without repeating the previous text.",
	continuationPrefillSuffix: "",
	repeatedImagePlacement: "last",
	thinkingEffort: null,
	requestOverrides: { "chat-completions": {}, responses: {}, "anthropic-messages": {} },
	...overrides,
});

export const stateSnapshot = (
	overrides: Partial<Pick<GenerationStatePayload, "content" | "reasoning" | "latestEventId">>,
): GenerationStatePayload => ({
	outcome: "active-state",
	...generationTarget(7),
	conversationId: 42,
	content: "",
	reasoning: "",
	latestEventId: 0,
	status: "active",
	...overrides,
});

export type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export const installFetch = (handler: FetchHandler): void => {
	globalThis.fetch = Object.assign(handler, { preconnect: () => {} });
};
