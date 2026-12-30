import { emptyPromptChannels } from "../../shared/definition";
import {
	countRows,
	readTestConversationSnapshot,
	createConversationWithHistory,
	participantSeed,
	participantDefinition,
} from "../test-fixtures/conversation";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { boxDescriptor } from "../../shared/contract/box";
import { loadTestBoxes } from "../test-fixtures/boxes";
import { writeBoxFiles } from "../test-fixtures/versioned-box";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
	conversationTable,
	conversationControlTable,
	messageTable,
	participantOpeningTable,
	participantPromptTable,
	participantTable,
} from "../database/schema";
import { openInitializedDatabase } from "../database/database";
import { createCharacterLibraryModule } from "../character-library";
import { InvalidConversationCreationError, type ConversationCreationInput, type ParticipantDefinition } from ".";

const prompt = (overrides: Partial<ParticipantDefinition["prompt"]> = {}) => ({
	...emptyPromptChannels(),
	systemInstruction: "Keep the scene grounded.",
	...overrides,
});

const adHoc = (
	name: string,
	openings: string[] = [],
	promptOverrides: Partial<ParticipantDefinition["prompt"]> = {},
): ParticipantDefinition => participantDefinition(name, { prompt: prompt(promptOverrides), openings });

const inputWith = (overrides: Partial<ConversationCreationInput> = {}): ConversationCreationInput => ({
	name: "Native Conversation",
	participants: [{ definition: adHoc("Writer") }, { definition: adHoc("Maren Voss", ["First greeting", "Second greeting"]) }],
	control: { human: 0, model: 1 },
	...overrides,
});

