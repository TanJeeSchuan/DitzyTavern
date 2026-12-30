import {
	acceptOpeningSibling,
	checkpointFromStart,
	createConversationWithHistory,
	participantSeed,
	participantDefinition as adHoc,
} from "../test-fixtures/conversation";
import { readChatHistory, readVariantText } from ".";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openInitializedDatabase } from "../database/database";
import { DEFAULT_HISTORY_PAGE_SIZE, MAX_HISTORY_PAGE_SIZE } from ".";
import type { ConversationCreationInput } from ".";

// Paginated history read model tests: stable chronological pages, lightweight
// payloads (heavy provenance excluded), resolved Author Stamps, preserved
// Variant order and selected state, and page-boundary behavior. These run
// straight against the public Conversation read seam on a real migrated
// temporary SQLite database.

const messageInput = (timestamp: string, variantContents: string[]) => ({
	timestamp,
	variants: variantContents.map((content, index) => ({
		content,
		timestamp,
		selected: index === 0,
	})),
});

describe("Conversation paginated history", () => {
	let database: Database;
	let conversation: Database;

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
		conversation = database;
	});
	afterEach(() => {
		database.close();
	});

	const createHistoryChat = (count: number, overrides: Partial<ConversationCreationInput> = {}) =>
		createConversationWithHistory(conversation, {
			name: "History Chat",
			participants: [{ definition: adHoc("Writer") }, { definition: adHoc("Maren Voss") }],
			control: { human: 0, model: 1 },
			messages: Array.from({ length: count }, (_, index) =>
				messageInput(new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), [`Message ${index + 1}`]),
			),
			...overrides,
		});

	test("serves stable chronological pages with lightweight fields only", () => {
		const chat = createHistoryChat(6);

		// Page 1 is the latest window of history; each served page is still
		// chronological by creation order.
		const first = readChatHistory(conversation, chat.id, { page: 1, pageSize: 4 });
		expect(first).toBeDefined();
		expect(first?.page).toEqual({
			index: 1,
			pageSize: 4,
			totalMessages: 6,
			totalPages: 2,
			hasOlder: true,
			hasNewer: false,
		});
		expect(first?.messages.map((message) => message.position)).toEqual([3, 4, 5, 6]);
		expect(first?.messages.map((message) => message.timestamp)).toEqual([
			"2026-01-01T00:02:00.000Z",
			"2026-01-01T00:03:00.000Z",
			"2026-01-01T00:04:00.000Z",
			"2026-01-01T00:05:00.000Z",
		]);

		const second = readChatHistory(conversation, chat.id, { page: 2, pageSize: 4 });
		expect(second?.page.hasOlder).toBe(false);
		expect(second?.page.hasNewer).toBe(true);
		expect(second?.messages.map((message) => message.position)).toEqual([1, 2]);
	});

	test("aroundMessageId selects the fixed tail-counted page, including boundaries and sparse positions", () => {
		const chat = createHistoryChat(11);
		const other = createHistoryChat(1);
		database.run("UPDATE messages SET position = position * 3 + 100 WHERE conversation_id = ?", [chat.id]);
		const all = readChatHistory(conversation, chat.id, { pageSize: 20 })!.messages;
		for (const [offset, index, positions] of [
			[0, 3, [103, 106, 109]],
			[2, 3, [103, 106, 109]],
			[3, 2, [112, 115, 118, 121]],
			[6, 2, [112, 115, 118, 121]],
			[7, 1, [124, 127, 130, 133]],
			[10, 1, [124, 127, 130, 133]],
		] as const) {
			const around = readChatHistory(conversation, chat.id, { aroundMessageId: all[offset]!.id, pageSize: 4 });
			expect(around?.page.index).toBe(index);
			expect(around?.messages.map((message) => message.position)).toEqual([...positions]);
			expect(around).toEqual(readChatHistory(conversation, chat.id, { page: index, pageSize: 4 }));
		}
		expect(readChatHistory(conversation, chat.id, { aroundMessageId: -1 })).toBeUndefined();
		expect(
			readChatHistory(conversation, chat.id, { aroundMessageId: readChatHistory(conversation, other.id)!.messages[0]!.id }),
		).toBeUndefined();
	});

	test("bounds an oversized page request to the final page and clamps the page size", () => {
		const chat = createHistoryChat(5);

		// A page far beyond the end serves the final, oldest page, so
		// accumulating clients converge instead of seeing empty pages
		// mid-sequence.
		const beyond = readChatHistory(conversation, chat.id, { page: 99, pageSize: 2 });
		expect(beyond?.page.index).toBe(3);
		expect(beyond?.page.totalPages).toBe(3);
		expect(beyond?.messages.map((message) => message.position)).toEqual([1]);

		// Page size bounds to the module maximum and defaults when missing.
		const capped = readChatHistory(conversation, chat.id, { pageSize: 10_000 });
		expect(capped?.page.pageSize).toBe(MAX_HISTORY_PAGE_SIZE);
		const defaulted = readChatHistory(conversation, chat.id);
		expect(defaulted?.page.pageSize).toBe(DEFAULT_HISTORY_PAGE_SIZE);
	});

	test("exposes resolved Author Stamps and preserves Variant order and selected state", () => {
		const chat = createConversationWithHistory(conversation, {
			name: "Stamped History",
			participants: [{ definition: adHoc("Writer") }, { definition: adHoc("Maren Voss") }],
			control: { human: 0, model: 1 },
			messages: [
				{
					timestamp: "2026-01-01T00:00:00.000Z",
					authorParticipantIndex: 0,
					variants: [
						{
							content: "Second alternative",
							timestamp: "2026-01-01T00:00:05.000Z",
							selected: true,
						},
						{
							content: "First alternative",
							timestamp: "2026-01-01T00:00:01.000Z",
							selected: false,
						},
					],
				},
			],
		});

		const page = readChatHistory(conversation, chat.id, { pageSize: 10 });
		expect(page?.cast.map((participant) => participant.name)).toEqual(["Writer", "Maren Voss"]);
		const [message] = page?.messages ?? [];
		// The Author Stamp carries the stable Participant identity and the
		// captured name; no source role flag is involved.
		expect(message?.author).toEqual({
			participantId: chat.cast[0]!.id,
			capturedName: "Writer",
			inCast: true,
		});
		// Variant order is preserved with the persisted selected state; only
		// the selected Variant's Content rides on the page.
		expect(message?.variants.map((variant) => variant.content)).toEqual(["Second alternative", undefined]);
		expect(
			message?.variants.map((variant) => ({
				position: variant.position,
				selected: variant.selected,
			})),
		).toEqual([
			{ position: 1, selected: true },
			{ position: 2, selected: false },
		]);
	});

	test("keeps empty and duplicate Variants as distinct positions with exact content", () => {
		const chat = createConversationWithHistory(conversation, {
			name: "Variant History",
			participants: [{ definition: adHoc("Writer") }],
			messages: [
				{
					timestamp: "2026-01-01T00:00:00.000Z",
					variants: [
						{ content: "Once", timestamp: "2026-01-01T00:00:00.000Z", selected: false },
						{ content: "Once", timestamp: "2026-01-01T00:00:01.000Z", selected: true },
						{ content: "", timestamp: "2026-01-01T00:00:02.000Z", selected: false },
					],
				},
			],
		});

		const page = readChatHistory(conversation, chat.id, { pageSize: 10 });
		// The duplicate and the exact empty alternative remain separate
		// navigable positions; the empty content is untouched stored text.
		const [message] = page?.messages ?? [];
		expect(message?.variants.map(({ content, empty }) => ({ content, empty }))).toEqual([
			{ content: undefined, empty: false },
			{ content: "Once", empty: false },
			{ content: undefined, empty: true },
		]);
		expect(message?.variants.map(({ id }) => readVariantText(conversation, chat.id, message.id, id)?.content)).toEqual([
			"Once",
			"Once",
			"",
		]);
	});

	test("counts checkpointed Content on an unselected Swipe and keeps a Reasoning-only Swipe empty", () => {
		const chat = createHistoryChat(0, {
			createdAt: "2026-01-01T00:00:00.000Z",
			participants: [participantSeed("Writer"), participantSeed("Maren", { openings: ["Original"] })],
		});
		const first = acceptOpeningSibling(database, chat, "2026-01-01T00:00:01.000Z");
		const second = acceptOpeningSibling(database, chat, "2026-01-01T00:00:02.000Z");
		checkpointFromStart(database, { conversationId: chat.id, generationId: first.generationId, content: "\0partial" });
		checkpointFromStart(database, { conversationId: chat.id, generationId: second.generationId, content: "", reasoning: "Thinking" });

		const variants = readChatHistory(database, chat.id)!.messages[0]!.variants;
		expect(variants.map(({ selected, content, empty }) => ({ selected, content, empty }))).toEqual([
			{ selected: false, content: undefined, empty: false },
			{ selected: false, content: "\0partial", empty: false },
			{ selected: true, content: "", empty: true },
		]);
	});

	test("announces persisted Reasoning Content on the page and serves it through the Variant text read", () => {
		const chat = createConversationWithHistory(conversation, {
			name: "Reasoning History",
			participants: [{ definition: adHoc("Writer") }],
			messages: [
				{
					timestamp: "2026-01-01T00:00:00.000Z",
					variants: [
						{
							content: "Visible prose.",
							timestamp: "2026-01-01T00:00:00.000Z",
							selected: true,
							data: [
								{
									namespace: "generation",
									key: "reasoning",
									value: "Persisted thought.",
								},
							],
						},
						{
							content: "Alternative prose.",
							timestamp: "2026-01-01T00:00:01.000Z",
							selected: false,
							data: [
								{
									namespace: "generation",
									key: "reasoning",
									value: "Alternative thought.",
								},
							],
						},
					],
				},
			],
		});

		const page = readChatHistory(conversation, chat.id, { pageSize: 10 });
		const [message] = page?.messages ?? [];
		expect(message?.variants.map(({ content, hasReasoning }) => ({ content, hasReasoning }))).toEqual([
			{ content: "Visible prose.", hasReasoning: true },
			{ content: undefined, hasReasoning: true },
		]);
		expect(message?.variants.some((variant) => "reasoning" in variant)).toBe(false);
		expect(readVariantText(conversation, chat.id, message!.id, message!.variants[1]!.id)).toEqual({
			content: "Alternative prose.",
			reasoning: "Alternative thought.",
		});
		expect(readVariantText(conversation, chat.id + 1, message!.id, message!.variants[1]!.id)).toBeUndefined();
	});

	test("excludes heavy provenance from ordinary reads: no message, variant, or Chat data", () => {
		const chat = createConversationWithHistory(conversation, {
			name: "Lightweight",
			participants: [{ definition: adHoc("Writer") }],
			messages: [
				{
					timestamp: "2026-01-01T00:00:00.000Z",
					data: [{ namespace: "import.sillytavern", key: "author.name", value: "Writer" }],
					variants: [
						{
							content: "Prose",
							timestamp: "2026-01-01T00:00:00.000Z",
							selected: true,
							data: [
								{
									namespace: "import.sillytavern",
									key: "variant.reasoning.text",
									value: "long reasoning payload",
								},
								{
									namespace: "import.sillytavern",
									key: "variant.reasoning.signature",
									value: "signature-abc",
								},
							],
						},
					],
				},
			],
			data: [
				{
					namespace: "archive",
					key: "source",
					value: JSON.stringify({ heavy: "canonical archive text" }),
				},
			],
		});

		const page = readChatHistory(conversation, chat.id, { pageSize: 10 });
		expect(page?.messages[0]?.variants[0]).not.toHaveProperty("data");
		expect(page?.messages[0]).not.toHaveProperty("data");
		expect(page).not.toHaveProperty("data");
		// The exact archive text never crosses the read model.
		expect(JSON.stringify(page)).not.toContain("canonical archive text");
		expect(JSON.stringify(page)).not.toContain("long reasoning payload");
		expect(JSON.stringify(page)).not.toContain("signature-abc");
	});

	test("derives the server-owned capability objects from the canonical rule", () => {
		// A greeting Message captures the historical Control pair at creation,
		// so the canonical rule marks it Swipe-eligible; explicit created
		// Messages carry no pair and stay ineligible with the typed reason.
		// The client never reconstructs either capability.
		const chat = createConversationWithHistory(conversation, {
			name: "Capability History",
			participants: [{ definition: adHoc("Writer") }, participantSeed("Maren Voss", { openings: ["Greetings from the model."] })],
			control: { human: 0, model: 1 },
		});

		const page = readChatHistory(conversation, chat.id);
		expect(page?.messages[0]?.swipe).toEqual({ eligible: true, reason: null });
		expect(page?.messages[0]?.continuable).toBe(true);
		expect(page?.messages[0]?.modelParticipantIdAtCreation).toBe(chat.cast[1]?.id);

		const unpaired = createConversationWithHistory(conversation, {
			name: "Unpaired History",
			participants: [{ definition: adHoc("Writer") }, { definition: adHoc("Maren Voss") }],
			control: { human: 0, model: 1 },
			messages: [messageInput("2026-01-01T00:00:00.000Z", ["Once"])],
		});
		const unpairedPage = readChatHistory(conversation, unpaired.id);
		expect(unpairedPage?.messages[0]?.swipe).toEqual({
			eligible: false,
			reason: "missing-historical-context",
		});
		expect(unpairedPage?.messages[0]?.continuable).toBe(false);
	});

	test("marks the Swipe capability ineligible when the Conversation is not playable", () => {
		// Without both Control seats nothing may run; the derived reason is
		// the canonical conversation-not-playable block, and the empty selected
		// Variant is not continuable.
		const chat = createConversationWithHistory(conversation, {
			name: "Unplayable History",
			participants: [{ definition: adHoc("Writer") }],
			messages: [
				{
					timestamp: "2026-01-01T00:00:00.000Z",
					variants: [{ content: "", timestamp: "2026-01-01T00:00:00.000Z", selected: true }],
				},
			],
		});

		const page = readChatHistory(conversation, chat.id);
		expect(page?.messages[0]?.swipe).toEqual({
			eligible: false,
			reason: "conversation-not-playable",
		});
		expect(page?.messages[0]?.continuable).toBe(false);
	});

	test("returns undefined for a missing Conversation", () => {
		expect(readChatHistory(conversation, 999999)).toBeUndefined();
	});
});
