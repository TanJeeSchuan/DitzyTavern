import { describe, expect, test } from "bun:test";
import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { sseReply } from "../contract/prompt-preset-test-fixtures";
import type { ConnectionProfile } from "../connection-settings/types";
import { collectModelClientGeneration, createModelClient, ModelClientGenerationError, type ModelFetch } from ".";

const profile: ConnectionProfile = {
	...blankConnectionProfileDraft,
	id: 8,
	providerId: 8,
	displayName: "Local",
	requestUrl: "http://127.0.0.1:43127/generate",
	adapter: "openai-compatible",
	outputTokenRepresentation: "max_completion_tokens",
	discoveryCatalog: [],
	textOnlyModels: [],
	credentialState: "none",
	headers: [],
};

const settings = {
	temperature: null,
	topP: null,
	frequencyPenalty: null,
	presencePenalty: null,
	thinkingEffort: null,
	contextLimit: 100,
	responseBudget: 42,
	// The Model Client input receives the Request Overrides already narrowed
	// to the active API Format namespace by the Generation Plan Compiler.
	requestOverrides: {
		messages: [{ role: "system", content: "blocked" }],
		model: "blocked",
		stream: false,
		n: 2,
		max_tokens: 900,
		provider_extension: { enabled: true },
	},
};

interface CapturedBody {
	model?: string;
	stream?: boolean;
	messages?: Array<{ role: string; content: string }>;
	n?: number;
	max_tokens?: number;
	max_completion_tokens?: number;
	provider_extension?: { enabled: boolean };
}

