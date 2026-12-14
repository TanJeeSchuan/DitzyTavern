import { describe, expect, test } from "bun:test";
import type { ConnectionProfile } from "../connection-settings/types";
import { createModelClient, ModelClientTransportError } from ".";

const profile: ConnectionProfile = {
	id: 7,
	displayName: "DeepSeek",
	apiFormat: "chat-completions",
	requestUrl: "http://127.0.0.1:43127/v1/",
	modelsUrl: "",
	modelBackend: "automatic",
	adapter: "deepseek",
	outputTokenRepresentation: "automatic",
	systemPlacement: "strict",
	timeoutMs: 120_000,
	pinnedModels: [],
	discoveryCatalog: [],
	textOnlyModels: [],
	credentialState: "saved",
	headers: [],
};

const generationSettings = {
	temperature: 0.7,
	topP: null,
	frequencyPenalty: null,
	presencePenalty: null,
	contextLimit: 32768,
	responseBudget: 64,
	// The Model Client input receives the Request Overrides already narrowed
	// to the active API Format namespace by the Generation Plan Compiler.
	requestOverrides: { custom_field: "kept" },
};

interface CapturedBody {
	model?: string;
	max_tokens?: number;
	custom_field?: string;
}

const streamResponse = () => {
	const encoder = new TextEncoder();
	const chunks = [
		`data: ${JSON.stringify({
			id: "chatcmpl-test",
			choices: [{ index: 0, delta: { content: "Visible " }, finish_reason: null }],
		})}\n\n`,
		`data: ${JSON.stringify({
			id: "chatcmpl-test",
			choices: [{ index: 0, delta: { content: "reply." }, finish_reason: null }],
		})}\n\n`,
		`data: ${JSON.stringify({
			id: "chatcmpl-test",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		})}\n\n`,
		"data: [DONE]\n\n",
	];
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
};

