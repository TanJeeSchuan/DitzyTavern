import { describe, expect, test } from "bun:test";
import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { discoverModels } from "./discovery";

const profile = {
	...blankConnectionProfileDraft,
	displayName: "Local",
	requestUrl: "http://127.0.0.1:43127/v1/",
	modelsUrl: "http://127.0.0.1:43127/v1/models?tenant=test",
	adapter: "openai-compatible" as const,
	pinnedModels: ["custom-model"],
};

describe("Model discovery", () => {
	test.each([{}, { data: {} }, { data: null }])("rejects a catalog without an array %j", async (body) => {
		const result = await discoverModels({ profile }, { fetch: async () => Response.json(body) });
		expect(result).toMatchObject({ outcome: "failure", kind: "malformed-response" });
	});
	test("performs one credentialed, non-redirecting GET and normalizes IDs", async () => {
		let calls = 0;
		const result = await discoverModels(
			{
				profile,
				secrets: {
					credential: "discovery-secret",
					headers: { "X-Tenant": "tenant-secret", Authorization: "Custom auth" },
				},
			},
			{
				fetch: async (input, init) => {
					calls += 1;
					expect(String(input)).toBe(profile.modelsUrl);
					expect(init?.method).toBe("GET");
					expect(init?.redirect).toBe("error");
					const headers = new Headers(init?.headers);
					expect(headers.get("authorization")).toBe("Custom auth");
					expect(headers.get("x-tenant")).toBe("tenant-secret");
					return new Response(
						JSON.stringify({
							data: [{ id: " zeta " }, { id: "Alpha" }, { id: "alpha" }, { id: "" }, { id: " zeta " }, { id: 42 }],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				},
			},
		);

		expect(calls).toBe(1);
		expect(result).toEqual({
			outcome: "success",
			catalog: ["Alpha", "alpha", "zeta"],
		});
	});

	test("reports failures without retrying or hiding the configured catalog contract", async () => {
		let calls = 0;
		const result = await discoverModels(
			{ profile, secrets: { credential: "secret", headers: {} } },
			{
				fetch: async (_input, init) => {
					calls += 1;
					expect(init?.redirect).toBe("error");
					return new Response(JSON.stringify({ message: "provider unavailable" }), {
						status: 503,
						headers: {
							"content-type": "application/json",
							"content-length": "34",
						},
					});
				},
			},
		);

		expect(calls).toBe(1);
		expect(result).toEqual({
			outcome: "failure",
			kind: "endpoint",
			message: "The Models endpoint request failed with HTTP 503 (34-byte response body).",
		});
	});

	test("aborts a discovery request at the profile timeout", async () => {
		const result = await discoverModels(
			{ profile: { ...profile, timeoutMs: 5 }, secrets: null },
			{
				fetch: async (_input, init) =>
					await new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							const error = new Error("aborted");
							error.name = "AbortError";
							reject(error);
						});
					}),
			},
		);

		expect(result).toEqual({
			outcome: "failure",
			kind: "timeout",
			message: "The Models endpoint did not respond in time.",
		});
	});

	test("strips models/ only for generativelanguage.googleapis.com, including FQDN hostnames", async () => {
		for (const modelsUrl of [
			"https://generativelanguage.googleapis.com/v1beta/openai/models",
			"https://generativelanguage.googleapis.com./v1beta/openai/models",
		]) {
			const fromGoogleHost = await discoverModels(
				{
					profile: {
						...profile,
						requestUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
						modelsUrl,
					},
				},
				{
					fetch: async () =>
						Response.json({
							data: [
								{ id: "models/gemini-4-carbon", owned_by: "google" },
								{ id: "gemini-4-carbon", owned_by: "google" },
								{ id: "models/gemma-4-31b-it" },
								{ id: "models/", owned_by: "google" },
							],
						}),
				},
			);
			expect(fromGoogleHost).toEqual({
				outcome: "success",
				catalog: ["gemini-4-carbon", "gemma-4-31b-it"],
			});
		}

		const fromNonGoogleGateway = await discoverModels(
			{ profile },
			{
				fetch: async () =>
					Response.json({
						data: [
							{ id: "models/gemini-4-carbon", owned_by: "google" },
							{ id: "google/gemini-4-carbon", owned_by: "google" },
							{ id: "models/local-gguf", owned_by: "vllm" },
						],
					}),
			},
		);
		expect(fromNonGoogleGateway).toEqual({
			outcome: "success",
			catalog: ["google/gemini-4-carbon", "models/gemini-4-carbon", "models/local-gguf"],
		});

		const googleCatalogForGatewayRequest = await discoverModels(
			{
				profile: {
					...profile,
					requestUrl: "https://gateway.invalid/v1/",
					modelsUrl: "https://generativelanguage.googleapis.com/v1beta/openai/models",
				},
			},
			{
				fetch: async () =>
					Response.json({
						data: [{ id: "models/gemini-4-carbon", owned_by: "google" }],
					}),
			},
		);
		expect(googleCatalogForGatewayRequest).toEqual({
			outcome: "success",
			catalog: ["models/gemini-4-carbon"],
		});
	});

	test("sends the key and custom headers only to the Request URL's host", async () => {
		const sent = async (requestUrl: string, modelsUrl: string) => {
			let headers = new Headers();
			await discoverModels(
				{ profile: { ...profile, requestUrl, modelsUrl }, secrets: { credential: "key", headers: { "X-Team": "red" } } },
				{
					fetch: async (_input, init) => {
						headers = new Headers(init?.headers);
						return Response.json({ data: [] });
					},
				},
			);
			return [headers.get("authorization"), headers.get("x-team")];
		};
		expect(await sent("https://gateway.test/v1/", "https://gateway.test/catalog")).toEqual(["Bearer key", "red"]);
		for (const requestUrl of ["https://gateway.test/v1/", "http://openrouter.ai/api/v1/", ""])
			expect(await sent(requestUrl, "https://openrouter.ai/api/v1/models")).toEqual([null, null]);
	});
});
