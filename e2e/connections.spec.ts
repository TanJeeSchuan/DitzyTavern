import type { ConnectionSettingsCommandPayload } from "../src/shared/contract/connection-settings";
import { test, expect, enableDecisionModels, holdRoute } from "./fixtures";
import { firstCall, isChatModelCall, isDecisionModelCall } from "./protocol";

test("a new connection can discover models and use its key after Save and leave", async ({ page, llm }) => {
	await llm.models(["e2e-model"]);
	await llm.chat({ chunks: ["pong"] });
	await page.goto("/");
	await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
	await page.getByRole("button", { name: "Add provider" }).click();
	await page.getByRole("menuitem", { name: /^OpenAI Compatible/ }).click();
	await page.getByRole("textbox", { name: "Name" }).fill("Local model");
	await page.getByRole("textbox", { name: "Request URL" }).fill("https://local.invalid/v1/");
	await page.getByRole("textbox", { name: "Models URL" }).fill("https://local.invalid/v1/models");
	await page.getByRole("textbox", { name: "API key" }).fill("sk-e2e-secret");
	await page.locator(".primary-panel").getByRole("button", { name: "Connections", exact: true }).click();
	await page.getByRole("dialog", { name: "Unsaved changes" }).getByRole("button", { name: "Save and leave" }).click();
	await page.getByRole("button", { name: /^Local model/ }).click();
	await expect(page.getByRole("textbox", { name: "API key" })).toHaveAttribute("placeholder", "Saved · type to replace");

	await page.getByRole("combobox", { name: "Default model" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Refresh" }).click();
	await page.getByRole("option", { name: "e2e-model" }).click();
	await expect(page.getByRole("status").filter({ hasText: "Model catalog refreshed" })).toBeVisible();
	await page.getByRole("button", { name: "Test connection" }).click();
	await expect(page.getByText("Connection succeeded. The provider answered the test request.")).toBeVisible();

	const calls = (await llm.log()).calls;
	expect(calls.map(({ kind, url }) => [kind, url])).toEqual([
		["models", "https://local.invalid/v1/models"],
		["chat", "https://local.invalid/v1/chat/completions"],
	]);
	expect(calls.map(({ headers }) => headers.authorization)).toEqual(["Bearer sk-e2e-secret", "Bearer sk-e2e-secret"]);
	expect(firstCall(calls, isChatModelCall).body.model).toBe("e2e-model");
});

test("a saved key the server can no longer decrypt is flagged and can be removed", async ({ page, llm }) => {
	const provider = page.getByRole("button", { name: /^E2E provider/ });
	await page.goto("/");
	await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
	await provider.click();
	await page.getByRole("textbox", { name: "API key" }).fill("sk-e2e-secret");
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByRole("textbox", { name: "API key" })).toHaveAttribute("placeholder", "Saved · type to replace");

	await llm.corruptSecrets();
	await page.reload();
	await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
	await expect(provider).toContainText("Key unreadable");
	await provider.click();
	await expect(page.getByRole("textbox", { name: "API key" })).toHaveAttribute("placeholder", "Unreadable · type to replace");
	await page.getByRole("button", { name: "Remove", exact: true }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
	await expect(page.getByRole("textbox", { name: "API key" })).toHaveAttribute("placeholder", "Enter API key");
	await expect(page.getByRole("status").filter({ hasText: "Credential reset." })).toBeVisible();
});

test.describe("deleting a Connection", () => {
	test.use({ allowedBrowserErrors: /status of 422/ });
	test("a rejected deletion explains why in the open dialog", async ({ page }) => {
		await page.goto("/");
		await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
		await page.getByRole("button", { name: "More actions for E2E provider" }).click();
		await page.getByRole("menuitem", { name: "Delete" }).click();
		const dialog = page.getByRole("dialog", { name: "Delete E2E provider?" });
		await page.route("**/api/connection-settings/commands", (route) =>
			route.fulfill({ status: 422, json: { outcome: "invalid", reason: "Deletion refused." } }),
		);
		await dialog.getByRole("button", { name: "Delete" }).click();
		await expect(dialog.getByRole("alert")).toHaveText("Deletion refused.");
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(page.getByRole("alert")).toHaveCount(0);
	});
});

test("opening Semantic Triggers while loading waits for the Decision Model", async ({ page, request }) => {
	await enableDecisionModels(request);
	await page.goto("/");
	const settings = await holdRoute(page, "**/api/semantic-trigger-settings");
	try {
		await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
		await settings.reached();
		await page
			.getByRole("region", { name: "Semantic Triggers" })
			.getByRole("button", { name: /Loading/ })
			.click();
		await expect(page.getByRole("status").filter({ hasText: "Loading Semantic Triggers" })).toBeVisible();
		await expect(page.getByRole("alert")).toHaveCount(0);
	} finally {
		settings.release();
	}
	await expect(page.getByRole("button", { name: /Semantic Trigger Decision Model: OpenRouter Decisions/ })).toBeVisible();
});

test("OpenRouter Decisions refreshes its filtered catalog and tests a discovered model", async ({ page, llm }) => {
	await llm.models(["e2e-decision"]);
	await llm.decisions({ match: [], answer: { type: "noul", noul: 0.9 } });
	await page.goto("/");
	await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
	await page.getByRole("button", { name: "Add provider" }).click();
	await page.getByRole("menuitem", { name: /OpenRouter Decisions/ }).click();
	await page.getByRole("textbox", { name: "API key" }).fill("sk-e2e-decision");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "API key" })).toHaveAttribute("placeholder", "Saved · type to replace");
	await page.getByRole("combobox", { name: "Default model" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Refresh" }).click();
	await page.getByRole("option", { name: "e2e-decision", exact: true }).click();
	await page.getByRole("button", { name: "Test connection" }).click();
	await expect(page.getByRole("status").filter({ hasText: "Connection succeeded" })).toBeVisible();
	const { calls } = await llm.log();
	expect(calls.map(({ kind, url }) => [kind, url])).toEqual([
		["models", "https://openrouter.ai/api/v1/models?output_modalities=decisions"],
		["decision", "https://openrouter.ai/api/v1/systemone"],
	]);
	expect(firstCall(calls, isDecisionModelCall).body.model).toBe("e2e-decision");
});

test("an OpenAI Decisions connection can be chosen as Memory's Decision Model", async ({ page, request }) => {
	await page.goto("/");
	const workspace = page.getByRole("navigation", { name: "Workspace" });
	await workspace.getByRole("button", { name: "Connections" }).click();
	await page.getByRole("button", { name: "Add provider" }).click();
	await page.getByRole("menuitem", { name: /^OpenAI Decisions/ }).click();
	await expect(page.getByText("Sends to https://api.openai.com/v1/decisions.")).toBeVisible();
	await page.getByRole("textbox", { name: "API key" }).fill("sk-e2e-decision");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "API key" })).toHaveAttribute("placeholder", "Saved · type to replace");
	await page.getByRole("button", { name: "Connections", exact: true }).last().click();
	await page.getByRole("region", { name: "Memory" }).getByRole("button").first().click();
	await expect(page.getByText("Decision Model connections only.", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Memory Decision Model: Choose a model", exact: true }).click();
	await page.getByRole("option", { name: /gpt-6-luna/ }).click();
	await page.getByRole("button", { name: "Save", exact: true }).click();
	const chosen = async () => {
		const { decisionProfileId, decisionModel } = await (await request.get("/api/boxes/memory/decision-settings")).json();
		const { profiles } = await (await request.get("/api/connection-settings")).json();
		return [profiles.find(({ id }: { id: number }) => id === decisionProfileId)?.apiFormat, decisionModel];
	};
	await expect.poll(chosen).toEqual(["openai-decisions", "gpt-6-luna"]);
});

