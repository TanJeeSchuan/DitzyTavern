import { boxDescriptor } from "../../shared/contract/box";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Value } from "@sinclair/typebox/value";
import { openInitializedDatabase } from "../../server/database/database";
import { insertPassage } from "../../server/test-fixtures/conversation";
import { memoryClaim, postMemory } from "./server-test-fixtures";
import { createChat } from "../../server/contract/prompt-preset-test-fixtures";
import { memoryRoutes } from "./server-routes";
import { mergeMemoryLabels, readConversationMemories } from "./server-memories";
import { sha256 } from "../../server/hash";
import { writeAutomaticRecord } from "../../server/box/records";
import { readBoxLifecycles } from "../../server/box/setup";
import { conversationMemories, memoryLabelsConflict, memoryLabelsMerged, type MemoryIdentity } from "./contract";

const claim = (messageId: number, people: string[]) =>
	memoryClaim(messageId, people, {
		claim: "Maren promised a key.",
		attribution: "Narrated event",
		excerpt: "I promised a key.",
		confidence: {},
	});
const source = (
	database: Database,
	conversationId: number,
	position: number,
	author: { id: number; name: string },
	people?: string[],
	selected = true,
) => {
	const db = drizzle(database);
	const content = "I promised a key.";
	const { messageId, variantId } = insertPassage(database, conversationId, {
		position,
		content,
		author,
		selected,
		timestamp: "2026-10-07T00:00:00Z",
	});
	if (people)
		writeAutomaticRecord(
			db,
			boxDescriptor("memory"),
			readBoxLifecycles(db, conversationId).memory!.instance,
			variantId,
			{ claims: [claim(messageId, people)] },
			sha256(content),
		);
	return { messageId, variantId };
};
const save = (
	database: Database,
	conversationId: number,
	participantId: number,
	identity: MemoryIdentity,
	expectedRevision = readConversationMemories(database, conversationId).labelRevision,
) => postMemory(database, conversationId, "memories/identity", { participantId, identity, expectedRevision });

describe("Cast Memory identities", () => {
	let database: Database;
	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
	});
	afterEach(() => database.close());

	test("exposes current and captured Memory names in first-seen order for each participant", async () => {
		const chat = createChat(database);
		const writer = chat.cast[0]!;
		source(database, chat.id, 4, writer);
		source(database, chat.id, 1, { ...writer, name: "Guide" });
		source(database, chat.id, 2, writer);
		database.run("UPDATE participant SET name = 'Director' WHERE id = ?", [writer.id]);
		source(database, chat.id, 3, { ...writer, name: "Director" });
		const unknown = source(database, chat.id, 5, writer);
		database.run("UPDATE messages SET author_name = NULL WHERE id = ?", [unknown.messageId]);
		const response = await memoryRoutes(database).handle(new Request(`http://localhost/conversations/${chat.id}/memories`));
		expect(response.status).toBe(200);
		expect(Value.Parse(conversationMemories, await response.json()).cast).toEqual([
			{ id: writer.id, names: ["Director", "Guide", "Writer"] },
			{ id: chat.cast[1]!.id, names: ["Maren"] },
		]);
	});

	test("an author who is not in the story leaves the read, Swipes included, and returns with every claim intact", async () => {
		const chat = createChat(database);
		const writer = chat.cast[0]!;
		const maren = chat.cast[1]!;
		source(database, chat.id, 1, writer, ["Writer"]);
		source(database, chat.id, 2, writer, ["Writer"], false);
		const story = source(database, chat.id, 3, maren, ["Writer", "Maren"]);
		const before = readConversationMemories(database, chat.id).sources;
		const response = await save(database, chat.id, writer.id, { kind: "excluded" });
		const { memories } = Value.Parse(memoryLabelsMerged, await response.json());
		expect(memories.identities).toEqual({ [writer.id]: { kind: "excluded" } });
		expect(memories.sources).toEqual([before.find((entry) => entry.variantId === story.variantId)!]);
		expect((await save(database, chat.id, writer.id, { kind: "themselves" })).status).toBe(200);
		expect(readConversationMemories(database, chat.id).sources).toEqual(before);
	});

	test("identities and label merges share conflicts and reject invalid names and foreign participants atomically", async () => {
		const chat = createChat(database);
		const writer = chat.cast[0]!;
		source(database, chat.id, 1, writer, ["Writer", "Maren"]);
		const staleLabels = readConversationMemories(database, chat.id).labelRevision;
		mergeMemoryLabels(database, chat.id, { expectedRevision: staleLabels, labels: ["Maren"], destination: "Mary" });
		const before = readConversationMemories(database, chat.id);
		const conflict = await save(database, chat.id, writer.id, { kind: "excluded" }, staleLabels);
		expect(conflict.status).toBe(409);
		expect(Value.Parse(memoryLabelsConflict, await conflict.json()).memories).toEqual(before);
		expect((await save(database, chat.id, writer.id, { kind: "plays", person: "   " })).status).toBe(422);
		const other = createChat(database);
		expect((await save(database, chat.id, other.cast[0]!.id, { kind: "excluded" })).status).toBe(422);
		expect(readConversationMemories(database, chat.id)).toEqual(before);
		expect((await save(database, chat.id, writer.id, { kind: "excluded" })).status).toBe(200);
		expect(() => mergeMemoryLabels(database, chat.id, { expectedRevision: staleLabels, labels: ["Mary"], destination: "Maren" })).toThrow(
			"The Memory value changed since it was read.",
		);
	});
});
