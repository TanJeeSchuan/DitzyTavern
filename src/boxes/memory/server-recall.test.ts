import { boxDescriptor } from "../../shared/contract/box";
import { insertPassage, openObservedDatabase, readTestConversationSnapshot, setBoxState } from "../../server/test-fixtures/conversation";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Value } from "@sinclair/typebox/value";
import { memoryActivationRecord, type MemoryActivationRecord, type MemoryCandidateJudgment } from "./contract";
import { initializeConnectionSecretKey } from "../../server/connection-secrets";
import { memoryClaim as judgedClaim } from "./server-test-fixtures";
import { createConversationRoutes } from "../../server/contract/conversation";
import {
	completeGeneration,
	postGeneration,
	captureModelFetch,
	createChat,
	key,
	readOperation,
	readPreset,
	toggleBlock,
	withProfile,
} from "../../server/contract/prompt-preset-test-fixtures";
import { renderMemoryClaim } from "./shared";
import { formatImageReference } from "../../shared/image-reference";
import type { ModelFetch } from "../../server/model-client";
import type { GenerationJsonValue } from "../../shared/contract/json-value";
import type { BoxTraces } from "../../shared/contract/box-generation";
import { generationPreview, type PromptPlan } from "../../shared/contract/conversation-schema";
import { configureDecisionModels } from "../../server/contract/decision-model-test-fixtures";
import { applyMemorySettings, readMemorySettings } from "./server-settings";
import { mergeMemoryLabels, readConversationMemories, setMemoryAllowance } from "./server-memories";
import { readMemoryChatSettings } from "./server-chat";
import { captureMemoryRecallSnapshot } from "./server-recall";
import { sha256 } from "../../server/hash";
import { applyBoxDecisionSettings, readBoxDecisionSettings } from "../../server/box/decision-settings";
import { resetWriterRecord, writeAutomaticRecord, writeDigestError, writeWriterRecord } from "../../server/box/records";
import { readBoxLifecycles } from "../../server/box/setup";

/** A context this small leaves no Message sure of its place in history, so recall judges every claim. */
const shrinkContext = (database: Database, conversationId: number) =>
	database.run(
		"UPDATE conversation_generation_settings SET settings_json = json_set(settings_json, '$.contextLimit', 5000, '$.responseBudget', 1024) WHERE conversation_id = ?",
		[conversationId],
	);

/** @approved Memory's trace in a preview or inspection read, beside the host's budget evidence for its block. */
const memoryTrace = (read: { boxTraces: BoxTraces }) => read.boxTraces["box:memory"];
const memoryOf = (read: { boxTraces: BoxTraces }) => memoryTrace(read)?.trace;

const insertSelectedSource = (database: Database, conversationId: number, content = "Maren returned Writer's key.", position = 1) =>
	insertPassage(database, conversationId, { position, content, timestamp: "2026-09-23T00:00:00.000Z" });

const memoryClaim = (messageId: number, claim: string, excerpt: string, attribution = "Narrated event") =>
	judgedClaim(messageId, ["Maren", "Writer"], {
		claim,
		excerpt,
		attribution,
		probabilities: { "support:supported": 1, "usefulness:retain": 1 },
	});

const instanceOf = (database: Database, conversationId: number) => readBoxLifecycles(drizzle(database), conversationId).memory!.instance;
const contentOf = (database: Database, variantId: number) =>
	database.query<{ content: string }, [number]>("SELECT content FROM message_variant WHERE id = ?").get(variantId)!.content;

// @approved
//  What Memory's digest leaves for one Variant: its automatic record for the
//  current text.
const remember = (database: Database, conversationId: number, variantId: number, claims: MemoryCandidateJudgment[]) => {
	writeAutomaticRecord(
		drizzle(database),
		boxDescriptor("memory"),
		instanceOf(database, conversationId),
		variantId,
		{ claims },
		sha256(contentOf(database, variantId)),
	);
};

const correct = (database: Database, conversationId: number, variantId: number, claims: MemoryCandidateJudgment[]) =>
	writeWriterRecord(drizzle(database), boxDescriptor("memory"), instanceOf(database, conversationId), variantId, { claims });

type Judged = { claim: string; attribution: string };
/** Answers recall's questions: `score` for each claim's relevance, and `verdict` for a claim beside the later finalists. */
type Judge = { score?: (memory: Judged) => number; verdict?: (claim: Judged) => "stands" | "repeated" | "outdated" };

