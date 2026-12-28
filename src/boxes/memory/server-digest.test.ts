import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { insertPassage, openObservedDatabase } from "../../server/test-fixtures/conversation";
import { initializeConnectionSecretKey } from "../../server/connection-secrets";
import { createConnectionSettingsModule } from "../../server/connection-settings";
import { configureDecisionModels } from "../../server/contract/decision-model-test-fixtures";
import { configureEmbeddings, createChat, key, profile } from "../../server/contract/prompt-preset-test-fixtures";
import { digestNow } from "../../server/test-fixtures/digest";
import { applyBoxDecisionSettings, readBoxDecisionSettings } from "../../server/box/decision-settings";
import { readCachedVectors } from "../../server/box/embedding";
import type { ModelFetch } from "../../server/model-client";
import { formatImageReference } from "../../shared/image-reference";
import { memoryRecord } from "./contract";
import { readConversationMemories, setMemoryIdentity, setMemoryNote } from "./server-memories";
import { readMemoryChatSettings } from "./server-chat";
import { applyMemorySettings, readMemoryEmbedding, readMemorySettings } from "./server-settings";

type Calls = {
	extraction: string[];
	decisions: string[];
	embeddings: { url: string; model: string; input: string[]; authorization: string | null }[];
};

// SAFETY: the extraction fake receives the model client's Chat Completions request body.
const promptOf = (body: string) =>
	(JSON.parse(body) as { messages: { content: string }[] }).messages.map(({ content }) => content).join("");
const capturedOf = (body: string) => {
	const prompt = promptOf(body);
	// SAFETY: the extraction prompt ends with the captured messages as one JSON object.
	return JSON.parse(prompt.slice(prompt.indexOf("{", prompt.indexOf("Captured source and reference context:")))) as {
		source: { messageId: number; content: string };
		precedingSelectedMessages: { messageId: number; content: string }[];
	};
};