describe("OpenAI Compatible Model Client", () => {
	test("uses an exact endpoint, custom Authorization, custom headers, and safe late overrides", async () => {
		let request: { url: string; headers: Headers; redirect: RequestRedirect | undefined; body: CapturedBody } | undefined;
		const client = createModelClient({
			profile,
			secrets: {
				credential: null,
				headers: {
					Authorization: "Custom secret never returned",
					"X-Route": "route secret never returned",
				},
			},
			fetch: async (input, init) => {
				request = {
					url: String(input),
					headers: new Headers(init?.headers),
					redirect: init?.redirect,
					// SAFETY: the controlled fake receives the adapter's JSON body and
					// this test reads only the declared Chat Completions fields.
					body: JSON.parse(String(init?.body)) as CapturedBody,
				};
				return sseReply([{ content: "OK" }]);
			},
		});

		const result = await collectModelClientGeneration(client, {
			promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Answer." }], warnings: [], images: [] },
			modelId: "local-model",
			generationSettings: settings,
		});

		expect(result.content).toBe("OK");
		expect(request?.url).toBe("http://127.0.0.1:43127/generate");
		expect(request?.redirect).toBe("error");
		expect(request?.headers.get("authorization")).toBe("Custom secret never returned");
		expect(request?.headers.get("x-route")).toBe("route secret never returned");
		expect(request?.body.model).toBe("local-model");
		expect(request?.body.stream).toBe(true);
		expect(request?.body.n).not.toBe(2);
		expect(request?.body.max_tokens).toBeUndefined();
		expect(request?.body.max_completion_tokens).toBe(42);
		expect(request?.body.provider_extension).toEqual({ enabled: true });
	});

	test("appends chat completions only to a conventional base URL", async () => {
		let url = "";
		let body: CapturedBody | undefined;
		const client = createModelClient({
			profile: { ...profile, requestUrl: "http://127.0.0.1:43127/v1/", outputTokenRepresentation: "omit" },
			secrets: null,
			fetch: async (input, init) => {
				url = String(input);
				// SAFETY: the controlled fake receives the adapter's JSON body and
				// this test reads only the declared Chat Completions fields.
				body = JSON.parse(String(init?.body)) as CapturedBody;
				return sseReply([{ content: "OK" }]);
			},
		});
		await collectModelClientGeneration(client, {
			promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Answer." }], warnings: [], images: [] },
			modelId: "local-model",
			generationSettings: settings,
		});
		expect(url).toBe("http://127.0.0.1:43127/v1/chat/completions");
		expect(body?.max_tokens).toBeUndefined();
		expect(body?.max_completion_tokens).toBeUndefined();
	});

	test("returns a provider stream error without replacing it", async () => {
		const client = createModelClient({
			profile,
			secrets: null,
			fetch: async () =>
				new Response(`data: ${JSON.stringify({ error: { message: "raw upstream failure" } })}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				}),
		});

		await expect(
			collectModelClientGeneration(client, {
				promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Answer." }], warnings: [], images: [] },
				modelId: "local-model",
				generationSettings: settings,
			}),
		).rejects.toMatchObject({
			kind: "provider",
			message: "raw upstream failure",
		});
	});

	test("preserves prompt roles and history text without adding speaker labels", async () => {
		let body: CapturedBody | undefined;
		const client = createModelClient({
			profile: { ...profile, outputTokenRepresentation: "omit" },
			secrets: null,
			fetch: async (_input, init) => {
				// SAFETY: this fake receives the adapter's JSON body; the assertion reads
				// only the declared Chat Completions message projection.
				body = JSON.parse(String(init?.body)) as CapturedBody;
				return sseReply([{ content: "OK" }]);
			},
		});

		await collectModelClientGeneration(client, {
			promptPlan: {
				blocks: [
					{ kind: "system-instruction", role: "system", content: "System" },
					{ kind: "identity", role: "human", content: "Identity" },
					{ kind: "identity", role: "model", content: "Model identity" },
					{ kind: "scenario", role: "system", content: "Scenario" },
					{ kind: "example-dialogue", role: "system", content: "Example" },
					{ kind: "history", speakerName: "Human", content: "Hello", role: "human" },
					{ kind: "history", speakerName: "Model", content: "Hi", role: "model" },
					{ kind: "history", speakerName: "Rulership", content: "Rulership: Authored label", role: "model" },
					{ kind: "history", speakerName: null, content: "Unattributed", role: null },
					{ kind: "post-history-instruction", role: "system", content: "Continue" },
				],
				warnings: [],
				images: [],
			},
			modelId: "local-model",
			generationSettings: settings,
		});

		expect(body?.messages).toEqual([
			{ role: "system", content: "System" },
			{ role: "user", content: "Identity" },
			{ role: "assistant", content: "Model identity" },
			{ role: "system", content: "Scenario" },
			{ role: "system", content: "Example" },
			{ role: "user", content: "Hello" },
			{ role: "assistant", content: "Hi" },
			{ role: "assistant", content: "Rulership: Authored label" },
			{ role: "user", content: "Unattributed" },
			{ role: "system", content: "Continue" },
		]);
	});

	test("rejects unsupported request overrides before contacting the provider", async () => {
		let calls = 0;
		const client = createModelClient({
			profile,
			secrets: null,
			fetch: async () => {
				calls += 1;
				return sseReply([{ content: "OK" }]);
			},
		});

		await expect(
			collectModelClientGeneration(client, {
				promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Answer." }], warnings: [], images: [] },
				modelId: "local-model",
				generationSettings: {
					...settings,
					requestOverrides: {
						...settings.requestOverrides,
						tools: [],
					},
				},
			}),
		).rejects.toMatchObject({
			name: "ModelClientGenerationError",
			kind: "protocol",
		});
		expect(calls).toBe(0);
	});

	test("places the preceding model text in the assistant prefill slot", async () => {
		for (const suffix of ["", " ", "\n", "\n\n"] as const) {
			let body: CapturedBody | undefined;
			const client = createModelClient({
				profile: { ...profile, outputTokenRepresentation: "omit" },
				secrets: null,
				fetch: async (_input, init) => {
					// SAFETY: this controlled fake receives the adapter's JSON request body.
					body = JSON.parse(String(init?.body)) as CapturedBody;
					return sseReply([{ content: "OK" }]);
				},
			});
			await collectModelClientGeneration(client, {
				promptPlan: {
					blocks: [
						{ kind: "system-instruction", role: "system", content: "System" },
						{ kind: "history", speakerName: "Maren", content: "Previous model text.", role: "model" },
						{ kind: "post-history-instruction", role: "human", content: "Keep writing." },
					],
					warnings: [],
					images: [],
					intent: { type: "continuation", strategy: "assistant-prefill", suffix },
				},
				modelId: "local-model",
				generationSettings: settings,
			});
			expect(body?.messages).toEqual([
				{ role: "system", content: "System" },
				{ role: "user", content: "Keep writing." },
				{ role: "assistant", content: `Previous model text.${suffix}` },
			]);
		}
	});
});

describe("transient failures", () => {
	const failure = async (fetch: ModelFetch, timeoutMs: number | null = null) => {
		let requests = 0;
		const client = createModelClient({
			profile: { ...profile, timeoutMs },
			secrets: null,
			fetch: (input, init) => {
				requests += 1;
				return fetch(input, init);
			},
		});
		const error = await collectModelClientGeneration(client, {
			promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Answer." }], warnings: [], images: [] },
			modelId: "writer",
			generationSettings: settings,
		}).catch((error: Error) => error);
		if (!(error instanceof ModelClientGenerationError)) throw new Error("The request should have failed.");
		expect(requests).toBe(1);
		return error.transient;
	};
	const answering =
		(status: number, headers: Record<string, string> = {}): ModelFetch =>
		async () =>
			new Response("{}", { status, headers });

	test("a rate limit, a provider fault and a request timeout are transient, and a rejected request is not", async () => {
		expect(await failure(answering(429, { "retry-after": "7" }))).toEqual({ rateLimited: true, retryAfterMs: 7_000 });
		expect(await failure(answering(503))).toEqual({ rateLimited: false });
		expect(await failure(answering(408))).toEqual({ rateLimited: false });
		for (const status of [400, 401, 403, 404, 422]) expect(await failure(answering(status, { "retry-after": "7" }))).toBeUndefined();
	});

	test("Retry-After as a date is the wait until it, and never negative", async () => {
		const at = (ms: number) => ({ "retry-after": new Date(Date.now() + ms).toUTCString() });
		const ahead = (await failure(answering(503, at(60_000))))?.retryAfterMs;
		expect(ahead).toBeGreaterThan(50_000);
		expect(ahead).toBeLessThanOrEqual(60_000);
		expect((await failure(answering(503, at(-60_000))))?.retryAfterMs).toBe(0);
		expect((await failure(answering(503, { "retry-after": "soon" })))?.retryAfterMs).toBeUndefined();
	});

	test("a connection that is refused or lost mid-reply is transient, and a refused redirect is not", async () => {
		const refused =
			(code: string): ModelFetch =>
			() =>
				Promise.reject(Object.assign(new TypeError("Unable to connect."), { code }));
		expect(await failure(refused("ECONNREFUSED"))).toEqual({ rateLimited: false });
		expect(await failure(refused("UnexpectedRedirect"))).toBeUndefined();
		const lost = new ReadableStream({
			pull(controller) {
				controller.error(new Error("socket hang up"));
			},
		});
		expect(await failure(async () => new Response(lost, { headers: { "content-type": "text/event-stream" } }))).toEqual({
			rateLimited: false,
		});
	});

	test("an error the provider streams is transient by the status it names", async () => {
		const streamed = (code: string) =>
			failure(async () => sseReply([{ content: "Part" }], { finish: { error: { message: "Upstream said no.", type: "error", code } } }));
		expect(await streamed("429")).toEqual({ rateLimited: true });
		expect(await streamed("502")).toEqual({ rateLimited: false });
		expect(await streamed("400")).toBeUndefined();
	});

	test("a stream that goes quiet past the profile's timeout is transient", async () => {
		const silent: ModelFetch = (_input, init) =>
			new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
		expect(await failure(silent, 5)).toEqual({ rateLimited: false });
	});
});