/** The questions each Decision Model request carried. */
type RecallCounts = { requests: { state: { scene?: string; claims?: Judged[] }; questions: number }[]; decisions: number };
const recallCounts = (): RecallCounts => ({ requests: [], decisions: 0 });

/** The Decision Model answers as `judge` says, or finds every claim useful and standing; writing requests are captured. */
const recallFetch =
	(
		counts: RecallCounts,
		writing: ModelFetch = captureModelFetch().fetch,
		{ score = () => 2, verdict = () => "stands" as const }: Judge = {},
	): ModelFetch =>
	async (input, init) => {
		if (!String(input).endsWith("/systemone")) return writing(input, init);
		// SAFETY: recall builds this request, and the fake reads only the fields recall's questions carry.
		const { state, questions } = JSON.parse(String(init?.body)) as {
			state: RecallCounts["requests"][number]["state"];
			questions: Record<string, { type: "score" | "choice"; instructions: { memory: Judged; claim: Judged } }>;
		};
		counts.decisions += 1;
		counts.requests.push({ state, questions: Object.keys(questions).length });
		return Response.json({
			answers: Object.fromEntries(
				Object.entries(questions).map(([name, { type, instructions }]) => {
					if (type === "choice") {
						const choice = verdict(instructions.claim);
						return [name, { type, choice, probabilities: { stands: 0, repeated: 0, outdated: 0, [choice]: 1 } }];
					}
					const value = score(instructions.memory);
					return [name, { type, score: value, probabilities: { 0: 0, 1: 0, 2: 0, 3: 0, [Math.round(value)]: 1 } }];
				}),
			),
		});
	};

const post = (path: string, body: GenerationJsonValue) =>
	new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const nextScene = "The next scene begins.";
const previewSend = async (app: ReturnType<typeof createConversationRoutes>, conversationId: number, content = nextScene) => {
	const response = await postGeneration(app, conversationId, "/preview", { target: { kind: "send", content } });
	expect(response.status).toBe(200);
	return Value.Parse(generationPreview, await response.json());
};

const acceptSend = (
	app: ReturnType<typeof createConversationRoutes>,
	conversationId: number,
	expectedRevision: number,
	preview: Awaited<ReturnType<typeof previewSend>>,
	promptPlan = preview.promptPlan,
) =>
	postGeneration(app, conversationId, "", { kind: "send", expectedRevision, content: nextScene, previewId: preview.previewId, promptPlan });

const rememberedChat = async (database: Database) => {
	const conversation = createChat(database);
	const source = insertSelectedSource(database, conversation.id);
	configureDecisionModels(database, key);
	shrinkContext(database, conversation.id);
	withProfile(database);
	remember(database, conversation.id, source.variantId, [
		memoryClaim(source.messageId, "Maren returned Writer's key.", "Maren returned Writer's key."),
	]);
	return { conversation, source };
};

