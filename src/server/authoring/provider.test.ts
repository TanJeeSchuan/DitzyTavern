import { expect, test } from "bun:test";
import { createFxAgent, memory } from "libfx/node";
import { blankConnectionProfileDraft, type ConnectionProfilePayload } from "../../shared/contract/connection-settings";
import { initializeConnectionSecretKey } from "../connection-secrets";
import { createConnectionSettingsModule } from "../connection-settings";
import { openInitializedDatabase } from "../database/database";
import { libfxProvider, resolveLibfxProvider } from "./provider";

const profile = (fields: Partial<ConnectionProfilePayload>): ConnectionProfilePayload => ({
	...blankConnectionProfileDraft,
	id: 1,
	displayName: "Coder",
	requestUrl: "https://coder.invalid/v1/",
	discoveryCatalog: [],
	textOnlyModels: [],
	credentialState: "saved",
	headers: [],
	...fields,
});
const choice = { profileId: 1, model: "coder-1" };

test("a profile maps to libfx's provider: its base URL, key, custom headers and limits reach a localhost fake", async () => {
	const seen: { path: string; authorization: string | null; tenant: string | null; body: { model: string; max_tokens?: number } }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			seen.push({
				path: new URL(request.url).pathname,
				authorization: request.headers.get("authorization"),
				tenant: request.headers.get("x-tenant"),
				body: await request.json(),
			});
			const chunk = {
				id: "fake",
				object: "chat.completion.chunk",
				created: 1,
				model: "coder-1",
				choices: [{ index: 0, delta: { role: "assistant", content: "Ready." }, finish_reason: "stop" }],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		},
	});
	const mapped = libfxProvider(
		profile({ requestUrl: `http://127.0.0.1:${server.port}/v1/` }),
		{ credential: "sk-coder", headers: { "X-Tenant": "ditzy" } },
		choice,
	);
	if (mapped.outcome !== "mapped") throw new Error(mapped.reason);
	const agent = createFxAgent({ backend: "wasm", durability: memory(), ...mapped.options });
	try {
		const result = await agent.session().prompt("Hello.").result;
		expect(result.stopReason).toBe("end_turn");
		expect(seen).toEqual([
			{
				path: "/v1/chat/completions",
				authorization: "Bearer sk-coder",
				tenant: "ditzy",
				body: expect.objectContaining({ model: "coder-1" }),
			},
		]);
		expect(seen[0]?.body.max_tokens).toBeUndefined();
	} finally {
		await agent.close();
		await server.stop(true);
	}
});

test.each([null, 4_000])("an authoring request rejects a cross-origin 307 (idle timeout %p)", async (timeoutMs) => {
	const destinationRequests: { authorizationPresent: boolean }[] = [];
	const destination = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			destinationRequests.push({ authorizationPresent: request.headers.has("authorization") });
			return new Response("ok");
		},
	});
	const authorizations: (string | null)[] = [];
	const origin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			authorizations.push(request.headers.get("authorization"));
			return new Response(null, { status: 307, headers: { location: destination.url.href } });
		},
	});
	try {
		const mapped = libfxProvider(profile({ requestUrl: origin.url.href, timeoutMs }), { credential: "test-key", headers: {} }, choice);
		if (mapped.outcome !== "mapped") throw new Error(mapped.reason);
		const signal = AbortSignal.timeout(3_000);
		const outcome = await mapped.options.fetch(new URL("/chat/completions", origin.url).href, { method: "POST", body: "{}", signal }).then(
			async (response) => {
				await response.text();
				return response.status;
			},
			() => "rejected",
		);
		expect(authorizations).toEqual(["Bearer test-key"]);
		expect(signal.aborted).toBe(false);
		expect({ outcome, destinationRequests }).toEqual({ outcome: "rejected", destinationRequests: [] });
	} finally {
		await Promise.all([origin.stop(true), destination.stop(true)]);
	}
});

test("a profile setting libfx cannot carry is refused with the reason the writer sees", () => {
	const reason = (fields: Partial<ConnectionProfilePayload>) => {
		const mapped = libfxProvider(profile(fields), null, choice);
		return mapped.outcome === "refused" ? mapped.reason : "mapped";
	};
	expect(reason({})).toBe("mapped");
	expect(reason({ apiFormat: "responses" })).toBe("Coder is not a Chat Completions connection; an agent needs one.");
	expect(reason({ requestUrl: "http://192.168.1.4:8080/v1/" })).toBe(
		"Coder uses HTTP; an agent sends HTTP only to localhost, so use HTTPS.",
	);
	expect(reason({ requestUrl: "https://coder.invalid/v1/generate" })).toBe(
		"Coder's request URL must end in /chat/completions for an agent.",
	);
	expect(reason({ requestUrl: "https://coder.invalid/v1/chat/completions?key=1" })).toBe(
		"Coder's request URL carries a query, which an agent cannot send.",
	);
	expect(reason({ outputTokenRepresentation: "max_completion_tokens" })).toBe("mapped");
	expect(reason({ credentialState: "unreadable" })).toBe("Coder's saved API key cannot be read. Save it again in Connections.");
});

test("authoring tells the writer how to replace an unreadable saved key", () => {
	using database = openInitializedDatabase({ path: ":memory:" });
	createConnectionSettingsModule(database, { masterKey: new Uint8Array(32).fill(5) }).createProfile({
		expectedRevision: 0,
		profile: { ...blankConnectionProfileDraft, displayName: "Coder", requestUrl: "https://coder.invalid/v1/" },
		credential: "old-secret",
	});
	initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.alloc(32, 7).toString("base64") } });
	expect(resolveLibfxProvider(database, choice)).toEqual({
		outcome: "refused",
		reason: "Coder's saved API key cannot be read. In Connections, enter it and any custom headers again, then save.",
	});
});
