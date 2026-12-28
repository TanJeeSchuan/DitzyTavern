import { expect, test } from "bun:test";
import type { GenerationJsonValue } from "../../shared/contract/json-value";
import { decisionRequest, requestDecisions, type DecisionQuestions } from "./index";

const selection = {
	profileName: "Gateway",
	format: "openai-decisions" as const,
	model: "jev",
	stateTokenLimit: 16_000,
	endpoint: "https://gateway.test/v1/decisions",
	credential: "secret",
	headers: {},
	timeoutMs: 1_000,
};
const questions: DecisionQuestions = {
	"candidate_1:2:0_relevance": {
		type: "score",
		instructions: { memory: "The key is brass." },
		criteria: ["Irrelevant", "Useful", "Central"],
	},
	claim_1: { type: "choice", instructions: "Does it stand?", criteria: { stands: "Still true", outdated: { what: "Ended" } } },
	storm: { type: "noul", instructions: "Is there a storm?" },
};
const answers: Record<string, GenerationJsonValue>[] = [
	{ type: "predicate", name: "q2", probability: 0.25 },
	{
		type: "choice",
		name: "q1",
		choice: "outdated",
		confidence: 0.9,
		probabilities: [
			{ value: "stands", probability: 0.2 },
			{ value: "outdated", probability: 0.8 },
		],
	},
	{
		type: "score",
		name: "q0",
		// A gateway may count levels from 1; the score is ours, counted from 0.
		score: 2.6,
		confidence: 0.9,
		probabilities: [
			{ label: "0", value: 1, probability: 0.1 },
			{ label: "1", value: 2, probability: 0.2 },
			{ label: "2", value: 3, probability: 0.7 },
		],
	},
];
const ask = async (reply: Response, state: GenerationJsonValue = { scene: "Rain." }, asked = questions) => {
	let sent: { url: string; body: GenerationJsonValue } | undefined;
	const { request } = decisionRequest(selection, state, asked);
	const result = await requestDecisions({
		request,
		questions: asked,
		selection,
		fetch: async (url, init) => {
			sent = { url: String(url), body: JSON.parse(String(init?.body)) };
			return reply;
		},
	});
	return { sent: sent!, result };
};

test("an OpenAI Decisions connection is asked in that format, and its answers read as System One's", async () => {
	const { sent, result } = await ask(Response.json({ answers, model: "jev", usage: { input_tokens: 9 } }));
	expect(sent).toEqual({
		url: "https://gateway.test/v1/decisions",
		body: {
			model: "jev",
			input: '{"scene":"Rain."}',
			questions: [
				{
					name: "q0",
					type: "score",
					instructions: '{"memory":"The key is brass."}',
					levels: [
						{ label: "0", description: "Irrelevant" },
						{ label: "1", description: "Useful" },
						{ label: "2", description: "Central" },
					],
				},
				{
					name: "q1",
					type: "choice",
					instructions: "Does it stand?",
					choices: [
						{ value: "stands", description: "Still true" },
						{ value: "outdated", description: '{"what":"Ended"}' },
					],
				},
				{ name: "q2", type: "predicate", instructions: "Is there a storm?" },
			],
		},
	});
	expect(result.get("storm")).toEqual({ type: "noul", noul: 0.25 });
	expect(result.get("claim_1")).toEqual({ type: "choice", choice: "outdated", probabilities: { stands: 0.2, outdated: 0.8 } });
	const score = result.get("candidate_1:2:0_relevance");
	expect(score).toMatchObject({ type: "score", probabilities: { 0: 0.1, 1: 0.2, 2: 0.7 } });
	expect(score?.type === "score" && score.score).toBeCloseTo(1.6);
});

test("a text state is sent as it is, and a question without instructions still has the field", async () => {
	const { instructions: _instructions, ...bare } = questions.storm!;
	const { sent } = await ask(Response.json({ answers }), "ping", { ...questions, storm: bare });
	expect(sent.body).toMatchObject({ input: "ping", questions: [{}, {}, { name: "q2", instructions: "" }] });
});

test("a System One connection keeps its format at a URL ending in /decisions, as OpenRouter's does", async () => {
	const { request } = decisionRequest(selection, "ping", { storm: questions.storm! });
	const result = await requestDecisions({
		request,
		questions: { storm: questions.storm! },
		selection: { ...selection, format: "system-one" },
		fetch: async (_url, init) => {
			expect(String(init?.body)).toBe(request);
			return Response.json({ answers: { storm: { type: "noul", noul: 0.5 } } });
		},
	});
	expect(result.get("storm")).toEqual({ type: "noul", noul: 0.5 });
});

test.each([
	["refused", [{ type: "refusal", name: "q0" }, ...answers.slice(0, 2)]],
	["missing", answers.slice(0, 2)],
	["for a question nobody asked", [...answers.slice(0, 2), { ...answers[2]!, name: "q7" }]],
])("an answer that is %s fails the request", async (_, given) => {
	await expect(ask(Response.json({ answers: given }))).rejects.toThrow("Decision Model omitted or added required answers.");
});

test("a refused request keeps the gateway's reason", async () => {
	const reply = Response.json({ error: { message: "decision quota used up" } }, { status: 429 });
	await expect(ask(reply)).rejects.toThrow(/HTTP 429[\s\S]*decision quota used up/);
});
