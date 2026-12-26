import {
	readTestConversationSnapshot,
	pairChat,
	acceptTestGeneration,
	acceptOpeningSibling,
	checkpointFromStart,
	shortReplyPrompt,
	participantSeed,
	openObservedDatabase,
	requireSnapshot,
} from "../test-fixtures/conversation";
import { editMacroVariables, readMacroVariables, executeConversationCommand, readVariantDetails } from "./index";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
// The raw durable stop transitions are private implementation details of the
// Conversation module; only these durable-transaction tests reach them
// directly. Production stop flows compose them through the Generation
// Coordinator's application interface.
import { stopConversationGeneration, stopConversationGenerations } from "./commands/active-generation";

const prompt = shortReplyPrompt();

describe("explicit Conversation Generation Stop", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
	});

	afterEach(() => database.close());

	const setup = () =>
		pairChat(database, "Stop Chat", {
			participants: [participantSeed("Writer", { prompt }), participantSeed("Maren", { prompt, openings: ["Original answer."] })],
		});

	const acceptTail = (chat: ReturnType<typeof setup>) =>
		acceptTestGeneration(
			database,
			chat,
			{ kind: "send", expectedRevision: chat.revision, content: "Try this." },
			{ timestamp: "2026-08-27T00:00:00.000Z" },
		);

	test("persists partial Tail output as an interrupted Variant", () => {
		const chat = setup();
		const accepted = acceptTail(chat);
		checkpointFromStart(database, {
			conversationId: chat.id,
			generationId: accepted.generationId,
			content: "Partial answer.",
			reasoning: "Private thought.",
			latestEventId: 3,
		});

		stopConversationGeneration(database, {
			cause: "user-stop",
			conversationId: chat.id,
			generationId: accepted.generationId,
			timestamp: "2026-08-27T00:00:01.000Z",
		});
		const stopped = readTestConversationSnapshot(database, chat.id)!;
		const modelMessage = stopped.messages.at(-1);
		const variant = modelMessage?.variants[0];
		if (modelMessage === undefined || variant === undefined) throw new Error("Interrupted Variant missing.");

		expect(stopped.activeGenerations).toEqual([]);
		expect(stopped.messages).toHaveLength(3);
		expect(variant.content).toBe("Partial answer.");
		expect(variant.data).toEqual([
			{ namespace: "box", key: "seed", value: expect.any(String) },
			{ namespace: "generation", key: "interruption-cause", value: "user-stop" },
			{ namespace: "generation", key: "outcome", value: "interrupted" },
			{ namespace: "generation", key: "reasoning", value: "Private thought." },
		]);
		expect(readVariantDetails(database, chat.id, modelMessage.id, variant.id)?.provenance).toMatchObject({
			status: "interrupted",
			finishReason: null,
			interruptionCause: "user-stop",
		});
	});

	for (const target of ["human-message", "model-message", "historical-message"] as const) {
		test(`deleting a ${target} cannot orphan a running Tail Generation`, () => {
			const chat = setup();
			const accepted = acceptTail(chat);
			const before = requireSnapshot(database, chat.id);
			const messageId =
				target === "human-message" ? before.messages.at(-2)!.id : target === "model-message" ? accepted.messageId : before.messages[0]!.id;
			expect(() =>
				executeConversationCommand(database, {
					conversationId: chat.id,
					expectedRevision: before.revision,
					action: { type: "delete-message", messageId },
				}),
			).toThrow("Stop the running Generation before deleting Messages or Variants.");
			checkpointFromStart(database, { conversationId: chat.id, generationId: accepted.generationId, content: "Still owned." });
			stopConversationGeneration(database, { cause: "user-stop", conversationId: chat.id, generationId: accepted.generationId });
			expect(requireSnapshot(database, chat.id).messages.at(-1)?.variants[0]?.content).toBe("Still owned.");
		});
	}

	for (const target of ["provisional", "prior"] as const) {
		test(`deleting a ${target} Sibling Variant cannot invalidate a running Generation`, () => {
			const chat = setup();
			const accepted = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");
			const variantId = target === "provisional" ? accepted.provisionalVariantId : chat.messages[0]!.variants[0]!.id;
			expect(() =>
				executeConversationCommand(database, {
					conversationId: chat.id,
					expectedRevision: accepted.conversation.revision,
					action: { type: "delete-variant", messageId: accepted.messageId, variantId },
				}),
			).toThrow("Stop the running Generation before deleting Messages or Variants.");
			stopConversationGeneration(database, { cause: "user-stop", conversationId: chat.id, generationId: accepted.generationId });
			expect(requireSnapshot(database, chat.id).messages[0]?.variants).toMatchObject([{ content: "Original answer.", selected: true }]);
		});
	}

	test("Macro edits cannot be overwritten by a provisional Variant's captured writes", () => {
		const chat = setup();
		const accepted = acceptTail(chat);
		const position = requireSnapshot(database, chat.id).messages.at(-1)!.position;
		const edit = (position: number, expectedRevision: number) =>
			editMacroVariables(database, {
				conversationId: chat.id,
				expectedRevision,
				position,
				promptPresetId: 1,
				operation: "set",
				name: "mood",
				value: "writer value",
			});
		expect(() => edit(position, accepted.conversation.revision)).toThrow(
			"Macro Variables cannot change on a Variant while its Generation is running.",
		);
		const initial = edit(0, accepted.conversation.revision);
		expect(readMacroVariables(database, chat.id)?.variables).toMatchObject([{ name: "mood", value: "writer value" }]);
		expect(() => edit(1, initial.conversation.revision)).not.toThrow();
	});

	test("keeps partial Sibling output selected and marks it interrupted", () => {
		const chat = setup();
		const accepted = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");
		checkpointFromStart(database, {
			conversationId: chat.id,
			generationId: accepted.generationId,
			content: "Alternative answer.",
			latestEventId: 1,
		});

		stopConversationGeneration(database, {
			cause: "user-stop",
			conversationId: chat.id,
			generationId: accepted.generationId,
		});
		const stopped = readTestConversationSnapshot(database, chat.id)!;
		const variants = stopped.messages[0]?.variants ?? [];
		const stoppedMessage = stopped.messages[0];
		const stoppedVariant = variants[1];
		if (stoppedMessage === undefined || stoppedVariant === undefined) {
			throw new Error("Stopped Sibling Variant missing.");
		}

		expect(stopped.activeGenerations).toEqual([]);
		expect(variants).toHaveLength(2);
		expect(variants.find((variant) => variant.selected)?.content).toBe("Alternative answer.");
		expect(variants[1]?.data).toEqual([
			{ namespace: "box", key: "seed", value: "test-generation-seed" },
			{ namespace: "generation", key: "interruption-cause", value: "user-stop" },
			{ namespace: "generation", key: "outcome", value: "interrupted" },
		]);
		expect(readVariantDetails(database, chat.id, stoppedMessage.id, stoppedVariant.id)?.provenance).toMatchObject({
			status: "interrupted",
			finishReason: null,
			interruptionCause: "user-stop",
		});
	});

	test("stops every active Sibling target in one revisioned transition", () => {
		const chat = setup();
		const first = acceptOpeningSibling(database, chat, "2026-08-27T00:00:01.000Z");
		const second = acceptOpeningSibling(database, chat, "2026-08-27T00:00:02.000Z");
		const revisionBeforeStop = readTestConversationSnapshot(database, chat.id)?.revision;

		const stopped = stopConversationGenerations(database, {
			conversationId: chat.id,
			timestamp: "2026-08-27T00:00:03.000Z",
		});

		expect(stopped.generationIds).toEqual([first.generationId, second.generationId]);
		expect(stopped.conversation.activeGenerations).toEqual([]);
		expect(stopped.conversation.revision).toBe((revisionBeforeStop ?? 0) + 1);
		const surviving = requireSnapshot(database, chat.id).messages[0]?.variants;
		expect(surviving).toHaveLength(1);
		expect(surviving?.[0]?.selected).toBe(true);
		expect(surviving?.[0]?.content).toBe("Original answer.");
	});
});