describe("Memory recall in Generation preparation", () => {
	let database: Database;

	beforeEach(() => {
		database = openObservedDatabase();
		initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.from(key).toString("base64") } });
	});

	afterEach(() => {
		database.close();
	});

	test("accepts the exact captured Memory after a digest lands in the background", async () => {
		const conversation = createChat(database);
		const source = insertSelectedSource(database, conversation.id);
		shrinkContext(database, conversation.id);
		withProfile(database);
		const requests: { role: string; content: string }[][] = [];
		const app = createConversationRoutes(database, {
			masterKey: key,
			fetch: captureModelFetch({ onCapture: (request) => requests.push(request.messages) }).fetch,
		});
		const preview = await previewSend(app, conversation.id);
		expect(memoryOf(preview)).toMatchObject({ state: "rebuilding", candidates: [], pendingSourceCount: 1 });
		remember(database, conversation.id, source.variantId, [
			memoryClaim(source.messageId, "Maren returned Writer's key.", "Maren returned Writer's key."),
		]);
		const editedText = "Keep the inspected context for this attempt.";
		const editedPlan: PromptPlan = {
			...preview.promptPlan,
			blocks: preview.promptPlan.blocks.map((block) => (block.kind === "system-instruction" ? { ...block, content: editedText } : block)),
		};
		const accepted = await acceptSend(app, conversation.id, conversation.revision, preview, editedPlan);
		expect(accepted.status).toBe(200);
		const { generationId } = await accepted.json();
		await completeGeneration(app, conversation.id, generationId);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContainEqual({ role: "system", content: editedText });
		expect(requests[0]).not.toContainEqual({
			role: "system",
			content: "[Message 1] Maren returned Writer's key. (attribution: Narrated event)",
		});
		const inspection = await app.handle(
			new Request(`http://localhost/api/conversations/${conversation.id}/generations/${generationId}/inspection`),
		);
		expect(await inspection.json()).toMatchObject({ boxTraces: preview.boxTraces });
	});

	/** A Chat holding `claims`, one Message each, in story order. */
	const chatOf = (claims: readonly string[]) => {
		const conversation = createChat(database);
		configureDecisionModels(database, key);
		shrinkContext(database, conversation.id);
		withProfile(database);
		for (const [index, claim] of claims.entries()) {
			const source = insertSelectedSource(database, conversation.id, claim, index + 1);
			remember(database, conversation.id, source.variantId, [memoryClaim(source.messageId, claim, claim)]);
		}
		return conversation;
	};
	const recall = async (conversationId: number, judge: Judge, counts = recallCounts()) => {
		const app = createConversationRoutes(database, { masterKey: key, fetch: recallFetch(counts, undefined, judge) });
		const preview = await previewSend(app, conversationId);
		const content = preview.promptPlan.blocks.find((block) => block.kind === "box:memory")?.content ?? "";
		return {
			counts,
			trace: Value.Parse(memoryActivationRecord, memoryOf(preview)),
			recalled: content.split("\n\n").map((line) => line.replace(/^\[Message \d+\] /, "").replace(/ \(attribution: .*$/, "")),
		};
	};

	test("judges every claim, however old, and recalls the eight most relevant", async () => {
		const claims = Array.from({ length: 230 }, (_, index) => `Clue ${index}.`);
		const { id } = chatOf(claims);
		// The oldest claims matter most, so a shortlist of recent claims would miss them.
		const { recalled, counts, trace } = await recall(id, { score: ({ claim }) => 3 - Number(/\d+/.exec(claim)![0]) / 100 });
		expect(recalled).toEqual(claims.slice(0, 8));
		expect(
			counts.requests
				.filter(({ state }) => state.scene !== undefined)
				.map(({ questions }) => questions)
				.sort(),
		).toEqual([100, 100, 30]);
		expect(trace).toMatchObject({ judgedCount: 230, inHistoryCount: 0, readyRecordCount: 230 });
		expect(trace.candidates).toHaveLength(64);
		expect(trace.candidates[8]).toMatchObject({ messageId: expect.any(Number), admission: "not-selected" });
	});

	test("leaves out a claim that a later one repeats or makes untrue, and fills its place", async () => {
		const claims = [
			"The key is in the lodge.",
			"The key is brass.",
			"The key is made of brass.",
			"The key is in the cellar.",
			...Array.from({ length: 8 }, (_, index) => `Clue ${index}.`),
		];
		const { id } = chatOf(claims);
		const { recalled, counts, trace } = await recall(id, {
			score: ({ claim }) => (claim.startsWith("The key") ? 3 : 2),
			verdict: ({ claim }) => (claim.endsWith("lodge.") ? "outdated" : claim === "The key is brass." ? "repeated" : "stands"),
		});
		expect(new Set(recalled)).toEqual(new Set(["The key is in the cellar.", "The key is made of brass.", ...claims.slice(-6)]));
		expect(counts.requests.at(-1)!.state.claims!.map(({ claim }) => claim)).toEqual(claims);
		expect(
			trace.candidates
				.filter(({ admission }) => admission === "outdated" || admission === "repeated")
				.map(({ sourcePosition, admission }) => [sourcePosition, admission])
				.sort(),
		).toEqual([
			[1, "outdated"],
			[2, "repeated"],
		]);
	});

	test("keeps a claim when the Decision Model is unsure whether a later one replaced it", async () => {
		const { id } = chatOf(["Joss says Mara set the fire.", "Tev says Mara did not set the fire."]);
		const answer = recallFetch(recallCounts());
		const app = createConversationRoutes(database, {
			masterKey: key,
			fetch: async (input, init) =>
				String(init?.body).includes('"claim_1"')
					? Response.json({
							answers: { claim_1: { type: "choice", choice: "outdated", probabilities: { stands: 0.36, repeated: 0, outdated: 0.64 } } },
						})
					: answer(input, init),
		});
		expect((await previewSend(app, id)).promptPlan.blocks.find((block) => block.kind === "box:memory")?.content).toContain(
			"Joss says Mara set the fire.",
		);
	});

	test("a claim too large for the Memory Allowance takes no place from the ones that fit", async () => {
		const long = Array.from({ length: 13 }, (_, index) => `Clue ${index} ${"about the brass key ".repeat(30)}.`);
		const { id } = chatOf([...long, "The key is brass."]);
		setMemoryAllowance(database, id, { expectedRevision: readMemoryChatSettings(database, id).revision, allowance: 60 });
		const app = createConversationRoutes(database, {
			masterKey: key,
			fetch: recallFetch(recallCounts(), undefined, { score: ({ claim }) => (claim === "The key is brass." ? 2 : 3) }),
		});
		const trace = memoryTrace(await previewSend(app, id))!;
		expect(trace.finalText).toBe(`[Message 14] ${renderMemoryClaim({ claim: "The key is brass.", attribution: "Narrated event" })}`);
		expect(trace.items.filter(({ admission }) => admission === "oversized")).toHaveLength(13);
	});

	test("compares only as many claims as a small Decision Model's state holds, and still recalls the rest", async () => {
		const claims = Array.from({ length: 12 }, (_, index) => `Clue ${index} ${"about the brass key ".repeat(40)}.`);
		const { id } = chatOf(claims);
		setMemoryAllowance(database, id, { expectedRevision: readMemoryChatSettings(database, id).revision, allowance: 20_000 });
		const { revision, ...selection } = readBoxDecisionSettings(database, "memory");
		applyBoxDecisionSettings(database, "memory", {
			type: "apply",
			expectedRevision: revision,
			...selection,
			decisionStateTokenLimit: 1000,
		});
		const { counts, recalled } = await recall(id, {});
		const compared = counts.requests.at(-1)!.state.claims!.length;
		expect(compared).toBeGreaterThan(1);
		expect(compared).toBeLessThan(12);
		expect(recalled).toHaveLength(8);
	});

	test("spends no place on a claim remembered twice in the same words", async () => {
		const { id } = chatOf(["The key is brass.", "The key is brass.", ...Array.from({ length: 7 }, (_, index) => `Clue ${index}.`)]);
		const { recalled, trace } = await recall(id, {});
		expect(recalled).toHaveLength(8);
		expect(new Set(recalled).size).toBe(8);
		expect(trace.candidates.find(({ admission }) => admission === "duplicate-rendering")?.sourcePosition).toBe(1);
	});

	test("does not judge claims whose Message the prompt holds, except the Writer's corrections", async () => {
		const { id } = chatOf(["The key is brass.", "The lodge is empty."]);
		database.run(
			"UPDATE conversation_generation_settings SET settings_json = json_set(settings_json, '$.contextLimit', 200000) WHERE conversation_id = ?",
			[id],
		);
		const held = await recall(id, {});
		expect(held.counts.decisions).toBe(0);
		expect(held.trace).toMatchObject({ state: "ready", readyRecordCount: 2, inHistoryCount: 2, judgedCount: 0, candidates: [] });
		const [first] = readTestConversationSnapshot(database, id)!.messages.filter(
			({ variants }) => variants[0]!.content === "The key is brass.",
		);
		correct(database, id, first!.variants[0]!.id, [memoryClaim(first!.id, "The key is silver.", "The key is brass.")]);
		expect((await recall(id, {})).recalled).toEqual(["The key is silver."]);
	});

	test("a failed request cancels the others and fails the Generation", async () => {
		const { id } = chatOf(Array.from({ length: 230 }, (_, index) => `Clue ${index}.`));
		let sent = 0;
		let cancelled = 0;
		const app = createConversationRoutes(database, {
			masterKey: key,
			fetch: async (_input, init) => {
				sent += 1;
				if (sent === 3) return new Response("unavailable", { status: 503 });
				return new Promise<Response>((_resolve, reject) =>
					init?.signal?.addEventListener(
						"abort",
						() => {
							cancelled += 1;
							reject(new Error("Cancelled."));
						},
						{ once: true },
					),
				);
			},
		});
		const response = await postGeneration(app, id, "/preview", { target: { kind: "send", content: nextScene } });
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({ reason: expect.stringContaining("Memory recall failed") });
		expect(cancelled).toBe(2);
	});

	test.each(["settings", "decision-model", "decision-limit", "allowance", "labels", "correction", "reset"] as const)(
		"requires a new preview after an explicit Memory %s change",
		async (change) => {
			const conversation = createChat(database);
			const source = insertSelectedSource(database, conversation.id);
			const claims = [memoryClaim(source.messageId, "Maren returned Writer's key.", "Maren returned Writer's key.")];
			withProfile(database);
			// Only the reset starts from a correction, which recall judges for the first preview.
			if (change === "decision-model" || change === "decision-limit" || change === "reset") configureDecisionModels(database, key);
			if (change === "reset") correct(database, conversation.id, source.variantId, claims);
			let writingCalls = 0;
			const app = createConversationRoutes(database, {
				masterKey: key,
				fetch: recallFetch(
					recallCounts(),
					captureModelFetch({
						onCapture: () => {
							writingCalls++;
						},
					}).fetch,
				),
			});
			const preview = await previewSend(app, conversation.id);
			if (change === "settings") {
				const { revision: expectedRevision, ...settings } = readMemorySettings(database);
				applyMemorySettings(database, { ...settings, expectedRevision, recallRelevanceMinimum: 2 });
			} else if (change === "decision-model" || change === "decision-limit") {
				const { revision, ...selection } = readBoxDecisionSettings(database, "memory");
				applyBoxDecisionSettings(database, "memory", {
					type: "apply",
					expectedRevision: revision,
					...selection,
					...(change === "decision-limit" ? { decisionStateTokenLimit: 2000 } : { decisionModel: "cloudflare/clef-flash" }),
				});
			} else if (change === "allowance") {
				setMemoryAllowance(database, conversation.id, {
					expectedRevision: readMemoryChatSettings(database, conversation.id).revision,
					allowance: 1024,
				});
			} else if (change === "labels")
				mergeMemoryLabels(database, conversation.id, {
					expectedRevision: readConversationMemories(database, conversation.id).labelRevision,
					labels: ["Maren"],
					destination: "Mary",
				});
			else if (change === "correction") correct(database, conversation.id, source.variantId, claims);
			else resetWriterRecord(drizzle(database), boxDescriptor("memory"), instanceOf(database, conversation.id), source.variantId);
			const accepted = await acceptSend(app, conversation.id, conversation.revision, preview);
			expect(accepted.status).toBe(422);
			expect(await accepted.json()).toMatchObject({ reason: "The Prompt Plan is stale. Refresh it before sending." });
			expect(writingCalls).toBe(0);
		},
	);

	test("changing extraction admission keeps inspected Memory without paying for recall again", async () => {
		const { conversation } = await rememberedChat(database);
		const counts = recallCounts();
		const app = createConversationRoutes(database, { masterKey: key, fetch: recallFetch(counts) });
		const preview = await previewSend(app, conversation.id);
		expect(memoryOf(preview)).toMatchObject({ candidates: [{ relevance: "useful", admission: "admitted" }] });
		const { revision: expectedRevision, ...settings } = readMemorySettings(database);
		applyMemorySettings(database, { ...settings, expectedRevision, retainProbabilityMinimum: 0.95 });
		const accepted = await acceptSend(app, conversation.id, conversation.revision, preview);
		expect(accepted.status).toBe(200);
		const { generationId } = await accepted.json();
		await completeGeneration(app, conversation.id, generationId);
		expect(counts.decisions).toBe(1);
	});

	test("recall asks the Decision Model captured with it, even when the selection changes while it judges", async () => {
		const { id } = chatOf(["Maren returned Writer's key.", "Writer kept the key."]);
		const models: string[] = [];
		const counts = recallCounts();
		const answer = recallFetch(counts);
		const app = createConversationRoutes(database, {
			masterKey: key,
			fetch: async (input, init) => {
				if (String(input).endsWith("/systemone") && models.length === 0) {
					const { revision, ...selection } = readBoxDecisionSettings(database, "memory");
					applyBoxDecisionSettings(database, "memory", {
						type: "apply",
						expectedRevision: revision,
						...selection,
						decisionModel: "cloudflare/clef-flash",
					});
				}
				if (String(input).endsWith("/systemone")) models.push(JSON.parse(String(init?.body)).model);
				return answer(input, init);
			},
		});
		const preview = await previewSend(app, id);
		expect(models).toEqual(["jev-1.13.0", "jev-1.13.0"]);
		expect(memoryOf(preview)).toMatchObject({
			decisionModel: "jev-1.13.0",
			candidates: [{ admission: "admitted" }, { admission: "admitted" }],
		});
	});

	test("recalls the selected path's effective records into the inspected plan and accepts its edited block without recalling again", async () => {
		const conversation = createChat(database);
		const source = insertSelectedSource(database, conversation.id);
		const alternativeVariantId = database
			.query<{ id: number }, [number]>(
				"INSERT INTO message_variant (message_id, position, content, timestamp, selected) VALUES (?, 1, 'The alternate telling says Maren kept a brass key.', '2026-09-23T00:01:00.000Z', 0) RETURNING id",
			)
			.get(source.messageId)!.id;
		configureDecisionModels(database, key);
		shrinkContext(database, conversation.id);
		remember(database, conversation.id, alternativeVariantId, [
			memoryClaim(source.messageId, "Maren kept a brass key.", "Maren kept a brass key.", "Alternate telling"),
		]);
		const extraction = memoryClaim(source.messageId, "Maren now holds Writer's key.", "Maren returned Writer's key.");
		remember(database, conversation.id, source.variantId, [extraction]);
		correct(database, conversation.id, source.variantId, [extraction]);
		const edit = await createConversationRoutes(database).handle(
			post(`/api/conversations/${conversation.id}/commands`, {
				expectedRevision: readTestConversationSnapshot(database, conversation.id)!.revision,
				action: { type: "edit-variant", messageId: source.messageId, variantId: source.variantId, content: "Maren hid Writer's key." },
			}),
		);
		expect(edit.status).toBe(200);
		const currentRevision = readTestConversationSnapshot(database, conversation.id)!.revision;

		const counts = recallCounts();
		const writingRequests: { role: string; content: string }[][] = [];
		const firstGeneration = Promise.withResolvers<void>();
		const firstGenerationStarted = Promise.withResolvers<void>();
		let blockFirstGeneration = true;
		const encoder = new TextEncoder();
		const writing: ModelFetch = async (_input, init) => {
			// SAFETY: the generation adapter sends the Messages consumed by the actual writing request.
			writingRequests.push((JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }).messages);
			const hold = blockFirstGeneration;
			blockFirstGeneration = false;
			return new Response(
				new ReadableStream({
					async start(controller) {
						controller.enqueue(
							encoder.encode(
								`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "The key stays between them." }, finish_reason: null }] })}\n\n`,
							),
						);
						if (hold) {
							firstGenerationStarted.resolve();
							await firstGeneration.promise;
						}
						controller.enqueue(
							encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`),
						);
						controller.close();
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		};
		withProfile(database);
		const app = createConversationRoutes(database, { masterKey: key, fetch: recallFetch(counts, writing) });
		const preview = await previewSend(app, conversation.id);
		const memoryText = `[Message 1] ${renderMemoryClaim(extraction)}`;
		expect(preview.promptPlan.blocks).toContainEqual({ kind: "box:memory", role: "system", content: memoryText });
		expect(memoryTrace(preview)).toMatchObject({
			automaticText: memoryText,
			finalText: memoryText,
			items: [{ text: memoryText, admission: "admitted" }],
		});
		expect(memoryOf(preview)).toMatchObject({
			state: "ready",
			judgedCount: 1,
			candidates: [
				{
					messageId: source.messageId,
					variantId: source.variantId,
					writer: true,
					sourceChanged: true,
					relevance: "useful",
					admission: "admitted",
				},
			],
		});
		expect(counts.decisions).toBe(1);

		const editedMemoryText = "Maren still has the key. The writer corrected this one attempt.";
		const editedPlan: PromptPlan = {
			...preview.promptPlan,
			blocks: preview.promptPlan.blocks.map((block) => (block.kind === "box:memory" ? { ...block, content: editedMemoryText } : block)),
		};
		const accepted = await acceptSend(app, conversation.id, currentRevision, preview, editedPlan);
		expect(accepted.status).toBe(200);
		// SAFETY: the accepted-generation route returns a validated generation ID on success.
		const { generationId } = (await accepted.json()) as { generationId: number };
		const generationEvents = completeGeneration(app, conversation.id, generationId);
		await firstGenerationStarted.promise;
		correct(database, conversation.id, source.variantId, [{ ...extraction, claim: "Maren hid Writer's spare key." }]);
		const activeInspection = await app.handle(
			new Request(`http://localhost/api/conversations/${conversation.id}/generations/${generationId}/inspection`),
		);
		expect(await activeInspection.json()).toMatchObject({
			boxTraces: { "box:memory": { automaticText: memoryText, finalText: editedMemoryText } },
		});
		firstGeneration.resolve();
		await generationEvents;
		expect(counts.decisions).toBe(1);
		expect(writingRequests.at(-1)).toContainEqual({ role: "system", content: editedMemoryText });
		const latest = readTestConversationSnapshot(database, conversation.id)!.messages.at(-1)!;
		const variant = latest.variants.at(-1)!;
		const details = async () =>
			(
				await app.handle(
					new Request(`http://localhost/api/conversations/${conversation.id}/messages/${latest.id}/variants/${variant.id}/details`),
				)
			).json();
		const saved = await details();
		expect(saved).toMatchObject({ boxTraces: { "box:memory": { automaticText: memoryText, finalText: editedMemoryText } } });
		const stored = database
			.query<{ value: string }, [number]>(
				"SELECT value FROM message_variant_data WHERE message_variant_id = ? AND namespace = 'generation-box' AND key = 'traces'",
			)
			.get(variant.id)!;
		const persisted = JSON.parse(stored.value)["box:memory"].trace;
		expect(persisted.candidates).toHaveLength(1);
		for (const field of ["claim", "attribution", "people", "evidence"]) expect(persisted.candidates[0]).not.toHaveProperty(field);
		correct(database, conversation.id, source.variantId, [extraction]);

		remember(database, conversation.id, variant.id, [
			memoryClaim(latest.id, "Maren and Writer kept their promise.", "The key stays between them."),
		]);
		const previewOperation = async (body: { kind: "continuation" } | { kind: "sibling"; messageId: number }) => {
			const response = await postGeneration(app, conversation.id, "/preview", { target: body });
			expect(response.status).toBe(200);
			const preview = Value.Parse(generationPreview, await response.json());
			// SAFETY: Memory's advance checked its trace against the activation record schema.
			return { previewId: preview.previewId, memoryActivation: memoryOf(preview) as MemoryActivationRecord };
		};
		const continuation = await previewOperation({ kind: "continuation" });
		expect(continuation.memoryActivation.candidates.map((candidate) => candidate.messageId)).toEqual(
			expect.arrayContaining([source.messageId, latest.id]),
		);
		expect(continuation.memoryActivation.candidates.map((candidate) => candidate.variantId)).not.toContain(alternativeVariantId);
		const acceptedContinuation = await postGeneration(app, conversation.id, "", {
			kind: "continuation",
			expectedRevision: readTestConversationSnapshot(database, conversation.id)!.revision,
			previewId: continuation.previewId,
		});
		expect(acceptedContinuation.status).toBe(200);
		// SAFETY: the successful acceptance route response schema guarantees a generation ID.
		const continuationGeneration = (await acceptedContinuation.json()) as { generationId: number };
		await completeGeneration(app, conversation.id, continuationGeneration.generationId);
		const continued = readTestConversationSnapshot(database, conversation.id)!.messages.at(-1)!;
		remember(database, conversation.id, continued.variants.at(-1)!.id, [
			memoryClaim(continued.id, "Maren told Ilya the key was safe.", continued.variants.at(-1)!.content),
		]);
		const sibling = await previewOperation({ kind: "sibling", messageId: latest.id });
		expect(sibling.memoryActivation.candidates.map((candidate) => [candidate.messageId, candidate.variantId])).toEqual([
			[source.messageId, source.variantId],
		]);
		expect(sibling.memoryActivation.scanMessageIds).not.toContain(latest.id);
		// The continuation recalled two claims, so it also compared them.
		expect(counts.decisions).toBe(4);

		const failedApp = createConversationRoutes(database, {
			masterKey: key,
			fetch: async () => new Response("provider unavailable", { status: 503 }),
		});
		const failedRecall = await postGeneration(failedApp, conversation.id, "/preview", { target: { kind: "continuation" } });
		expect(failedRecall.status).toBe(422);
		expect(await failedRecall.json()).toMatchObject({ reason: expect.stringContaining("Memory recall failed") });

		const stalePreview = await previewOperation({ kind: "continuation" });
		correct(database, conversation.id, source.variantId, [{ ...extraction, claim: "Maren kept the key." }]);
		const staleAcceptance = await postGeneration(app, conversation.id, "", {
			kind: "continuation",
			expectedRevision: readTestConversationSnapshot(database, conversation.id)!.revision,
			previewId: stalePreview.previewId,
		});
		expect(staleAcceptance.status).toBe(422);
		expect(await staleAcceptance.json()).toMatchObject({ outcome: "invalid" });
	});

	test("empty, pending and failed recall skip Decision Model calls, and a disabled block captures no Memory", async () => {
		const conversation = createChat(database);
		configureDecisionModels(database, key);
		shrinkContext(database, conversation.id);
		withProfile(database);
		let providerCalls = 0;
		const app = createConversationRoutes(database, {
			masterKey: key,
			fetch: async () => {
				providerCalls += 1;
				throw new Error("Unexpected Memory provider call.");
			},
		});
		const preview = async () => memoryOf(await previewSend(app, conversation.id, "A new scene."));
		expect(await preview()).toMatchObject({ state: "empty", candidates: [] });
		const source = insertSelectedSource(database, conversation.id);
		expect(await preview()).toMatchObject({ state: "rebuilding", readyRecordCount: 0, pendingSourceCount: 1, candidates: [] });
		writeDigestError(
			drizzle(database),
			boxDescriptor("memory"),
			instanceOf(database, conversation.id),
			source.variantId,
			sha256(contentOf(database, source.variantId)),
			"Memory extraction unavailable.",
		);
		expect(await preview()).toMatchObject({
			state: "source-failed",
			readyRecordCount: 0,
			pendingSourceCount: 0,
			failedSourceCount: 1,
			candidates: [],
		});
		correct(database, conversation.id, source.variantId, []);
		expect(await preview()).toMatchObject({ state: "empty", pendingSourceCount: 0, failedSourceCount: 0, candidates: [] });
		const preset = await readPreset(createConversationRoutes(database), conversation.id);
		const memoryBlock = preset.slots.find((slot) => slot.reference === "box:memory");
		if (!memoryBlock) throw new Error("The Default recipe has no Memory block.");
		await readOperation(toggleBlock(database, preset.id, memoryBlock.id, false));
		expect(await preview()).toBeUndefined();
		expect(providerCalls).toBe(0);
	});

	test("a Chat with the Memory Box off recalls nothing", async () => {
		const conversation = createChat(database);
		const source = insertSelectedSource(database, conversation.id);
		remember(database, conversation.id, source.variantId, [
			memoryClaim(source.messageId, "Maren returned Writer's key.", "Maren returned Writer's key."),
		]);
		withProfile(database);
		setBoxState(database, conversation.id, "memory", "disabled");
		const app = createConversationRoutes(database, { masterKey: key });
		expect(memoryTrace(await previewSend(app, conversation.id, "A new scene."))).toBeUndefined();
	});

	test("recall reads Images only as Image Anchors, never their hash", () => {
		const conversation = createChat(database);
		const token = formatImageReference("the map", "d".repeat(64));
		const snapshot = captureMemoryRecallSnapshot({
			database,
			conversationId: conversation.id,
			seed: "seed",
			intent: "respond",
			human: { id: 0, name: "Writer" },
			cast: [],
			pending: `Next ${token}`,
			messages: [
				{
					messageId: 1,
					variantId: 1,
					position: 1,
					authorId: null,
					speaker: "Writer",
					role: "human",
					content: `Writer unrolled ${token}.`,
					prose: `Writer unrolled ${token}.`,
					inHistory: false,
					slot: undefined,
				},
				{
					messageId: 2,
					variantId: 2,
					position: 2,
					authorId: null,
					speaker: "Maren",
					role: "model",
					content: `Maren studied ${token} closely.`,
					prose: `Maren studied ${token} closely.`,
					inHistory: false,
					slot: undefined,
				},
			],
		});
		expect(snapshot.activation.scene).toBe(
			"Writer: Writer unrolled [Image: the map].\n\nMaren: Maren studied [Image: the map] closely.\n\nWriter: Next [Image: the map]",
		);
	});
});
