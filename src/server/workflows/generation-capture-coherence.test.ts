import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import {
	readTestConversationSnapshot,
	createConversationWithHistory,
	openObservedDatabase,
	participantSeed,
} from "../test-fixtures/conversation";
import { executeConversationCommand } from "../conversation";
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { initializeConnectionSecretKey } from "../connection-secrets";
import { configureDecisionModels } from "../contract/decision-model-test-fixtures";
import { importNativePromptPreset, selectConversationPromptPreset } from "../prompt-preset";
import { loreEntryFixture } from "../lorebook/fixtures";
import { importNativeLorebook, executeLorebookCommand } from "../lorebook/library";
import { captureGeneration, withGenerationBoxOperations } from "./generate-capture";
import { captureGenerationPreview, createGenerationPreviewAsync, previewRecordFor } from "./generation-preview";
import type { PromptPlan } from "../prompt-compiler";
import { createConnectionSettingsModule } from "../connection-settings";
import { GenerationCoordinator } from "../application/generation-coordinator";
import { gracefullyShutdownGenerations } from "./generation-recovery";

const setup = (semanticTriggers = ["meaning of signal"]) => {
	const database = openObservedDatabase();
	initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.from(new Uint8Array(32).fill(5)).toString("base64") } });
	configureDecisionModels(database);
	const conversation = createConversationWithHistory(database, {
		name: "Capture Coherence",
		participants: [participantSeed("Writer"), participantSeed("Maren", { openings: ["The lamp turns above you."] })],
		control: { human: 0, model: 1 },
	});
	const preset = importNativePromptPreset(database, {
		name: "Lore Capture",
		slots: [
			{ reference: "history", enabled: true },
			{ reference: "lore", enabled: true, role: "system" },
		],
	});
	selectConversationPromptPreset(drizzle(database), { conversationId: conversation.id, promptPresetId: preset.id });
	const book = importNativeLorebook(database, {
		name: "Captured World",
		description: "",
		entries: [
			loreEntryFixture({
				title: "Signal",
				content: "Captured before the edit.",
				keywords: ["signal"],
				semanticTriggers,
				priority: 1,
			}),
		],
	});
	executeConversationCommand(database, {
		conversationId: conversation.id,
		expectedRevision: conversation.revision,
		action: { type: "attach-chat", bookId: book.id },
	});
	return { database, conversationId: conversation.id, targetMessageId: conversation.messages.at(-1)?.id, book };
};

const loreText = (plan: PromptPlan): string => plan.blocks.find((block) => block.kind === "lore")?.content ?? "";

const editSignal = ({ database, book }: ReturnType<typeof setup>) =>
	executeLorebookCommand(database, {
		type: "save-entry",
		bookId: book.id,
		expectedRevision: book.revision,
		entryId: book.entries[0]!.id,
		entry: { ...book.entries[0]!, content: "Edited after capture." },
	});