describe("Conversation creation", () => {
	let database: Database;

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
	});
	afterEach(() => {
		database.close();
	});

	test("creates a playable Conversation from two distinct ad-hoc Participants", () => {
		const snapshot = createConversationWithHistory(
			database,
			inputWith({
				participants: [
					{
						definition: adHoc("Writer", ["Human opening"], {
							identity: "The Writer guides the story.",
						}),
					},
					{ definition: adHoc("Maren Voss", [], prompt({ scenario: "A storm." })) },
				],
				createdAt: "2026-08-21T09:00:00.000Z",
			}),
		);

		expect(snapshot.revision).toBe(0);
		expect(snapshot.playable).toBe(true);
		expect(snapshot.capabilities.compose).toEqual({
			available: true,
			reason: null,
		});
		expect(snapshot.cast.map((participant) => participant.position)).toEqual([1, 2]);
		expect(snapshot.cast[0]?.name).toBe("Writer");
		expect(snapshot.cast[0]?.prompt.identity).toBe("The Writer guides the story.");
		expect(snapshot.cast[1]?.prompt.scenario).toBe("A storm.");
		expect(snapshot.cast.every((participant) => participant.sourceCharacterId === null)).toBe(true);

		expect(snapshot.control).toEqual({
			humanParticipantId: snapshot.cast[0]!.id,
			modelParticipantId: snapshot.cast[1]!.id,
		});

		// Human openings never become history; only the model seat's do.
		expect(snapshot.messages).toEqual([]);

		expect(readTestConversationSnapshot(database, snapshot.id)).toEqual(snapshot);
	});

	test("converts the initial model Participant's openings into one Message of ordered sibling Variants with the first selected", () => {
		const snapshot = createConversationWithHistory(
			database,
			inputWith({
				participants: [
					{ definition: adHoc("Writer", ["Should never appear"]) },
					{ definition: adHoc("Maren Voss", ["Greeting B", "Greeting A", "Greeting A"]) },
				],
				control: { human: 0, model: 1 },
			}),
		);

		expect(snapshot.messages).toHaveLength(1);
		const greeting = snapshot.messages[0];
		expect(greeting?.variants.map((variant) => variant.content)).toEqual(["Greeting B", "Greeting A", "Greeting A"]);
		expect(greeting?.variants.map((variant) => variant.selected)).toEqual([true, false, false]);
		expect(greeting?.author).toEqual({
			participantId: snapshot.cast[1]?.id ?? null,
			capturedName: "Maren Voss",
			inCast: true,
		});
		expect(greeting?.historicalContext).toEqual({
			humanParticipantId: snapshot.cast[0]!.id,
			modelParticipantId: snapshot.cast[1]!.id,
		});
	});

	test("compiles greeting openings with owner-relative macros while storing them raw", () => {
		const snapshot = createConversationWithHistory(
			database,
			inputWith({
				participants: [
					{ definition: adHoc("Writer") },
					{
						definition: adHoc("Maren Voss", [
							"{{self}} greets {{other}}.",
							"Say \\{{self}} plainly.",
							"{{SELF}} and {{user}} stay literal.",
						]),
					},
				],
				control: { human: 0, model: 1 },
			}),
		);

		const greeting = snapshot.messages[0];
		expect(greeting?.variants.map((variant) => variant.content)).toEqual([
			"Maren Voss greets Writer.",
			"Say \\Maren Voss plainly.",
			"Maren Voss and {{user}} stay literal.",
		]);
		expect(greeting?.author).toEqual({
			participantId: snapshot.cast[1]?.id ?? null,
			capturedName: "Maren Voss",
			inCast: true,
		});

		// The stored openings remain raw and unexpanded.
		expect(snapshot.cast[1]?.openings).toEqual([
			"{{self}} greets {{other}}.",
			"Say \\{{self}} plainly.",
			"{{SELF}} and {{user}} stay literal.",
		]);
	});

	test("records a fork's source Character and seats it from any Cast position", () => {
		const library = createCharacterLibraryModule(database);
		const source = library.execute({
			type: "create",
			definition: {
				name: "Maren Voss",
				prompt: prompt({ identity: "Lighthouse archivist." }),
				sendAppearanceImages: true,
				openings: ["The lamp turns above you."],
			},
		});

		const snapshot = createConversationWithHistory(
			database,
			inputWith({
				participants: [
					participantSeed(source.name, { prompt: source.prompt, openings: source.openings, sourceCharacterId: source.id }),
					{ definition: adHoc("Writer") },
				],
				control: { human: 1, model: 0 },
			}),
		);

		const fork = snapshot.cast.find((participant) => participant.name === "Maren Voss");
		expect(fork).toMatchObject({ id: snapshot.control.modelParticipantId, sourceCharacterId: source.id });
	});

	test("allows both seats to fork the same Character as separate Participants", () => {
		const library = createCharacterLibraryModule(database);
		const source = library.execute({
			type: "create",
			definition: {
				name: "Twin Source",
				prompt: prompt(),
				sendAppearanceImages: true,
				openings: ["Only the model seat greets."],
			},
		});
		const forkDefinition = () => ({
			name: source.name,
			prompt: source.prompt,
			sendAppearanceImages: true,
			openings: source.openings,
		});

		const snapshot = createConversationWithHistory(
			database,
			inputWith({
				participants: [
					{ definition: forkDefinition(), sourceCharacterId: source.id },
					{ definition: forkDefinition(), sourceCharacterId: source.id },
				],
				control: { human: 0, model: 1 },
			}),
		);

		const [human, model] = snapshot.cast;
		expect(human?.id).not.toBe(model?.id);
		expect(human?.name).toBe(model?.name);
		expect(human?.sourceCharacterId).toBe(source.id);
		expect(model?.sourceCharacterId).toBe(source.id);
		expect(model?.prompt).toEqual(human?.prompt);

		// The greeting comes from the model seat's copy.
		expect(snapshot.messages[0]?.author?.participantId).toBe(model?.id);
	});

	test("normalizes Participant names while preserving case and Unicode", () => {
		const snapshot = createConversationWithHistory(
			database,
			inputWith({
				participants: [{ definition: adHoc("  JUNO Åshfeld-灯台  ") }, { definition: adHoc("Maren") }],
			}),
		);
		expect(snapshot.cast[0]?.name).toBe("JUNO Åshfeld-灯台");
	});

	test("rejects a blank Participant name or blank opening without partial writes", () => {
		expect(() =>
			createConversationWithHistory(
				database,
				inputWith({
					participants: [{ definition: adHoc("   ") }, { definition: adHoc("Maren") }],
				}),
			),
		).toThrow(InvalidConversationCreationError);
		expect(() =>
			createConversationWithHistory(
				database,
				inputWith({
					participants: [{ definition: adHoc("Writer") }, { definition: adHoc("Maren", ["Fine", "  "]) }],
				}),
			),
		).toThrow(InvalidConversationCreationError);

		expect(countRows(database, conversationTable)).toBe(0);
		expect(countRows(database, participantTable)).toBe(0);
		expect(countRows(database, participantPromptTable)).toBe(0);
		expect(countRows(database, participantOpeningTable)).toBe(0);
		expect(countRows(database, conversationControlTable)).toBe(0);
		expect(countRows(database, messageTable)).toBe(0);
	});

	test("requires two distinct Participants for native Control before commit", () => {
		// Same instance in both seats.
		expect(() =>
			createConversationWithHistory(
				database,
				inputWith({
					participants: [{ definition: adHoc("Solo") }, { definition: adHoc("Other") }],
					control: { human: 1, model: 1 },
				}),
			),
		).toThrow(InvalidConversationCreationError);

		// Seat referencing outside the Cast.
		expect(() => createConversationWithHistory(database, inputWith({ control: { human: 0, model: 5 } }))).toThrow(
			InvalidConversationCreationError,
		);

		expect(countRows(database, conversationTable)).toBe(0);
		expect(countRows(database, participantTable)).toBe(0);
	});

	test("preservation-style creation without Participants commits as incomplete", () => {
		const snapshot = createConversationWithHistory(database, {
			name: "Imported Conversation",
			data: [{ namespace: "archive", key: "source", value: "chat-export.json" }],
			messages: [
				{
					timestamp: "2026-08-20T10:00:00Z",
					data: [{ namespace: "import.sillytavern", key: "author.name", value: "Maren" }],
					variants: [{ content: "Reply", timestamp: "2026-08-20T10:00:00Z", selected: true }],
				},
			],
		});

		expect(snapshot.revision).toBe(0);
		expect(snapshot.cast).toEqual([]);
		expect(snapshot.control).toEqual({
			humanParticipantId: null,
			modelParticipantId: null,
		});
		expect(snapshot.playable).toBe(false);
		expect(snapshot.capabilities.compose).toEqual({
			available: false,
			reason: "conversation-not-playable",
		});

		// Imported history carries no fabricated authorship or pair.
		const [first] = snapshot.messages;
		expect(first?.author).toEqual(null);
		expect(first?.historicalContext).toEqual(null);

		expect(readTestConversationSnapshot(database, snapshot.id)).toEqual(snapshot);
	});

	test("keeps each Message's data with its owner across single, empty and multiple entries", () => {
		const timestamp = "2026-08-20T10:00:00Z";
		const author = { namespace: "source", key: "author", value: "  Maren " };
		const label = { namespace: "tags", key: "label", value: "" };
		const entries = [[author], [], [author, label], [label]];
		const { messages } = createConversationWithHistory(database, {
			name: "Archive",
			messages: entries.map((data) => ({ timestamp, data, variants: [{ timestamp, content: "Reply", selected: true }] })),
		});

		expect(messages.map((message) => message.data)).toEqual(entries);
	});

	test("creates a Chat with no Box loaded, and one whose Boxes all start off", async () => {
		const offFolder = resolve(".scratch", `create-${crypto.randomUUID()}`);
		const boxRows = (conversationId: number) =>
			database
				.query("SELECT namespace, key FROM conversation_data WHERE conversation_id = ? AND namespace LIKE 'box:%' ORDER BY namespace, key")
				.all(conversationId);
		try {
			writeBoxFiles(join(offFolder, "lantern"), {
				"shared-descriptor.ts":
					'export default { id: "lantern", sdk: 2, label: "Lantern", summary: "Hangs a lantern.", role: "system", startsEnabled: false, instructions: "" };',
				"server.ts": "export default {};",
			});
			await loadTestBoxes([offFolder]);
			expect(boxDescriptor("lantern").startsEnabled).toBe(false);
			const off = createConversationWithHistory(database, inputWith());
			expect(boxRows(off.id)).toEqual([]);
			await loadTestBoxes([]);
			const none = createConversationWithHistory(database, inputWith());
			expect(boxRows(none.id)).toEqual([]);
			expect(none.playable).toBe(true);
		} finally {
			rmSync(offFolder, { recursive: true, force: true });
		}
	});
});
