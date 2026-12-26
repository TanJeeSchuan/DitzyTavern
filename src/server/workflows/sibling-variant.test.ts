import { emptyPromptChannels } from "../../shared/definition";
import {
	type TestConversationSnapshot,
	applyCommand,
	openObservedDatabase,
	requireSnapshot,
	readTestConversationSnapshot,
	createConversationWithHistory,
	participantDefinition,
} from "../test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { SiblingVariantUnavailableError, type ParticipantDefinition } from "../conversation";
import type { PromptPlan } from "../prompt-compiler";
import { createFakeModelClient } from "../test-fixtures/model-client";
import { runGenerationLifecycle, startServerOwnedGeneration } from ".";
import { generateTerminalTailFixture } from "./test-fixtures";

// Targeted Swipe workflow: a new sibling Variant for an existing native
// Message is generated from the target Message's captured historical Control
// pair — its current Definitions and names, the current generation settings,
// and the selected history strictly preceding the target — without changing
// current Control or the Message's Author Stamp.

const prompt = (overrides: Partial<ParticipantDefinition["prompt"]> = {}): ParticipantDefinition["prompt"] => ({
	...emptyPromptChannels(),
	systemInstruction: "Keep the reply literary.",
	identity: "I am {{self}}, speaking to {{other}}.",
	scenario: "The fog closes in on the lantern house.",
	postHistoryInstruction: "End in silence.",
	...overrides,
});

const adHoc = (name: string, openings: string[] = []) => participantDefinition(name, { prompt: prompt(), openings });