test.describe("Semantic Trigger settings read failure", () => {
	test.use({ allowedBrowserErrors: /^Failed to load resource: the server responded with a status of 503/ });
	test("shows a Connection Settings error and retries without leaving the editor", async ({ page, request }) => {
		await enableDecisionModels(request);
		await page.goto("/");
		await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
		const openSettings = page
			.getByRole("region", { name: "Semantic Triggers" })
			.getByRole("button", { name: /typesafe\/jev-1.13.*Decision Model/ });
		await expect(openSettings).toBeVisible();
		await page.route("**/api/connection-settings", (route) =>
			route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "Connection Settings unavailable" }) }),
		);
		await openSettings.click();
		await expect(page.getByRole("alert").filter({ hasText: /Connection Settings.*loaded/ })).toBeVisible();
		await page.unroute("**/api/connection-settings");
		await page.getByRole("button", { name: "Try again" }).click();
		const picker = page.getByRole("button", { name: /Semantic Trigger Decision Model: OpenRouter Decisions/ });
		await expect(picker).toBeVisible();
		await expect(page.getByRole("alert")).toHaveCount(0);
		await picker.click();
		await page.getByRole("option", { name: "cloudflare/clef-flash", exact: true }).click();
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
		const saved = await (await request.get("/api/semantic-trigger-settings")).json();
		expect(saved.decisionModel).toBe("cloudflare/clef-flash");
	});
});