describe("DeepSeek production Model Client", () => {
	test("normalizes visible text chunks and pins the resolved authenticated request", async () => {
		let request: { url: string; body: CapturedBody; auth: string | null } | undefined;
		const client = createModelClient({
			profile,
			secrets: { credential: "secret-never-returned", headers: {} },
			fetch: async (input, init) => {
				request = {
					url: String(input),
					// SAFETY: the controlled fake receives the AI SDK Chat Completions
					// body and this test reads only its model and token fields.
					body: JSON.parse(String(init?.body)) as CapturedBody,
					auth: new Headers(init?.headers).get("authorization"),
				};
				return streamResponse();
			},
		});
		const events = [];
		for await (const event of client.generate({
			promptPlan: {
				blocks: [{ kind: "system-instruction", role: "system", content: "Stay concise." }],
				warnings: [],
				images: [],
			},
			modelId: "custom-model",
			generationSettings,
		})) {
			events.push(event);
		}

		expect(events).toEqual([
			{ type: "content", text: "Visible " },
			{ type: "content", text: "reply." },
			{ type: "finished", finishReason: "stop" },
		]);
		expect(request?.url).toBe("http://127.0.0.1:43127/v1/chat/completions");
		expect(request?.auth).toBe("Bearer secret-never-returned");
		expect(request?.body.model).toBe("custom-model");
		expect(request?.body.max_tokens).toBe(64);
		expect(request?.body.custom_field).toBe("kept");
	});

	test("reports the input tokens DeepSeek read from its prompt cache", async () => {
		const usage = { prompt_tokens: 900, completion_tokens: 2, total_tokens: 902, prompt_cache_hit_tokens: 768 };
		const client = createModelClient({
			profile,
			secrets: { credential: "secret", headers: {} },
			fetch: async () =>
				new Response(
					[
						{ choices: [{ index: 0, delta: { content: "Hi." }, finish_reason: null }] },
						{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
					]
						.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
						.join("") + "data: [DONE]\n\n",
					{ headers: { "content-type": "text/event-stream" } },
				),
		});
		const events = [];
		for await (const event of client.generate({
			promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Reply." }], warnings: [], images: [] },
			modelId: "custom-model",
			generationSettings,
		})) {
			events.push(event);
		}

		expect(events).toContainEqual({
			type: "usage",
			usage: { inputTokens: 900, outputTokens: 2, totalTokens: 902, cachedInputTokens: 768 },
		});
	});

	test("aborts an inactive stream without imposing a total-duration limit", async () => {
		const client = createModelClient({
			profile: { ...profile, timeoutMs: 20 },
			secrets: { credential: "secret", headers: {} },
			fetch: async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { "content-type": "text/event-stream" } }),
		});

		try {
			for await (const _event of client.generate({
				promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Wait." }], warnings: [], images: [] },
				modelId: "custom-model",
				generationSettings,
			})) {
				// The inactive stream must not produce a terminal success event.
			}
			throw new Error("Expected inactivity to abort the stream.");
		} catch (error) {
			expect(error).toBeInstanceOf(ModelClientTransportError);
			if (!(error instanceof ModelClientTransportError)) return;
			expect(error.kind).toBe("inactivity");
			expect(error.message).toContain("inactive");
		}
	});

	test("keeps a user cancel labelled as cancelled when the inactivity timeout fires during teardown", async () => {
		const client = createModelClient({
			profile: { ...profile, timeoutMs: 20 },
			secrets: { credential: "secret", headers: {} },
			// A provider that ignores the abort signal keeps teardown running past the timeout.
			fetch: async () => {
				await Bun.sleep(60);
				return new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { "content-type": "text/event-stream" } });
			},
		});
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 5);

		try {
			for await (const _event of client.generate({
				promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Wait." }], warnings: [], images: [] },
				modelId: "custom-model",
				generationSettings,
				signal: controller.signal,
			})) {
				// The cancelled stream must not produce events.
			}
			throw new Error("Expected the cancel to abort the stream.");
		} catch (error) {
			expect(error).toBeInstanceOf(ModelClientTransportError);
			if (!(error instanceof ModelClientTransportError)) return;
			expect(error.kind).toBe("cancelled");
		}
	});

	test("keeps an inactive-looking stream alive while the provider sends SSE comment frames", async () => {
		const encoder = new TextEncoder();
		const commentFrame = ": keep-alive\n\n";
		const dataFrame = (delta: { content?: string }, finishReason: string | null) =>
			`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
		const client = createModelClient({
			profile: { ...profile, timeoutMs: 60 },
			secrets: { credential: "secret", headers: {} },
			fetch: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						async start(controller) {
							// Four keep-alive comments span 120 ms, twice the 60 ms
							// inactivity timeout, before any content frame exists.
							for (let index = 0; index < 4; index += 1) {
								controller.enqueue(encoder.encode(commentFrame));
								await Bun.sleep(30);
							}
							controller.enqueue(encoder.encode(dataFrame({ content: "Late." }, null)));
							controller.enqueue(encoder.encode(dataFrame({}, "stop")));
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
							controller.close();
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		});

		const events = [];
		for await (const event of client.generate({
			promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Reply." }], warnings: [], images: [] },
			modelId: "custom-model",
			generationSettings,
		})) {
			events.push(event);
		}

		expect(events).toEqual([
			{ type: "content", text: "Late." },
			{ type: "finished", finishReason: "stop" },
		]);
	});

	test("keeps diagnostics useful without exposing credentials or custom headers", async () => {
		const credential = "credential-never-returned";
		const customHeaderValue = "custom-header-never-returned";
		const errorBody = JSON.stringify({
			error: {
				message: `diagnostic prefix${credential}suffix ${customHeaderValue}`,
			},
		});
		const client = createModelClient({
			profile,
			secrets: { credential, headers: { "x-routing": customHeaderValue } },
			fetch: async () =>
				new Response(errorBody, {
					status: 401,
					headers: {
						"content-type": "application/json",
						"content-length": String(new TextEncoder().encode(errorBody).byteLength),
					},
				}),
		});

		try {
			for await (const _event of client.generate({
				promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Reply." }], warnings: [], images: [] },
				modelId: "custom-model",
				generationSettings,
			})) {
				// The provider rejects before emitting any normalized stream event.
			}
			throw new Error("Expected the provider response to fail.");
		} catch (error) {
			expect(error).toBeInstanceOf(ModelClientTransportError);
			if (!(error instanceof ModelClientTransportError)) return;
			expect(error.kind).toBe("provider");
			expect(error.message).toContain("HTTP 401");
			expect(error.message).toContain(`${new TextEncoder().encode(errorBody).byteLength}-byte response body`);
			expect(error.message).not.toContain("diagnostic");
			expect(error.message).not.toContain(credential);
			expect(error.message).not.toContain(customHeaderValue);
			expect(error.responseBody).toBe('{"error":{"message":"diagnostic prefix[REDACTED]suffix [REDACTED]"}}');
		}
	});
});
