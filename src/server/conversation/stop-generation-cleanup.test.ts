import {
	readTestConversationSnapshot,
	pairChat,
	acceptTestGeneration,
	acceptOpeningSibling,
	shortReplyPrompt,
	participantSeed,
	openObservedDatabase,
} from "../test-fixtures/conversation";
import { stopConversationGeneration, readConversationRevision, executeConversationCommand } from "./index";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { activeGenerationTable } from "../database/schema";
import { InvalidConversationCommandError } from ".";

import { observeConversationWrites } from "./commands/transaction";
import type { ConversationWriteChange } from "../../shared/contract/conversation-write-change";
// Regression tests for a Stop with no checkpointed output. The Active
// Generation row is the only authority for what that Stop deletes: a Sibling
// Generation loses its provisional Variant, while Tail and Continuation
// Generations lose their whole provisional Message. A caller-supplied mode
// used to override that authority and let a Tail-mode cleanup delete the
// Message owning every Sibling Variant.
describe("Stop with no checkpointed output", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
	});

	afterEach(() => database.close());

	const setup = () =>
		pairChat(database, "Removal Chat", {
			participants: [participantSeed("Writer", { prompt }), participantSeed("Maren", { prompt, openings: ["Original answer."] })],
		});

	test("stopping earlier empty siblings preserves the rollback selection of later siblings", () => {
		const chat = setup();
		const first = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");
		const second = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");
		stopConversationGeneration(database, { cause: "provider", conversationId: chat.id, generationId: first.generationId });
		stopConversationGeneration(database, { cause: "provider", conversationId: chat.id, generationId: second.generationId });
		const surviving = readTestConversationSnapshot(database, chat.id)?.messages[0]?.variants;
		expect(surviving).toHaveLength(1);
		expect(surviving?.[0]?.content).toBe("Original answer.");
		expect(surviving?.[0]?.selected).toBe(true);
	});

	test("stopping an empty Sibling Generation keeps its owning Message and every surviving Variant", () => {
		const chat = setup();
		const target = chat.messages[0];
		if (target === undefined) throw new Error("Opening target missing.");
		const before = readTestConversationSnapshot(database, chat.id);
		if (before === undefined) throw new Error("Snapshot missing.");
		const accepted = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");

		stopConversationGeneration(database, {
			cause: "provider",
			conversationId: chat.id,
			generationId: accepted.generationId,
		});

		const after = readTestConversationSnapshot(database, chat.id);
		if (after === undefined) throw new Error("Snapshot missing.");
		// The destructive audit repro: one Message before, zero after.
		expect(after.messages).toHaveLength(before.messages.length);
		const survivor = after.messages[0];
		expect(survivor?.id).toBe(target.id);
		expect(survivor?.variants).toHaveLength(1);
		expect(survivor?.variants[0]?.content).toBe("Original answer.");
		expect(survivor?.variants[0]?.selected).toBe(true);
		expect(after.activeGenerations).toEqual([]);
		expect(after.revision).toBe(accepted.conversation.revision + 1);
	});

	test("stopping an empty Tail Generation removes its provisional Message and keeps the accepted human input", () => {
		const chat = setup();
		const accepted = acceptTestGeneration(
			database,
			chat,
			{ kind: "send", expectedRevision: chat.revision, content: "Keep my input." },
			{ timestamp: "2026-08-27T00:00:00.000Z" },
		);

		stopConversationGeneration(database, {
			cause: "provider",
			conversationId: chat.id,
			generationId: accepted.generationId,
		});

		const after = readTestConversationSnapshot(database, chat.id);
		if (after === undefined) throw new Error("Snapshot missing.");
		expect(after.activeGenerations).toEqual([]);
		expect(after.messages).toHaveLength(2);
		expect(after.messages.at(-1)?.variants[0]?.content).toBe("Keep my input.");
		expect(after.revision).toBe(accepted.conversation.revision + 1);
	});

	test("empty Stops report their removed Variant ids so Memory can abandon the work the write deleted", () => {
		const chat = setup();
		const delivered: ConversationWriteChange[] = [];
		// The per-database registration is the same seam the application or the
		// test composition installs once; a specific case may scope a finer
		// observer for the write it inspects.
		observeConversationWrites(database, (_observedDatabase, change: ConversationWriteChange) => () => {
			delivered.push(change);
		});

		// A Sibling Generation loses exactly its provisional Variant.
		const sibling = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");
		delivered.splice(0);
		stopConversationGeneration(database, { cause: "provider", conversationId: chat.id, generationId: sibling.generationId });
		expect(delivered).toHaveLength(1);
		expect([...(delivered[0]?.removedVariantIds ?? [])]).toEqual([sibling.provisionalVariantId]);
		expect(delivered[0]?.touchedVariantIds).toEqual([]);

		// A Tail Generation loses its whole provisional Message: one Variant. The
		// acceptance seam reports the accepted human source separately; the
		// removal report is drained and asserted on its own.
		const revision = readConversationRevision(database, chat.id);
		if (revision === undefined) throw new Error("Conversation missing.");
		const tail = acceptTestGeneration(
			database,
			chat,
			{ kind: "send", expectedRevision: revision, content: "Keep my input." },
			{ timestamp: "2026-08-27T00:00:02.000Z" },
		);
		delivered.splice(0);
		stopConversationGeneration(database, { cause: "provider", conversationId: chat.id, generationId: tail.generationId });
		expect(delivered).toHaveLength(1);
		expect([...(delivered[0]?.removedVariantIds ?? [])]).toEqual([tail.provisionalVariantId]);
		expect(delivered[0]?.touchedVariantIds).toEqual([]);
	});

	test("stopping an empty Continuation Generation removes only its provisional Message", () => {
		const chat = setup();
		const opening = chat.messages[0];
		const openingVariant = opening?.variants[0];
		if (opening === undefined || openingVariant === undefined) throw new Error("Opening missing.");
		const accepted = acceptTestGeneration(
			database,
			chat,
			{
				kind: "continuation",
				expectedRevision: chat.revision,
				intent: { type: "continuation", strategy: "instruction", instruction: "Continue." },
				precedingMessageId: opening.id,
				precedingVariantId: openingVariant.id,
			},
			{ timestamp: "2026-08-27T00:00:00.000Z" },
		);

		stopConversationGeneration(database, {
			cause: "provider",
			conversationId: chat.id,
			generationId: accepted.generationId,
		});

		const after = readTestConversationSnapshot(database, chat.id);
		if (after === undefined) throw new Error("Snapshot missing.");
		expect(after.activeGenerations).toEqual([]);
		expect(after.messages).toHaveLength(1);
		expect(after.messages[0]?.id).toBe(opening.id);
		expect(after.messages[0]?.variants[0]?.content).toBe("Original answer.");
		expect(after.revision).toBe(accepted.conversation.revision + 1);
	});

	test("an empty Stop keeps an explicit Sibling selection made while the attempt ran", () => {
		const chat = setup();
		const target = chat.messages[0];
		const priorVariant = target?.variants[0];
		if (target === undefined || priorVariant === undefined) throw new Error("Opening target missing.");
		const accepted = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");

		// The user explicitly restores the prior Variant while the attempt
		// runs; that selection outranks the acceptance-time snapshot.
		executeConversationCommand(database, {
			conversationId: chat.id,
			expectedRevision: accepted.conversation.revision,
			action: { type: "select-variant", messageId: target.id, variantId: priorVariant.id },
		});
		const selected = readTestConversationSnapshot(database, chat.id)!;

		stopConversationGeneration(database, {
			cause: "provider",
			conversationId: chat.id,
			generationId: accepted.generationId,
		});

		const after = readTestConversationSnapshot(database, chat.id);
		if (after === undefined) throw new Error("Snapshot missing.");
		expect(after.messages).toHaveLength(1);
		expect(after.messages[0]?.variants).toHaveLength(1);
		expect(after.messages[0]?.variants[0]?.id).toBe(priorVariant.id);
		expect(after.messages[0]?.variants[0]?.selected).toBe(true);
		expect(after.revision).toBe(selected.revision + 1);
	});

	test("blocks create-variant from deselecting an active Provisional Variant while selection remains available", () => {
		const chat = setup();
		const target = chat.messages[0];
		const priorVariant = target?.variants[0];
		if (target === undefined || priorVariant === undefined) throw new Error("Opening target missing.");
		const accepted = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");

		expect(() =>
			executeConversationCommand(database, {
				conversationId: chat.id,
				expectedRevision: accepted.conversation.revision,
				action: {
					type: "create-variant",
					messageId: target.id,
					sourceVariantId: priorVariant.id,
					content: "Should not displace the active target.",
				},
			}),
		).toThrow("A new Conversation turn, Variant creation, or Control mutation is unavailable while an Active Generation exists.");

		executeConversationCommand(database, {
			conversationId: chat.id,
			expectedRevision: accepted.conversation.revision,
			action: {
				type: "select-variant",
				messageId: target.id,
				variantId: priorVariant.id,
			},
		});
		const selected = readTestConversationSnapshot(database, chat.id)!;
		expect(selected.messages[0]?.variants).toHaveLength(2);
		expect(selected.messages[0]?.variants[0]?.selected).toBe(true);
		expect(selected.activeGenerations).toEqual(accepted.conversation.activeGenerations);
	});

	test("stopping an unknown Generation id is rejected", () => {
		const chat = setup();
		expect(() =>
			stopConversationGeneration(database, {
				cause: "provider",
				conversationId: chat.id,
				generationId: 999999,
			}),
		).toThrow(InvalidConversationCommandError);
	});

	test("rejects malformed persisted Generation intent without Tail-style deletion", () => {
		const chat = setup();
		const accepted = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");
		drizzle(database)
			.update(activeGenerationTable)
			.set({ generation_intent_json: "{}" })
			.where(eq(activeGenerationTable.id, accepted.generationId))
			.run();

		expect(() =>
			stopConversationGeneration(database, {
				cause: "provider",
				conversationId: chat.id,
				generationId: accepted.generationId,
			}),
		).toThrow("invalid persisted Generation intent");

		const after = readTestConversationSnapshot(database, chat.id);
		if (after === undefined) throw new Error("Snapshot missing.");
		expect(after.messages).toHaveLength(1);
		expect(after.messages[0]?.variants).toHaveLength(2);
		expect(after.activeGenerations).toHaveLength(1);
	});
});

const prompt = shortReplyPrompt();
