import { describe, expect, test } from "bun:test";
import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { sseReply } from "../contract/prompt-preset-test-fixtures";
import type { ConnectionProfile } from "../connection-settings/types";
import { createModelClient, ModelClientTransportError } from ".";

const profile: ConnectionProfile = {
	...blankConnectionProfileDraft,
	id: 7,
	providerId: 7,
	displayName: "DeepSeek",
	requestUrl: "http://127.0.0.1:43127/v1/",
	adapter: "deepseek",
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
	thinkingEffort: null,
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
				return sseReply([{ content: "Visible " }, { content: "reply." }]);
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

		const events = Array.fromAsync(
			client.generate({
				promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Wait." }], warnings: [], images: [] },
				modelId: "custom-model",
				generationSettings,
			}),
		);
		await expect(events).rejects.toBeInstanceOf(ModelClientTransportError);
		await expect(events).rejects.toMatchObject({ kind: "inactivity", message: "The provider stream became inactive before completion." });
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

		const events = Array.fromAsync(
			client.generate({
				promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Wait." }], warnings: [], images: [] },
				modelId: "custom-model",
				generationSettings,
				signal: controller.signal,
			}),
		);
		await expect(events).rejects.toBeInstanceOf(ModelClientTransportError);
		await expect(events).rejects.toMatchObject({ kind: "cancelled" });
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

		const events = Array.fromAsync(
			client.generate({
				promptPlan: { blocks: [{ kind: "system-instruction", role: "system", content: "Reply." }], warnings: [], images: [] },
				modelId: "custom-model",
				generationSettings,
			}),
		);
		await expect(events).rejects.toBeInstanceOf(ModelClientTransportError);
		await expect(events).rejects.toMatchObject({
			kind: "provider",
			message: `The provider request failed with HTTP 401 (${new TextEncoder().encode(errorBody).byteLength}-byte response body).`,
			responseBody: '{"error":{"message":"diagnostic prefix[REDACTED]suffix [REDACTED]"}}',
		});
	});
});