const completion = (content: string, finish = "stop") =>
	new Response(
		[{ choices: [{ index: 0, delta: { content }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: finish }] }]
			.map((event) => `data: ${JSON.stringify(event)}\n\n`)
			.join("") + "data: [DONE]\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	);

// @approved
//  One fake provider: extraction proposes one claim citing the whole source,
//  the Decision Model supports and keeps every candidate with `retain`
//  probability, and embeddings answer one vector per text.
const provider =
	(calls: Calls, { retain = 1, finish = "stop", claim = "Maren promised a key." } = {}): ModelFetch =>
	async (input, init) => {
		const url = String(input);
		const body = String(init?.body);
		if (url.endsWith("/systemone")) {
			calls.decisions.push(body);
			// SAFETY: the Decision Model request carries its questions by id.
			const { questions } = JSON.parse(body) as { questions: object };
			const answer = (id: string) =>
				id.endsWith("_support")
					? { type: "choice", choice: "supported", probabilities: { supported: 1, contradicted: 0, not_established: 0 } }
					: id.endsWith("_attribution")
						? { type: "choice", choice: "correct", probabilities: { correct: 1, misattributed: 0, unclear: 0 } }
						: { type: "choice", choice: "retain", probabilities: { retain, omit: 1 - retain } };
			return Response.json({ answers: Object.fromEntries(Object.keys(questions).map((id) => [id, answer(id)])) });
		}
		if (url.endsWith("/embeddings")) {
			// SAFETY: the embedding request carries the model and its text batch.
			const request = JSON.parse(body) as { model: string; input: string[] };
			calls.embeddings.push({
				url,
				model: request.model,
				input: request.input,
				authorization: new Headers(init?.headers).get("authorization"),
			});
			return Response.json({ data: request.input.map(() => ({ embedding: [1, 0] })) });
		}
		calls.extraction.push(body);
		const { source } = capturedOf(body);
		return completion(
			JSON.stringify({
				candidates: [
					{ claim, attribution: "Narrated event", people: ["Maren"], evidence: [{ messageId: source.messageId, excerpt: source.content }] },
				],
			}),
			finish,
		);
	};

describe("Memory's digest", () => {
	let database: Database;
	let chat: ReturnType<typeof createChat>;
	let calls: Calls;
	beforeEach(() => {
		database = openObservedDatabase();
		initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.from(key).toString("base64") } });
		chat = createChat(database);
		const profileId = createConnectionSettingsModule(database, { masterKey: key }).createProfile({
			expectedRevision: 0,
			profile,
			credential: "fake-secret",
		}).profiles[0]!.id;
		const { revision: expectedRevision, ...settings } = readMemorySettings(database);
		applyMemorySettings(database, {
			...settings,
			expectedRevision,
			extractionProfileId: profileId,
			extractionModel: "fake-extraction",
		});
		configureDecisionModels(database, key);
		calls = { extraction: [], decisions: [], embeddings: [] };
	});
	afterEach(() => database.close());

	const passage = (position: number, content: string, author: { id: number; name: string } = chat.cast[1]!) =>
		insertPassage(database, chat.id, { position, content, author, timestamp: "2026-10-07T00:00:00Z" });
	const digest = (variantId: number, fetch: ModelFetch) => digestNow(database, chat.id, "memory", memoryRecord, variantId, fetch);

	test.each([
		{ minimum: 0.3, kept: 1 },
		{ minimum: 0.9, kept: 0 },
	])("keeps claims whose retain probability meets the $minimum minimum", async ({ minimum, kept }) => {
		const { revision: expectedRevision, ...settings } = readMemorySettings(database);
		applyMemorySettings(database, { ...settings, expectedRevision, retainProbabilityMinimum: minimum });
		const story = passage(1, "Maren promised Writer the brass key.");
		const record = await digest(story.variantId, provider(calls, { retain: 0.8 }));
		expect(record?.automatic?.claims).toMatchObject(
			[
				{
					claim: "Maren promised a key.",
					evidence: [{ messageId: story.messageId, excerpt: "Maren promised Writer the brass key." }],
					judgment: { usefulness: "retain", probabilities: { "usefulness:retain": 0.8 } },
				},
			].slice(0, kept),
		);
		expect(JSON.parse(calls.decisions[0]!).questions).toHaveProperty("candidate_0_usefulness");
	});

	test("an extraction that does not finish fails the digest without claims", async () => {
		const story = passage(1, "A valid but incomplete response.");
		const record = await digest(story.variantId, provider(calls, { finish: "other" }));
		expect(record?.automatic).toBeUndefined();
		expect(record?.error?.message).toContain("did not finish successfully");
		expect(calls.decisions).toEqual([]);
	});

	test("a rejected extraction stores and logs the provider's reason, bounded and without the connection's secrets", async () => {
		const logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			const story = passage(1, "Maren promised a key.");
			const reason = { error: { message: "reasoning_effort is not supported", key: "fake-secret", pad: "x".repeat(8_000) } };
			const slot = await digest(story.variantId, async () => Response.json(reason, { status: 400 }));
			const message = slot?.error?.message ?? "";
			expect(message).toContain("The provider request failed with HTTP 400");
			expect(message).toContain("reasoning_effort is not supported");
			expect(message).toContain("[REDACTED]");
			expect(message).not.toContain("fake-secret");
			expect(message).toHaveLength(4_096);
			expect(logged.mock.calls.flat().join(" ")).toContain("reasoning_effort is not supported");
			expect(logged.mock.calls.flat().join(" ")).not.toContain("fake-secret");
		} finally {
			logged.mockRestore();
		}
	});

	test("drops the oldest preceding Messages until the source fits the extraction context", async () => {
		const { revision: expectedRevision, ...settings } = readMemorySettings(database);
		applyMemorySettings(database, {
			...settings,
			expectedRevision,
			contextLimit: 1000,
			outputReserve: 100,
			safetyAllowance: 0,
		});
		passage(1, "Oldest context. ".repeat(250));
		passage(2, "Recent context.");
		const story = passage(3, "Owning source.");
		expect((await digest(story.variantId, provider(calls)))?.error).toBeUndefined();
		expect(capturedOf(calls.extraction[0]!).precedingSelectedMessages.map(({ content }) => content)).toEqual(["Recent context."]);
	});

	test("drops the oldest preceding Messages until the passage fits the Decision Model's state limit", async () => {
		const { revision, ...selection } = readBoxDecisionSettings(database, "memory");
		applyBoxDecisionSettings(database, "memory", { type: "apply", expectedRevision: revision, ...selection, decisionStateTokenLimit: 256 });
		passage(1, "Older context. ".repeat(150));
		passage(2, "Recent context.");
		const story = passage(3, "Owning source.");
		expect((await digest(story.variantId, provider(calls)))?.error).toBeUndefined();
		expect(capturedOf(calls.extraction[0]!).precedingSelectedMessages.map(({ content }) => content)).toEqual(["Recent context."]);
		expect(JSON.parse(calls.decisions[0]!).state.context.map(({ content }: { content: string }) => content)).toEqual(["Recent context."]);
	});

	test("a passage by an author who is not in the story holds no Memories and costs no request, yet stays context", async () => {
		const writer = chat.cast[0]!;
		const guidance = passage(1, "Make Maren promise the key.", writer);
		setMemoryIdentity(database, chat.id, {
			expectedRevision: readConversationMemories(database, chat.id).labelRevision,
			participantId: writer.id,
			identity: { kind: "excluded" },
		});
		expect((await digest(guidance.variantId, provider(calls)))?.automatic).toEqual({ claims: [] });
		expect(calls).toEqual({ extraction: [], decisions: [], embeddings: [] });
		const story = passage(2, "Maren promised a key.");
		await digest(story.variantId, provider(calls));
		expect(capturedOf(calls.extraction[0]!).precedingSelectedMessages).toMatchObject([
			{ messageId: guidance.messageId, content: "Make Maren promise the key." },
		]);
	});

	test.each([
		["excluded", false],
		["plays", false],
		["excluded", true],
		["plays", true],
	] as const)("sends identity sentences only to extraction: %p, renamed %p", async (kind, renamed) => {
		const writer = chat.cast[0]!;
		passage(1, "Writer's first word.", writer);
		if (renamed) database.run("UPDATE participant SET name = 'Director' WHERE id = ?", [writer.id]);
		passage(2, "Writer's second word.", { ...writer, name: renamed ? "Director" : "Writer" });
		const story = passage(3, "Maren promised a key.");
		setMemoryIdentity(database, chat.id, {
			expectedRevision: readConversationMemories(database, chat.id).labelRevision,
			participantId: writer.id,
			identity: kind === "plays" ? { kind, person: "Tanjs" } : { kind },
		});
		await digest(story.variantId, provider(calls));
		const sentence = renamed
			? kind === "excluded"
				? "Director (also Writer) directs the story and is not a character in it. Never use Director or Writer as a person."
				: "First person in Director's (also Writer's) Messages refers to Tanjs."
			: kind === "excluded"
				? "Writer directs the story and is not a character in it. Never use Writer as a person."
				: "First person in Writer's Messages refers to Tanjs.";
		expect(promptOf(calls.extraction[0]!)).toContain(sentence);
		expect(calls.decisions[0]).not.toContain(sentence);
		expect(JSON.parse(calls.decisions[0]!).state.context.map(({ speaker }: { speaker: string }) => speaker)).toEqual([
			"Writer",
			renamed ? "Director" : "Writer",
		]);
	});

	test("the Chat note follows the identity sentences in extraction only", async () => {
		const guidance = '"Trainer" in narration means Tanjs. Track injuries and promises closely.';
		const first = passage(1, "Maren promised a key.");
		await digest(first.variantId, provider(calls));
		setMemoryIdentity(database, chat.id, {
			expectedRevision: readConversationMemories(database, chat.id).labelRevision,
			participantId: chat.cast[1]!.id,
			identity: { kind: "plays", person: "Tanjs" },
		});
		setMemoryNote(database, chat.id, readMemoryChatSettings(database, chat.id).revision, guidance);
		const second = passage(2, "Maren kept the key.");
		await digest(second.variantId, provider(calls));
		expect(promptOf(calls.extraction[0]!)).not.toContain("Chat note (guidance only");
		expect(promptOf(calls.extraction[1]!)).toContain(
			`First person in Maren's Messages refers to Tanjs.\n\nChat note (guidance only, never a source of facts):\n${guidance}\n\nCaptured source and reference context:`,
		);
		for (const body of calls.decisions) expect(body).not.toContain(guidance);
	});

	test("embeds the claims it keeps once, at the chosen embedding connection", async () => {
		const { revision: expectedRevision, ...settings } = readMemorySettings(database);
		applyMemorySettings(database, {
			...settings,
			expectedRevision,
			embeddingProfileId: configureEmbeddings(database, "http://embedding.test/v1/embeddings"),
			embeddingModel: "memory-v1",
		});
		const first = passage(1, "Maren returned Writer's key.");
		const second = passage(2, "Writer kept the key safe.");
		await digest(first.variantId, provider(calls, { claim: "Maren carries Writer's key." }));
		await digest(second.variantId, provider(calls, { claim: "Maren carries Writer's key." }));
		const text = "Maren carries Writer's key. (attribution: Narrated event)";
		expect(calls.embeddings).toEqual([
			{ url: "http://embedding.test/v1/embeddings", model: "memory-v1", input: [text], authorization: "Bearer embedding-secret" },
		]);
		expect(readCachedVectors(database, readMemoryEmbedding(database)!.spaceKey, [text]).get(text)).toEqual(Float32Array.from([1, 0]));
	});

	test("extraction reads Images only as Image Anchors, never their hash", async () => {
		const token = formatImageReference("the map", "d".repeat(64));
		passage(1, `Writer unrolled ${token}.`, chat.cast[0]!);
		const story = passage(2, `Maren studied ${token} closely.`);
		await digest(story.variantId, async (input, init) => {
			if (String(input).endsWith("/systemone")) return provider(calls)(input, init);
			calls.extraction.push(String(init?.body));
			return completion(JSON.stringify({ candidates: [] }));
		});
		const captured = capturedOf(calls.extraction[0]!);
		expect([captured.source.content, ...captured.precedingSelectedMessages.map(({ content }) => content)]).toEqual([
			"Maren studied [Image: the map] closely.",
			"Writer unrolled [Image: the map].",
		]);
		expect(calls.extraction[0]).not.toContain("d".repeat(64));
	});

	describe("recovering an unusable reply", () => {
		const text = "Maren promised Writer the brass key.";
		type Sent = {
			messages: { role: string; content: string }[];
			max_tokens: number;
			reasoning_effort?: string;
		};
		// The adapter adds the response schema as a system message of its own.
		const systemOf = ({ messages }: Sent) => messages.filter(({ role }) => role === "system");
		const turnsOf = ({ messages }: Sent) => messages.filter(({ role }) => role !== "system");
		const claiming = (claim: string, excerpt: string, messageId = 1) => ({
			claim,
			attribution: "Narrated event",
			people: ["Maren"],
			evidence: [{ messageId, excerpt }],
		});
		const good = claiming("Maren promised Writer a key.", text);
		const misquoted = claiming("The key is brass.", "Maren promised Writer a brass key.");
		const reply = (...candidates: object[]) => completion(JSON.stringify({ candidates }));
		const recover = async (...replies: (() => Response)[]) => {
			const sent: Sent[] = [];
			const story = passage(1, text);
			expect(story.messageId).toBe(1);
			const slot = await digest(story.variantId, async (input, init) => {
				if (String(input).endsWith("/systemone")) return provider(calls)(input, init);
				sent.push(JSON.parse(String(init?.body)));
				const next = replies.shift();
				if (next === undefined) throw new Error("Unexpected extraction request.");
				return next();
			});
			expect(replies).toHaveLength(0);
			return { sent, claims: slot?.automatic?.claims.map(({ claim }) => claim), error: slot?.error?.message };
		};
		const configure = (changes: Partial<Omit<ReturnType<typeof readMemorySettings>, "revision">>) => {
			const { revision: expectedRevision, ...settings } = readMemorySettings(database);
			applyMemorySettings(database, { ...settings, expectedRevision, ...changes });
		};

		test("one correction turn carries the instructions, the model's reply and what was wrong with which candidate", async () => {
			const { sent, claims } = await recover(
				() => reply(good, misquoted),
				() => reply(claiming("The key is brass.", "the brass key")),
			);
			expect(claims).toEqual([good.claim, "The key is brass."]);
			const [first, second] = sent;
			expect(systemOf(second!)).toEqual(first!.messages);
			const turns = turnsOf(second!);
			expect(turns.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
			expect(turns[1]!.content).toBe(JSON.stringify({ candidates: [good, misquoted] }));
			const correction = turns[2]!.content;
			expect(correction).toContain("Memory candidate 2 cites an excerpt that is not exact captured source text");
			expect(correction).toContain(JSON.stringify("Maren promised Writer a brass key."));
			expect(correction).not.toContain("Memory candidate 1 ");
		});

		test("a correction is held to the exact-quote rule, is asked for once and leaves the valid candidates", async () => {
			const { claims, error } = await recover(
				() => reply(good, misquoted),
				() => reply({ ...misquoted, evidence: [{ messageId: 1, excerpt: "maren promised writer the brass key." }] }),
			);
			expect(claims).toEqual([good.claim]);
			expect(error).toBeUndefined();
		});

		test.each([
			["is rejected", () => new Response("no", { status: 400 })],
			["meets an outage", () => new Response("", { status: 503 })],
			["is malformed", () => completion("Sorry, here it is:")],
			["is truncated", () => completion('{"candidates":[', "length")],
		])("the valid candidates stay when the correction %s", async (_, failed) => {
			const { claims, error } = await recover(() => reply(good, misquoted), failed);
			expect(claims).toEqual([good.claim]);
			expect(error).toBeUndefined();
		});

		test("one candidate in the wrong format costs only itself, even when its correction fails too", async () => {
			const numberless = { ...misquoted, evidence: [{ messageId: "the last one", excerpt: "Maren" }] };
			const { sent, claims, error } = await recover(
				() => completion(JSON.stringify({ candidates: [good, numberless] })),
				() => completion("Sorry, here it is:"),
			);
			expect({ claims, error }).toEqual({ claims: [good.claim], error: undefined });
			const correction = sent[1]!.messages.at(-1)!.content;
			expect(correction).toContain("Memory candidate 2 is not in the format asked for at /evidence/0/messageId");
			expect(correction).toContain("already kept");
		});

		test("malformed JSON is corrected whole, and a passage with no usable reply at all fails with the reason", async () => {
			const recovered = await recover(
				() => completion(`Here:\n${JSON.stringify({ candidates: [good] })}`),
				() => reply(good),
			);
			expect(recovered.claims).toEqual([good.claim]);
			const correction = recovered.sent[1]!.messages.at(-1)!.content;
			expect(correction).toContain("malformed or invalid JSON");
			expect(correction).toContain("the whole JSON object");
			expect(correction).not.toContain("already kept");
		});

		test.each([
			["malformed", () => completion("{"), "malformed or invalid JSON"],
			["misquoted", () => reply(misquoted), "not exact captured source text"],
		])("a passage whose every reply is %s fails after one correction", async (_, unusable, reason) => {
			const { claims, error } = await recover(unusable, unusable);
			expect(claims).toBeUndefined();
			expect(error).toContain("nothing usable, even after one correction");
			expect(error).toContain(reason);
		});

		test("a correction that meets an outage with nothing kept is tried again from the start", async () => {
			const { sent, claims } = await recover(
				() => completion("{"),
				() => new Response("", { status: 503 }),
				() => reply(good),
			);
			expect(claims).toEqual([good.claim]);
			expect(sent.map((body) => turnsOf(body).length)).toEqual([0, 3, 0]);
		});

		test("candidates that cite only an earlier Message settle the passage empty in one request", async () => {
			const earlier = passage(1, "Writer asked about the key.");
			const story = passage(2, text);
			let requests = 0;
			const slot = await digest(story.variantId, async () => {
				requests += 1;
				return reply(claiming("Writer asked.", "Writer asked about the key.", earlier.messageId));
			});
			expect(slot?.automatic).toEqual({ claims: [] });
			expect(slot?.error).toBeUndefined();
			expect(requests).toBe(1);
		});

		test("truncated output is asked for again from scratch with twice the room and low effort", async () => {
			configure({ contextLimit: 60_000, outputReserve: 8_000, thinkingEffort: "high" });
			const { sent, claims } = await recover(
				() => completion('{"candidates":[', "length"),
				() => reply(good),
			);
			expect(claims).toEqual([good.claim]);
			expect(sent[1]!.messages).toEqual(sent[0]!.messages);
			expect(sent.map((body) => [body.max_tokens, body.reasoning_effort])).toEqual([
				[8_000, "high"],
				[16_000, "low"],
			]);
		});

		test("the retry of truncated output stays inside the context limit, sends no effort the setting withholds and happens once", async () => {
			configure({ contextLimit: 12_000, outputReserve: 8_000, thinkingEffort: null });
			const truncated = () => completion('{"candidates":[', "length");
			const { sent, error } = await recover(truncated, truncated);
			expect(error).toContain("output was truncated");
			expect(sent[1]!.max_tokens).toBeGreaterThan(8_000);
			expect(sent[1]!.max_tokens).toBeLessThan(12_000 - 500);
			expect(sent[1]!.reasoning_effort).toBeUndefined();
		});
	});
});