describe("Historical sibling Variant generation", () => {
	let database: Database;
	let conversation: TestConversationSnapshot;
	let humanId: number;
	let modelId: number;

	beforeEach(() => {
		database = openObservedDatabase();
		const snapshot = createConversationWithHistory(database, {
			name: "Sibling Chat",
			participants: [{ definition: adHoc("Writer") }, { definition: adHoc("Maren Voss", ["The lamp turns above you."]) }],
			control: { human: 0, model: 1 },
		});
		conversation = snapshot;
		const human = snapshot.cast[0];
		const model = snapshot.cast[1];
		if (human === undefined || model === undefined) {
			throw new Error("Conversation setup missing Cast Participants.");
		}
		humanId = human.id;
		modelId = model.id;
	});

	afterEach(() => {
		database.close();
	});

	const generateOnce = async (contents: string[]) => {
		for (const [index, content] of contents.entries()) {
			conversation = await generateTerminalTailFixture(database, {
				connection: null,
				conversationId: conversation.id,
				timestamp: new Date(Date.UTC(2026, 7, 20, 13, index, 0)).toISOString(),
				modelClient: createFakeModelClient(() => content),
			});
		}
	};

	const adaptiveControl = async () => {
		// Current model Control moves to a third Participant while the older
		// Messages keep their captured Writer/Maren pair.
		const withJuno = applyCommand(database, {
			conversationId: conversation.id,
			expectedRevision: conversation.revision,
			action: { type: "add-participant", definition: adHoc("Juno Ashfeld") },
		});
		conversation = withJuno;
		const junoId = withJuno.cast[2]?.id ?? 0;
		conversation = applyCommand(database, {
			conversationId: conversation.id,
			expectedRevision: conversation.revision,
			action: { type: "assign-control", seat: "model", participantId: junoId },
		});
		return junoId;
	};

	const sibling = async (messageId: number, content: string) => {
		let plan: PromptPlan | undefined;
		await runGenerationLifecycle(database, {
			connection: null,
			conversationId: conversation.id,
			target: { kind: "sibling", messageId },
			timestamp: "2026-08-20T14:00:00Z",
			modelClient: createFakeModelClient(({ promptPlan }) => {
				plan = promptPlan;
				return content;
			}),
		});
		if (!plan) throw new Error("Missing sibling Prompt Plan.");
		conversation = requireSnapshot(database, conversation.id);
		return { committed: conversation, plan };
	};

	test("a sibling Variant for an older Message uses its historical pair after current model Control changes, leaving Control and the Author Stamp untouched", async () => {
		const greeting = conversation.messages[0];
		if (greeting === undefined) throw new Error("Greeting missing.");
		const originalAuthor = greeting.author;

		await generateOnce(["First reply."]);
		const generated = conversation.messages.at(-1);
		if (generated === undefined) throw new Error("Generated Message missing.");

		// Current model Control moves to Juno after both Messages existed.
		const junoId = await adaptiveControl();
		expect(conversation.control.modelParticipantId).toBe(junoId);

		const { committed, plan } = await sibling(generated.id, "Alternative to the first reply.");

		// The plan comes from the historical pair, never from Juno.
		const identities = plan.blocks.filter((block) => block.kind === "identity");
		expect(identities).toEqual([
			{
				kind: "identity",
				role: "human",
				content: "I am Writer, speaking to Maren Voss.",
			},
			{
				kind: "identity",
				role: "model",
				content: "I am Maren Voss, speaking to Writer.",
			},
		]);
		// The Phone names every Cast member it can text, Juno included.
		expect(JSON.stringify(plan.blocks.filter((block) => block.kind !== "box:phone"))).not.toContain("Juno");

		// The sibling lands on the target Message; Control stays on Juno.
		const message = committed.messages.find((candidate) => candidate.id === generated.id);
		expect(message?.variants.map((variant) => variant.content)).toEqual(["First reply.", "Alternative to the first reply."]);
		expect(message?.variants[1]?.selected).toBe(true);
		expect(message?.author).toEqual(originalAuthor);
		expect(message?.author).toEqual(generated.author);
		expect(message?.historicalContext).toEqual({
			humanParticipantId: humanId,
			modelParticipantId: modelId,
		});
		expect(committed.control.modelParticipantId).toBe(junoId);
		expect(committed.control.humanParticipantId).toBe(humanId);
		expect(committed.messages).toHaveLength(2);
	});

	test("a current Definition change of the historical model Participant contributes to a later sibling generation while the Message keeps its captured author name", async () => {
		const greeting = conversation.messages[0];
		if (greeting === undefined) throw new Error("Greeting missing.");

		await generateOnce(["The keeper answers."]);

		// Rename the historical model Participant and replace its Prompt.
		const renamed = applyCommand(database, {
			conversationId: conversation.id,
			expectedRevision: conversation.revision,
			action: {
				type: "rename-participant",
				participantId: modelId,
				name: "Maren Renamed",
			},
		});
		conversation = renamed;
		conversation = applyCommand(database, {
			conversationId: conversation.id,
			expectedRevision: conversation.revision,
			action: {
				type: "replace-participant-prompt",
				participantId: modelId,
				prompt: prompt({ identity: "I am the keeper of {{other}}'s light." }),
			},
		});

		const { committed, plan } = await sibling(greeting.id, "A renewed opening.");

		expect(plan.blocks.filter((block) => block.kind === "history")).toEqual([]);
		expect(plan.blocks.find((block) => block.kind === "identity" && block.role === "model")?.content).toBe(
			"I am the keeper of Writer's light.",
		);
		// The Message continues displaying the captured author name.
		const message = committed.messages.find((candidate) => candidate.id === greeting.id);
		expect(message?.author).toEqual({
			participantId: modelId,
			capturedName: "Maren Voss",
			inCast: true,
		});
		expect(message?.variants.map((variant) => variant.content)).toEqual(["The lamp turns above you.", "A renewed opening."]);
	});

	test("sibling generation uses the selected history strictly preceding the target Message", async () => {
		const greeting = conversation.messages[0];
		if (greeting === undefined) throw new Error("Greeting missing.");

		await generateOnce(["First reply.", "Second reply."]);
		const first = conversation.messages[1];
		const second = conversation.messages[2];
		if (first === undefined || second === undefined) {
			throw new Error("Generated Messages missing.");
		}

		// A later Message's plan includes the first generated Message but not
		// itself, and not the Messages that follow it.
		const { plan: laterPlan } = await sibling(second.id, "For the second message.");

		// The middle Message's plan sees only the greeting: Messages after
		// the target are not part of its preceding selected history.
		const { plan: middlePlan } = await sibling(first.id, "For the first message.");

		const historyOf = (plan: PromptPlan) => plan.blocks.filter((block) => block.kind === "history").map((entry) => entry.content);

		expect(historyOf(laterPlan)).toEqual(["The lamp turns above you.", "First reply."]);
		expect(historyOf(middlePlan)).toEqual(["The lamp turns above you."]);

		// Selecting a different Variant of the preceding Message changes the
		// sibling plan's history.
		const selected = first.variants[0];
		if (selected === undefined) throw new Error("Variant missing.");
		conversation = applyCommand(database, {
			conversationId: conversation.id,
			expectedRevision: conversation.revision,
			action: {
				type: "create-variant",
				messageId: first.id,
				sourceVariantId: selected.id,
				content: "Selected alternative.",
			},
		});
		const { plan: afterSelection } = await sibling(second.id, "After the selection.");
		expect(historyOf(afterSelection)).toEqual(["The lamp turns above you.", "Selected alternative."]);
	});

	test("missing historical context denies new sibling generation with the typed reason before the transport", async () => {
		const imported = createConversationWithHistory(database, {
			name: "Mixed Chat",
			participants: [{ definition: adHoc("Writer") }, { definition: adHoc("Maren Voss") }],
			control: { human: 0, model: 1 },
			messages: [
				{
					timestamp: "2026-08-20T10:00:00Z",
					variants: [
						{
							content: "Preserved",
							timestamp: "2026-08-20T10:00:00Z",
							selected: true,
						},
					],
				},
			],
		});
		const message = imported.messages[0];
		if (message === undefined) throw new Error("Message missing.");

		let contacted = false;
		await expect(
			runGenerationLifecycle(database, {
				connection: null,
				conversationId: imported.id,
				target: { kind: "sibling", messageId: message.id },
				modelClient: createFakeModelClient(() => {
					contacted = true;
					return "Never reached";
				}),
			}),
		).rejects.toThrow(SiblingVariantUnavailableError);
		expect(contacted).toBe(false);
	});

	test("a zero-output transport failure removes its provisional sibling and restores the prior selection", async () => {
		const greeting = conversation.messages[0];
		if (greeting === undefined) throw new Error("Greeting missing.");
		const before = readTestConversationSnapshot(database, conversation.id);
		if (before === undefined) throw new Error("Snapshot missing.");

		await expect(
			runGenerationLifecycle(database, {
				connection: null,
				conversationId: conversation.id,
				target: { kind: "sibling", messageId: greeting.id },
				modelClient: createFakeModelClient(() => {
					throw new Error("Transport down.");
				}),
			}),
		).rejects.toThrow("Transport down.");

		const after = readTestConversationSnapshot(database, conversation.id);
		expect(after?.messages).toEqual(before.messages);
		// Acceptance and terminal removal are both authoritative lifecycle
		// transitions even though no durable Variant remains.
		expect(after?.revision).toBe(before.revision + 2);
	});

	test("a sibling transport failure preserves visible partial output as interrupted", async () => {
		const greeting = conversation.messages[0];
		if (greeting === undefined) throw new Error("Greeting missing.");

		await runGenerationLifecycle(database, {
			connection: null,
			conversationId: conversation.id,
			target: { kind: "sibling", messageId: greeting.id },
			modelClient: createFakeModelClient(() => [
				{ type: "content", text: "Partial sibling." },
				{ type: "failed", kind: "transport", message: "Connection dropped." },
			]),
		});
		conversation = requireSnapshot(database, conversation.id);

		const message = conversation.messages.find((candidate) => candidate.id === greeting.id);
		expect(message?.variants.map((variant) => variant.content)).toEqual(["The lamp turns above you.", "Partial sibling."]);
		expect(message?.variants[1]?.selected).toBe(true);
		expect(message?.variants[1]?.data).toEqual(
			expect.arrayContaining([
				{ namespace: "generation", key: "outcome", value: "interrupted" },
				{ namespace: "generation", key: "error", value: "Connection dropped." },
			]),
		);
	});

	test("parallel siblings reserve distinct active targets at one response position", async () => {
		const greeting = conversation.messages[0];
		if (greeting === undefined) throw new Error("Greeting missing.");
		const firstGate = Promise.withResolvers<void>();
		const secondGate = Promise.withResolvers<void>();
		const held = (text: string, gate: Promise<void>) =>
			createFakeModelClient(() =>
				(async function* () {
					yield { type: "content" as const, text };
					await gate;
					yield { type: "finished" as const, finishReason: "stop" as const };
				})(),
			);

		const first = startServerOwnedGeneration(database, {
			connection: null,
			conversationId: conversation.id,
			target: { kind: "sibling", messageId: greeting.id },
			modelClient: held("First sibling", firstGate.promise),
		});
		const firstAccepted = await first.accepted;
		const second = startServerOwnedGeneration(database, {
			connection: null,
			conversationId: conversation.id,
			target: { kind: "sibling", messageId: greeting.id },
			modelClient: held("Second sibling", secondGate.promise),
		});
		const secondAccepted = await second.accepted;
		const active = readTestConversationSnapshot(database, conversation.id);
		expect(active?.activeGenerations.map((entry) => entry.generationId)).toEqual([firstAccepted.generationId, secondAccepted.generationId]);
		expect(firstAccepted.provisionalVariantId).not.toBe(secondAccepted.provisionalVariantId);

		firstGate.resolve();
		secondGate.resolve();
		const [firstResult, secondResult] = await Promise.all([first.result, second.result]);
		expect(firstResult).toEqual(
			expect.objectContaining({
				generationId: firstAccepted.generationId,
				messageId: greeting.id,
				provisionalVariantId: firstAccepted.provisionalVariantId,
			}),
		);
		expect(secondResult).toEqual(
			expect.objectContaining({
				generationId: secondAccepted.generationId,
				messageId: greeting.id,
				provisionalVariantId: secondAccepted.provisionalVariantId,
			}),
		);
		const settled = requireSnapshot(database, conversation.id);
		const variants = settled.messages.find(({ id }) => id === greeting.id)?.variants ?? [];
		expect(variants.map(({ content }) => content)).toEqual(["The lamp turns above you.", "First sibling", "Second sibling"]);
		expect(variants.filter(({ selected }) => selected)).toHaveLength(1);
		expect(settled.activeGenerations).toEqual([]);
	});
});
