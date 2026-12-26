import {
	type TestConversationSnapshot,
	createConversationWithHistory,
	participantSeed,
	openObservedDatabase,
	applyCommand,
	pairChat,
} from "../test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { activeChatId, listChatSummaries } from "./chat-summaries";
import { forkConversation } from "./commands/fork-conversation";

describe("Chat list summaries", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
	});
	afterEach(() => database.close());

	const createChat = (name: string, names: string[]) =>
		createConversationWithHistory(database, {
			name,
			participants: names.map((participantName) => participantSeed(participantName)),
			control: { human: 0, model: 1 },
		});

	const compose = (
		chat: TestConversationSnapshot,
		timestamp: string,
		variantContents: string[],
		selectedVariantIndex = 0,
		authorParticipantId = chat.cast[0]?.id ?? 0,
	) =>
		applyCommand(database, {
			conversationId: chat.id,
			expectedRevision: chat.revision,
			action: { type: "create-message", timestamp, variantContents, selectedVariantIndex, authorParticipantId },
		});

	test("lists the active Cast in position order, leaving removed Participants out", () => {
		const chat = createChat("Cast Order", ["Writer", "Maren", "Juno"]);
		const authored = compose(chat, "2026-09-26T10:00:00Z", ["Juno speaks."], 0, chat.cast[2]?.id ?? 0);
		const removed = applyCommand(database, {
			conversationId: chat.id,
			expectedRevision: authored.revision,
			action: { type: "remove-participant", participantId: chat.cast[2]?.id ?? 0 },
		});
		expect(removed.messages[0]?.author?.inCast).toBe(false);

		expect(listChatSummaries(database).find((summary) => summary.id === chat.id)?.cast).toEqual([
			{ name: "Writer", portrait: null },
			{ name: "Maren", portrait: null },
		]);
	});

	test("excerpts the last Message's selected Variant with whitespace collapsed and a 160-character cap", () => {
		const chat = createChat("Excerpt", ["Writer", "Maren"]);
		const first = compose(chat, "2026-09-26T10:00:00Z", ["An earlier Message."]);
		const long = `${" \n\t".repeat(200)}Chosen${" \n".repeat(300)}swipe ${"word ".repeat(60)}`;
		compose(first, "2026-09-26T10:01:00Z", ["Unselected swipe.", long], 1);

		const summary = listChatSummaries(database).find((candidate) => candidate.id === chat.id);

		expect(summary?.excerpt).toBe(`Chosen swipe ${"word ".repeat(29)}wo`);
	});

	test("a new Message puts its Chat ahead of a backdated Fork across time zones", () => {
		const older = pairChat(database, "Older", { createdAt: "2026-09-01T10:00:00Z" });
		pairChat(database, "Newer", { createdAt: "2026-09-02T10:00:00Z" });
		const latest = compose(older, "2026-09-02T00:30:00-10:00", ["Latest"]);
		const backdated = compose(latest, "2026-09-02T15:00:00+08:00", ["Backdated"]);
		forkConversation(database, {
			conversationId: backdated.id,
			expectedRevision: backdated.revision,
			at: { through: backdated.messages.at(-1)!.id },
			name: "Fork at 07:00 UTC",
			trimVariants: false,
		});

		expect(activeChatId(database)).toBe(older.id);
		expect(listChatSummaries(database)[0]).toMatchObject({
			id: older.id,
			lastMessageTime: "2026-09-02T10:30:00.000Z",
			excerpt: "Backdated",
		});
	});

	test("a Chat without Messages has an empty excerpt", () => {
		const chat = createChat("Empty", ["Writer", "Maren"]);

		expect(listChatSummaries(database).find((summary) => summary.id === chat.id)?.excerpt).toBe("");
	});

	test("returns Portraits and nulls in Cast order without removed Participants or invented focal points", () => {
		const chat = createChat("Portrait Order", ["Writer", "Maren\u001fVoss", "Juno", "Nox", "Iris"]);
		const writer = { hash: "a".repeat(64), focalX: 0.25, focalY: 0.75 };
		const nox = { hash: "b".repeat(64), focalX: 0, focalY: 1 };
		const setPortrait = database.query(
			"UPDATE participant_prompt SET portrait_hash = ?, portrait_focal_x = ?, portrait_focal_y = ? WHERE participant_id = ?",
		);
		setPortrait.run(writer.hash, writer.focalX, writer.focalY, chat.cast[0]!.id);
		setPortrait.run(writer.hash, writer.focalX, writer.focalY, chat.cast[2]!.id);
		setPortrait.run(nox.hash, nox.focalX, nox.focalY, chat.cast[3]!.id);
		applyCommand(database, {
			conversationId: chat.id,
			expectedRevision: chat.revision,
			action: { type: "remove-participant", participantId: chat.cast[2]!.id },
		});
		database.query("UPDATE participant SET position = position + 10 WHERE conversation_id = ?").run(chat.id);
		[3, 0, 1, 4].forEach((index, position) =>
			database.query("UPDATE participant SET position = ? WHERE id = ?").run(position, chat.cast[index]!.id),
		);
		const summary = listChatSummaries(database).find((candidate) => candidate.id === chat.id);
		expect(summary?.cast).toEqual([
			{ name: "Nox", portrait: nox },
			{ name: "Writer", portrait: writer },
			{ name: "Maren\u001fVoss", portrait: null },
			{ name: "Iris", portrait: null },
		]);
	});

	test("rejects a stored Portrait whose focal point is outside the schema", () => {
		const chat = createChat("Corrupt Portrait", ["Writer", "Maren"]);
		database
			.query("UPDATE participant_prompt SET portrait_hash = ?, portrait_focal_x = ?, portrait_focal_y = ? WHERE participant_id = ?")
			.run("a".repeat(64), 2, 0.5, chat.cast[0]?.id ?? 0);
		expect(() => listChatSummaries(database)).toThrow();
	});
});
