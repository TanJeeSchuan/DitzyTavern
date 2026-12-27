import { loreEntryFixture } from "./fixtures";
import { emptyPromptChannels } from "../../shared/definition";
import { createConversationWithHistory, openObservedDatabase, participantSeed } from "../test-fixtures/conversation";
import { executeConversationCommand } from "../conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createCharacterLibraryModule } from "../character-library";
import { importNativeLorebook } from "./library";
import { readLorebookAttachmentEligibility } from "./attachments";
import { captureScopedLore, evaluateScopedLore } from "./evaluation";

const prompt = emptyPromptChannels();

describe("scoped Lore activation", () => {
	let database: Database;
	beforeEach(() => {
		database = openObservedDatabase();
	});
	afterEach(() => database.close());

	test("inherits Character uses, resolves scope before deduplication, and scans pending text", async () => {
		const characters = createCharacterLibraryModule(database);
		const character = characters.execute({
			type: "create",
			definition: { name: "Keeper", prompt, sendAppearanceImages: true, openings: [] },
		});
		const book = importNativeLorebook(database, {
			name: "World",
			description: "",
			entries: [loreEntryFixture({ title: "Keep", content: "The silver keep.", keywords: ["Silver Keep"], priority: 1 })],
		});
		characters.execute({
			type: "attach-lorebook",
			characterId: character.id,
			expectedRevision: character.revision,
			bookId: book.id,
			scope: "controlled-participant",
		});
		const chat = createConversationWithHistory(database, {
			name: "Story",
			participants: [participantSeed("Keeper", { sourceCharacterId: character.id }), participantSeed("Writer")],
			control: { human: 1, model: 0 },
		});
		executeConversationCommand(database, {
			conversationId: chat.id,
			expectedRevision: chat.revision,
			action: { type: "attach-chat", bookId: book.id },
		});
		const uses = readLorebookAttachmentEligibility(database, chat.id);
		expect(uses.filter((use) => use.eligible)).toHaveLength(2);
		const sources = captureScopedLore({ database, conversationId: chat.id, messages: [], pendingHumanText: "Silver Keep" });
		const result = await evaluateScopedLore(sources, {});
		expect(result.candidates).toHaveLength(1);
		expect(result.activation.mode).toBe("semantic");
		expect(result.activation.evidence).toHaveLength(2);
		const evidence = result.activation.evidence;
		if (!Array.isArray(evidence)) throw new Error("Lore activation evidence is not an array.");
		expect(evidence[0]).toMatchObject({
			books: [
				{
					bookId: book.id,
					selectedAttachmentId: uses[0]?.id,
					deduplicatedAttachmentIds: [uses[1]?.id],
					reason:
						"The first eligible use was selected; later eligible uses were deduplicated because this book is evaluated once by book identity.",
				},
			],
		});
		expect(evidence[1]).toMatchObject({
			attachmentIds: uses.filter((use) => use.eligible).map((use) => use.id),
			attachmentSelection: {
				selectedAttachmentId: uses[0]?.id,
				deduplicatedAttachmentIds: [uses[1]?.id],
			},
		});
	});
	test("stores the scan window once while retaining matched and unmatched entry evidence", async () => {
		const book = importNativeLorebook(database, {
			name: "World",
			description: "",
			entries: ["matched", "unmatched", "also unmatched"].map((title) =>
				loreEntryFixture({ title, content: "Lore.", keywords: [title === "matched" ? "signal" : "absent"], priority: 1 }),
			),
		});
		const chat = createConversationWithHistory(database, {
			name: "Story",
			participants: ["Keeper", "Writer"].map((name) => participantSeed(name)),
			control: { human: 1, model: 0 },
		});
		executeConversationCommand(database, {
			conversationId: chat.id,
			expectedRevision: chat.revision,
			action: { type: "attach-chat", bookId: book.id },
		});
		const window = "distinctive-scan-window signal";
		const sources = captureScopedLore({ database, conversationId: chat.id, messages: [], pendingHumanText: window });
		const { activation, candidates } = await evaluateScopedLore(sources, {});
		expect(candidates).toHaveLength(1);
		expect(activation.evidence).toHaveLength(4);
		expect(JSON.stringify(activation).split(window)).toHaveLength(2);
	});
});