describe("generation capture coherence", () => {
	let databases: Database[] = [];
	afterEach(() => {
		for (const database of databases) database.close();
		databases = [];
	});

	for (const kind of ["send", "continuation", "sibling"] as const) {
		test(`${kind} retains its captured Lore while semantic preparation is suspended`, async () => {
			const state = setup();
			databases.push(state.database);
			const targetMessageId = state.targetMessageId;
			if (targetMessageId === undefined) throw new Error("The setup did not create a target Message.");

			const semanticStarted = Promise.withResolvers<void>();
			const semanticRelease = Promise.withResolvers<void>();
			let requestCount = 0;
			const preparationFetch = async () => {
				requestCount += 1;
				if (requestCount === 1) {
					semanticStarted.resolve();
					await semanticRelease.promise;
				}
				return Response.json({ answers: { trigger_0: { type: "noul", noul: 0.9 } } });
			};

			const database = state.database;
			const pending = captureGeneration(
				database,
				kind === "send"
					? { kind: "send", content: "signal" }
					: kind === "continuation"
						? { kind: "continuation" }
						: { kind: "sibling", messageId: targetMessageId },
				{ connection: null, conversationId: state.conversationId, preparationFetch },
			);

			await semanticStarted.promise;
			editSignal(state);
			semanticRelease.resolve();

			const result = await pending;
			expect(result.plan.loreActivation?.evidence).toContainEqual(
				expect.objectContaining({ entry: expect.objectContaining({ content: "Captured before the edit." }) }),
			);
			if (kind !== "sibling") {
				expect(loreText(result.plan.promptPlan)).toContain("Captured before the edit.");
				expect(loreText(result.plan.promptPlan)).not.toContain("Edited after capture.");
			}
		});
	}

	test("a keyword-only Lorebook matches without calling the configured Decision Model", async () => {
		const state = setup([]);
		databases.push(state.database);
		let requests = 0;
		const { plan } = await captureGeneration(
			state.database,
			{ kind: "send", content: "signal" },
			{
				conversationId: state.conversationId,
				connection: null,
				preparationFetch: async () => {
					requests++;
					return new Response(null, { status: 503 });
				},
			},
		);
		expect(loreText(plan.promptPlan)).toBe("Captured before the edit.");
		expect(requests).toBe(0);
	});

	test("an inspected plan keeps its keyword fallback until a Lore edit requires a refresh", async () => {
		const state = setup();
		databases.push(state.database);
		const target = { kind: "send", content: "signal" } as const;
		const context = { database: state.database, conversationId: state.conversationId, connection: null };
		const record = await createGenerationPreviewAsync(state.database, {
			...context,
			target,
			preparationFetch: async () => new Response(null, { status: 503 }),
		});
		const accept = () =>
			withGenerationBoxOperations(context, () =>
				captureGenerationPreview(context, { record, editedPlan: record.capture.plan.promptPlan }, target),
			);
		const { plan } = await accept();
		expect(plan.loreActivation?.mode).toBe("keyword-fallback");
		expect(loreText(plan.promptPlan)).toBe("Captured before the edit.");
		editSignal(state);
		await expect(accept()).rejects.toThrow("The Prompt Plan is stale.");
	});

	test("shutdown cancels suspended preparation before acceptance", async () => {
		const state = setup();
		databases.push(state.database);
		const masterKey = new Uint8Array(32).fill(5);
		createConnectionSettingsModule(state.database, { masterKey }).createProfile({
			expectedRevision: createConnectionSettingsModule(state.database, { masterKey }).get().revision,
			profile: {
				...blankConnectionProfileDraft,
				displayName: "Shutdown",
				requestUrl: "http://127.0.0.1:43127/v1/",
				adapter: "deepseek",
				timeoutMs: null,
			},
			credential: "shutdown-test-secret",
		});
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let preparationSignal: AbortSignal | null | undefined;
		const coordinator = new GenerationCoordinator(state.database, {
			masterKey,
			fetch: async (_input, init) => {
				preparationSignal = init?.signal;
				requested.resolve();
				await release.promise;
				return Response.json({ answers: { trigger_0: { type: "noul", noul: 0.9 } } });
			},
		});
		const snapshot = readTestConversationSnapshot(state.database, state.conversationId)!;
		const pending = coordinator.startGeneration({
			conversationId: state.conversationId,
			expectedRevision: snapshot.revision,
			target: { kind: "send", content: "signal" },
		});
		await requested.promise;
		const rejected = pending.catch((error: Error) => error);
		await gracefullyShutdownGenerations(state.database);
		expect(preparationSignal?.aborted).toBe(true);
		expect(await rejected).toBeInstanceOf(Error);
		await expect(pending).rejects.toThrow("shutting down");
		release.resolve();
		expect(readTestConversationSnapshot(state.database, state.conversationId)?.messages).toEqual(snapshot.messages);
	}, 3_000);

	test("a slower preview cannot replace a newer preview for the same Conversation", async () => {
		const state = setup();
		databases.push(state.database);
		const firstReady = Promise.withResolvers<void>();
		const firstRelease = Promise.withResolvers<void>();
		let requests = 0;
		const preparationFetch = async () => {
			requests += 1;
			if (requests === 1) {
				firstReady.resolve();
				await firstRelease.promise;
			}
			return Response.json({ answers: { trigger_0: { type: "noul", noul: 0.9 } } });
		};
		const input = { database: state.database, conversationId: state.conversationId, preparationFetch };
		const older = createGenerationPreviewAsync(state.database, { connection: null, ...input, target: { kind: "send", content: "older" } });
		await firstReady.promise;
		const newer = await createGenerationPreviewAsync(state.database, {
			connection: null,
			...input,
			target: { kind: "send", content: "newer" },
		});
		firstRelease.resolve();
		await older;
		expect(previewRecordFor(state.database, newer.id, state.conversationId).id).toBe(newer.id);
	});
	test("independent databases retain previews for identical Conversation IDs", async () => {
		const first = setup();
		const second = setup();
		databases.push(first.database, second.database);
		expect(first.conversationId).toBe(second.conversationId);
		const left = await createGenerationPreviewAsync(first.database, {
			connection: null,
			conversationId: first.conversationId,
			target: { kind: "send", content: "First application." },
		});
		const right = await createGenerationPreviewAsync(second.database, {
			connection: null,
			conversationId: second.conversationId,
			target: { kind: "send", content: "Second application." },
		});
		expect(previewRecordFor(first.database, left.id, first.conversationId).id).toBe(left.id);
		expect(previewRecordFor(second.database, right.id, second.conversationId).id).toBe(right.id);
	});
});