test("Google AI Studio discovery strips models/ prefixes and the chat picker keeps exact typed overrides", async ({ page, llm }) => {
	await llm.models(["models/gemini-4-carbon"]);
	await llm.chat({ chunks: ["pong"] });
	await page.goto("/");
	await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
	await page.getByRole("button", { name: "Add provider" }).click();
	await page.getByRole("menuitem", { name: /^OpenAI Compatible/ }).click();
	await page.getByRole("textbox", { name: "Name" }).fill("Google AI Studio");
	await page.getByRole("textbox", { name: "Request URL" }).fill("https://generativelanguage.googleapis.com/v1beta/openai/");
	await page.getByRole("textbox", { name: "Models URL" }).fill("https://generativelanguage.googleapis.com/v1beta/openai/models");
	await page.getByRole("textbox", { name: "API key" }).fill("sk-google-secret");
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByRole("textbox", { name: "API key" })).toHaveAttribute("placeholder", "Saved · type to replace");

	await page.getByRole("combobox", { name: "Default model" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Refresh" }).click();
	await page.getByPlaceholder("Search or type a model ID").fill("gemini4c");
	const defaultOptions = page.getByRole("dialog").getByRole("option");
	await expect(defaultOptions.first()).toHaveText("gemini-4-carbon");
	await expect(defaultOptions.nth(1)).toHaveText("Use “gemini4c”");
	await defaultOptions.first().click();
	await page.getByRole("button", { name: "Save" }).click();
	await page.getByRole("button", { name: "Test connection" }).click();
	await expect(page.getByText("Connection succeeded. The provider answered the test request.")).toBeVisible();

	await page.getByRole("button", { name: "Model:" }).click();
	await page.getByRole("combobox", { name: "Search models" }).fill("gemini-4");
	const options = page.getByRole("dialog").getByRole("option");
	await expect(options.first()).toHaveText("gemini-4-carbon");
	const googleGroup = page.getByRole("group", { name: "Google AI Studio" });
	await googleGroup.getByRole("option", { name: "Use “gemini-4”", exact: true }).click();
	const selector = page.getByRole("button", { name: "Model: gemini-4" });
	await expect(selector).toBeVisible();
	await expect(selector).toHaveAttribute("title", "Google AI Studio / gemini-4");

	const calls = (await llm.log()).calls;
	expect(firstCall(calls, isChatModelCall).body.model).toBe("gemini-4-carbon");
});

test("a provider gains Images with its saved key, keeps the Chat's model, and loses Images again", async ({ page, request, llm }) => {
	await llm.models(["e2e-painter"]);
	const profiles = async () => (await (await request.get("/api/connection-settings")).json()).profiles.slice(1);
	const connections = () => page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
	await page.goto("/");
	await connections();
	await page.getByRole("button", { name: "Add provider" }).click();
	await page.getByRole("menuitem", { name: /^OpenRouter OpenRouter Chat/ }).click();
	await page.getByRole("textbox", { name: "API key" }).fill("sk-e2e-shared");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByRole("switch", { name: "Chat" })).toBeChecked();
	await expect(page.getByRole("switch", { name: "Chat" })).toBeDisabled();

	await page.getByRole("switch", { name: "Images" }).click();
	await expect(page.getByText("Sends to https://openrouter.ai/api/v1/images.")).toBeVisible();
	await expect(page.getByRole("textbox", { name: "API key" })).toHaveAttribute("placeholder", "Saved · type to replace");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Not saved yet")).toHaveCount(0);
	await page.getByRole("combobox", { name: "Default model" }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Refresh" }).click();
	await page.getByRole("option", { name: "e2e-painter", exact: true }).click();
	const [call] = (await llm.log()).calls;
	expect([call?.url, call?.headers.authorization]).toEqual([
		"https://openrouter.ai/api/v1/models?output_modalities=image",
		"Bearer sk-e2e-shared",
	]);
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect.poll(async () => (await profiles()).at(-1)?.pinnedModels).toEqual(["e2e-painter"]);
	const added = (await profiles()).slice(-2);
	expect(added.map(({ apiFormat }: { apiFormat: string }) => apiFormat)).toEqual(["chat-completions", "images"]);
	expect(added[1].providerId).toBe(added[0].providerId);

	await page.locator(".primary-panel").getByRole("button", { name: "Connections", exact: true }).click();
	await expect(page.getByRole("list", { name: "Providers" }).getByRole("button", { name: /^OpenRouter/ })).toHaveText(
		/OpenRouterChat, Images · Key saved/,
	);
	await page.getByRole("button", { name: /^OpenRouter/ }).click();
	await page.getByRole("switch", { name: "Images" }).click();
	const dialog = page.getByRole("dialog", { name: "Turn off Images for OpenRouter?" });
	await expect(dialog).toContainText("Painting needs another Image Model.");
	await dialog.getByRole("button", { name: "Turn off" }).click();
	await expect(page.getByRole("switch", { name: "Images" })).not.toBeChecked();
	expect((await profiles()).at(-1)).toMatchObject({ apiFormat: "chat-completions", credentialState: "saved" });
});

test.describe("switching Abilities", () => {
	test.use({ allowedBrowserErrors: /status of 409/ });
	test("keeps the provider's unsaved address and key, and never brings back an old address", async ({ page, request }) => {
		const command = async (data: ConnectionSettingsCommandPayload) => {
			const { revision } = await (await request.get("/api/connection-settings")).json();
			const response = await request.post("/api/connection-settings/commands", { data: { ...data, expectedRevision: revision } });
			return (await response.json()).settings.profiles.at(-1);
		};
		const { presets } = await (await request.get("/api/connection-settings/presets")).json();
		const preset = presets.find(({ id }: { id: string }) => id === "openrouter-images").profile;
		const saved = await command({
			type: "create-profile",
			expectedRevision: 0,
			profile: { ...preset, displayName: "Gateway" },
			credential: "sk-e2e",
		});
		const url = page.getByRole("textbox", { name: "Request URL" });
		await page.goto("/");
		await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Connections" }).click();
		await page.getByRole("button", { name: /^Gateway/ }).click();

		await page.getByRole("switch", { name: "Embeddings" }).click();
		await expect(page.getByRole("textbox", { name: "Models URL" })).toHaveValue("https://openrouter.ai/api/v1/embeddings/models");
		await expect(page.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
		await url.fill("https://typed.invalid/v1/");
		await page.getByRole("textbox", { name: "API key" }).fill("sk-typed");
		await page.getByRole("switch", { name: "Embeddings" }).click();
		await expect(page.getByText("Not saved yet")).toHaveCount(0);
		await expect(url).toHaveValue("https://typed.invalid/v1/");
		await expect(page.getByRole("textbox", { name: "API key" })).toHaveValue("sk-typed");

		await page.getByRole("switch", { name: "Decisions" }).click();
		await page.getByRole("dialog", { name: "Unsaved changes" }).getByRole("button", { name: "Save and leave" }).click();
		await expect(page.getByText("Sends to https://typed.invalid/v1/systemone.")).toBeVisible();
		await expect(page.getByRole("textbox", { name: "Models URL" })).toHaveValue("");

		await command({
			type: "apply-profile",
			expectedRevision: 0,
			profileId: saved.id,
			profile: { ...preset, displayName: "Gateway", requestUrl: "https://elsewhere.invalid/v1/" },
		});
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByText("This Connection changed elsewhere")).toBeVisible();
		const { profiles } = await (await request.get("/api/connection-settings")).json();
		expect(profiles.slice(2).map(({ apiFormat, requestUrl }: Record<string, string>) => [apiFormat, requestUrl])).toEqual([
			["images", "https://elsewhere.invalid/v1/"],
		]);
	});
});
