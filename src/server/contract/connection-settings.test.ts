import { key, profile as chatProfile, withinBound } from "./prompt-preset-test-fixtures";
import { Value } from "@sinclair/typebox/value";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openInitializedDatabase } from "../database/database";
import { createConnectionSettingsRoutes } from "./connection-settings";
import type { ModelFetch } from "../model-client";
import {
	connectionPresetsResponse,
	connectionCommandResponse,
	type ConnectionSettingsCommandPayload,
} from "../../shared/contract/connection-settings";

const deepSeekProfile = {
	...chatProfile,
	requestUrl: "https://api.deepseek.com/",
	modelsUrl: "https://api.deepseek.com/models",
	systemPlacement: "strict",
	pinnedModels: ["deepseek-v4-flash", "deepseek-v4-pro"],
} satisfies typeof chatProfile;

describe("Connection Settings transport adapter", () => {
	let database: Database;
	let app: ReturnType<typeof createConnectionSettingsRoutes>;

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
		app = createConnectionSettingsRoutes(database, { masterKey: key });
	});

	afterEach(() => {
		database.close();
	});

	const get = (path: string) => app.handle(new Request(`http://localhost${path}`));

	const post = (body: ConnectionSettingsCommandPayload) =>
		app.handle(
			new Request("http://localhost/api/connection-settings/commands", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);

	const createDeepSeek = async (credential?: string) => {
		const response = await post({
			type: "create-profile",
			expectedRevision: 0,
			profile: deepSeekProfile,
			...(credential !== undefined && { credential }),
		});
		expect(response.status).toBe(200);
		return Value.Parse(connectionCommandResponse[200], await response.json()).settings;
	};

	const discover = (profileId: number, fetch: ModelFetch) =>
		createConnectionSettingsRoutes(database, { masterKey: key, fetch }).handle(
			new Request("http://localhost/api/connection-settings/discovery", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ profileId }),
			}),
		);

	test("reports the zero-Profile unconfigured outcome and exposes Presets", async () => {
		const settings = await get("/api/connection-settings");
		expect(settings.status).toBe(200);
		expect(await settings.json()).toEqual({
			revision: 0,
			profiles: [],
		});

		const presets = await get("/api/connection-settings/presets");
		expect(presets.status).toBe(200);
		const body = Value.Parse(connectionPresetsResponse[200], await presets.json());
		expect(body.presets.map(({ profile }) => profile.apiFormat)).toContain("system-one");
	});

	test("creates the first Profile with a redacted credential through the contract", async () => {
		const response = await post({
			type: "create-profile",
			expectedRevision: 0,
			profile: deepSeekProfile,
			credential: "secret-value-never-returned",
		});
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.outcome).toBe("applied");
		expect(body.settings.profiles[0].credentialState).toBe("saved");
		expect(JSON.stringify(body)).not.toContain("secret-value-never-returned");

		const reread = await get("/api/connection-settings");
		expect(JSON.stringify(await reread.json())).not.toContain("secret-value-never-returned");
	});

	test("maps structural errors and keeps the complete draft local to the caller", async () => {
		const response = await post({
			type: "create-profile",
			expectedRevision: 0,
			profile: { ...deepSeekProfile, displayName: "   " },
		});
		expect(response.status).toBe(422);
		const body = await response.json();
		expect(body.outcome).toBe("invalid");
		expect(body.reason).toContain("display name");

		const settings = await get("/api/connection-settings");
		expect((await settings.json()).revision).toBe(0);
	});

	test("refreshes and persists a normalized catalog without changing revision or pins", async () => {
		const { profiles, revision } = await createDeepSeek("discovery-secret");
		const profileId = profiles[0]!.id;
		const response = await discover(profileId, async (_input, init) => {
			expect(init?.method).toBe("GET");
			expect(init?.redirect).toBe("error");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer discovery-secret");
			return Response.json({ data: [{ id: " zeta " }, { id: "Alpha" }, { id: "alpha" }, { id: "" }] });
		});

		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.outcome).toBe("success");
		expect(body.settingsRevision).toBe(revision);
		expect(body.profile.discoveryCatalog).toEqual(["Alpha", "alpha", "zeta"]);
		expect(body.profile.pinnedModels).toEqual(deepSeekProfile.pinnedModels);

		const reread = await get("/api/connection-settings");
		const settings = await reread.json();
		expect(settings.revision).toBe(revision);
		expect(settings.profiles[0].discoveryCatalog).toEqual(["Alpha", "alpha", "zeta"]);
	});

	test("preserves the catalog when a refresh fails", async () => {
		const profileId = (await createDeepSeek()).profiles[0]!.id;
		const successful = await discover(profileId, async () => Response.json({ data: [{ id: "kept-model" }] }));
		expect(successful.status).toBe(200);

		const failed = await discover(profileId, async () => Response.json({ message: "temporary outage" }, { status: 503 }));
		expect(failed.status).toBe(200);
		expect(await failed.json()).toMatchObject({ outcome: "failure", kind: "endpoint" });
		const afterFailure = await get("/api/connection-settings");
		expect((await afterFailure.json()).profiles[0].discoveryCatalog).toEqual(["kept-model"]);
	});

	test("does not commit a discovery result after the Profile changes while fetching", async () => {
		const { profiles, revision } = await createDeepSeek();
		const profileId = profiles[0]!.id;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const pendingDiscovery = discover(profileId, async () => {
			started.resolve();
			await release.promise;
			return Response.json({ data: [{ id: "stale-model" }] });
		});
		try {
			await withinBound(started.promise, "discovery to begin");

			const applied = await post({
				type: "apply-profile",
				expectedRevision: revision,
				profileId,
				profile: { ...deepSeekProfile, modelsUrl: "http://127.0.0.1:43127/new-models" },
			});
			expect(applied.status).toBe(200);
		} finally {
			release.resolve();
		}

		const stale = await pendingDiscovery;
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({
			outcome: "conflict",
			expectedRevision: revision,
			actualRevision: revision + 1,
			current: {
				profiles: [{ id: profileId, modelsUrl: "http://127.0.0.1:43127/new-models", discoveryCatalog: [] }],
			},
		});
	});

	test("deletes any saved Profile without choosing a replacement", async () => {
		const first = await createDeepSeek();
		const secondResponse = await post({
			type: "create-profile",
			expectedRevision: first.revision,
			profile: { ...deepSeekProfile, displayName: "Local" },
		});
		const secondBody = await secondResponse.json();
		const secondId = secondBody.settings.profiles[1].id;

		const deleted = await post({
			type: "delete-profile",
			expectedRevision: secondBody.settings.revision,
			profileId: secondId,
		});
		expect(deleted.status).toBe(200);
		expect((await deleted.json()).settings).toEqual({
			revision: secondBody.settings.revision + 1,
			profiles: [first.profiles[0]],
		});
	});

	test("uses a saved credential only with its saved request URL", async () => {
		const profileId = (await createDeepSeek("existing-secret")).profiles[0]!.id;
		type CapturedRequestBody = { model: string; max_tokens: number; messages: Array<{ role: string; content: string }> };
		const requests: Array<{ url: string; authorization: string | null; body: CapturedRequestBody }> = [];
		const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			requests.push({
				url: String(input),
				authorization: headers.get("authorization"),
				// SAFETY: the fake fetch receives the AI SDK Chat Completions body
				// and the test only reads the three invariant fields below.
				body: JSON.parse(String(init?.body)) as CapturedRequestBody,
			});
			return Response.json({
				id: "test",
				object: "chat.completion",
				created: 1,
				model: "deepseek-chat",
				choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
		};
		const testApp = createConnectionSettingsRoutes(database, { masterKey: key, fetch: fakeFetch });
		const test = (requestUrl: string) => {
			const body = {
				profileId,
				profile: { ...deepSeekProfile, requestUrl },
				modelId: "deepseek-chat",
			};
			return testApp.handle(
				new Request("http://localhost/api/connection-settings/test-connection", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
		};

		const kept = await test(deepSeekProfile.requestUrl);
		expect(kept.status).toBe(200);
		expect((await kept.json()).outcome).toBe("success");
		expect(requests[0]?.url).toBe("https://api.deepseek.com/chat/completions");
		expect(requests[0]?.authorization).toBe("Bearer existing-secret");
		expect(requests[0]?.body.model).toBe("deepseek-chat");

		const changedEndpoint = await test("http://127.0.0.1:43127/v1/?tenant=test");
		expect(changedEndpoint.status).toBe(200);
		expect(requests[1]?.url).toBe("http://127.0.0.1:43127/v1/chat/completions?tenant=test");
		expect(requests[1]?.authorization).toBeNull();
		const after = await get("/api/connection-settings");
		const afterBody = await after.json();
		expect(afterBody.profiles[0]?.credential).toBeUndefined();
	});

	test("Test and Refresh say to enter a key again when the saved one cannot be read", async () => {
		await post({ type: "create-profile", expectedRevision: 0, profile: deepSeekProfile, credential: "old-secret" });
		const otherKey = createConnectionSettingsRoutes(database, {
			masterKey: new Uint8Array(32).fill(12),
			fetch: async () => {
				throw new Error("No request may be sent without the saved key.");
			},
		});
		const requests = {
			"test-connection": { profileId: 1, profile: deepSeekProfile, modelId: "deepseek-chat" },
			discovery: { profileId: 1 },
		};
		for (const [path, body] of Object.entries(requests)) {
			const response = await otherKey.handle(
				new Request(`http://localhost/api/connection-settings/${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
			expect(response.status).toBe(422);
			expect(await response.json()).toEqual({
				outcome: "invalid",
				reason: `${deepSeekProfile.displayName}'s saved API key cannot be read. In Connections, enter it and any custom headers again, then save.`,
			});
		}
	});

	test("tests a generic exact endpoint with redacted custom-header replacement drafts", async () => {
		let headers: Headers | undefined;
		const fakeFetch: ModelFetch = async (_input, init) => {
			headers = new Headers(init?.headers);
			return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] });
		};
		const testApp = createConnectionSettingsRoutes(database, { masterKey: key, fetch: fakeFetch });
		const response = await testApp.handle(
			new Request("http://localhost/api/connection-settings/test-connection", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					profile: {
						...deepSeekProfile,
						displayName: "Local",
						adapter: "openai-compatible",
						requestUrl: "http://127.0.0.1:43127/generate",
					},
					modelId: "local-model",
					headers: [
						{ name: "Authorization", operation: "replace", value: "Custom auth never returned" },
						{ name: "X-Route", operation: "replace", value: "route secret never returned" },
					],
				}),
			}),
		);
		expect(response.status).toBe(200);
		expect(headers?.get("authorization")).toBe("Custom auth never returned");
		expect(headers?.get("x-route")).toBe("route secret never returned");
		const body = await response.json();
		expect(body.outcome).toBe("success");
		expect(JSON.stringify(body)).not.toContain("never returned");
	});
});
