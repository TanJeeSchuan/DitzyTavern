import type { Page } from "@playwright/test";
import { test, expect, insertBox, story, openBoxes, closeBoxes } from "../../../e2e/fixtures";

test("Memory inspector, settings and participant identity stay available while Memory is off", async ({ page, request }) => {
	await page.goto("/");
	const tools = page.getByRole("group", { name: "Chat tools" });
	await tools.getByRole("button", { name: "Memories", exact: true }).click();
	await expect(page.getByRole("complementary", { name: "Memories" })).toBeVisible();
	await openBoxes(page);
	await page.getByRole("switch", { name: "Memory in this Chat" }).click();
	await closeBoxes(page);
	await expect(tools.getByRole("button", { name: "Memories", exact: true })).toBeVisible();
	await tools.getByRole("button", { name: "Memories", exact: true }).click();
	await expect(page.getByRole("complementary", { name: "Memories" })).toContainText("Memory is off in this Chat.");
	const message = story(page).getByRole("article").last();
	await message.hover();
	await message.getByRole("button", { name: "Memories", exact: true }).click();
	await expect(page.getByRole("complementary", { name: "Memories" }).getByRole("button", { name: "Remember this Message" })).toBeDisabled();

	await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Memory", exact: true }).click();
	await page.getByRole("spinbutton", { name: "Context limit", exact: true }).fill("40960");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
	expect((await (await request.get("/api/boxes/memory/settings")).json()).contextLimit).toBe(40960);
	await page.getByRole("button", { name: "Close Memory", exact: true }).click();

	await page.getByRole("button", { name: "Cast", exact: true }).click();
	await page
		.getByRole("region", { name: "In this chat" })
		.getByRole("button", { name: /^Theodora Kline/ })
		.click();
	await page.getByRole("region", { name: "Memory", exact: true }).getByRole("button", { name: "Change…" }).click();
	const identity = page.getByRole("dialog", { name: "Theodora Kline in the story" });
	await identity.getByRole("radio", { name: "Not in the story", exact: true }).click();
	await identity.getByRole("button", { name: "Apply", exact: true }).click();
	await expect(page.getByRole("region", { name: "Memory", exact: true })).toContainText("Not in the story");
	await page.getByRole("button", { name: "Close Characters", exact: true }).click();
	await insertBox(page, "Memory");
	await tools.getByRole("button", { name: "Memories", exact: true }).click();
	await page.getByRole("button", { name: "More Memory actions" }).click();
	await page.getByRole("menuitem", { name: "Memory Settings" }).click();
	await expect(page.getByRole("spinbutton", { name: "Context limit", exact: true })).toHaveValue("40960");
});

test("Memory traces render in previews, active Generations and saved details even after disabling the Box", async ({ page, llm }) => {
	await llm.chat({ chunks: ["The lantern stays lit.\n\n", "Then"], hold: true });
	await page.goto("/");
	await page.getByRole("textbox", { name: "Message draft" }).fill("Watch the lantern.");
	await page.getByRole("button", { name: "Generate Variant" }).click();
	const preview = page.getByRole("complementary", { name: "Prompt Plan preview" });
	await expect(preview.getByRole("heading", { name: "Memory recall" })).toBeVisible();
	await preview.getByRole("button", { name: "Send exact plan" }).click();
	await expect(story(page).getByText("The lantern stays lit.")).toBeVisible();
	await page.getByRole("button", { name: "Inspect Generation", exact: true }).click();
	const details = page.getByRole("complementary", { name: "Generation details" });
	await expect(details.getByRole("heading", { name: "Memory recall" })).toBeVisible();
	await llm.release();
	await expect(page.getByRole("button", { name: "Generate Variant" })).toBeVisible();
	await details.getByRole("button", { name: "Close Generation inspection" }).click();
	const reply = story(page).locator("article", { hasText: "The lantern stays lit." });
	await reply.hover();
	await reply.getByRole("button", { name: "Details", exact: true }).click();
	await expect(details.getByRole("heading", { name: "Memory recall" })).toBeVisible();
	await openBoxes(page);
	await page.getByRole("switch", { name: "Memory in this Chat" }).click();
	await closeBoxes(page);
	await reply.hover();
	await reply.getByRole("button", { name: "Details", exact: true }).click();
	await expect(details.getByRole("heading", { name: "Memory recall" })).toBeVisible();
});

const openMemorySettings = (page: Page) =>
	page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Memory", exact: true }).click();

test("the number of Messages remembered at once is saved, and one past the limit is refused", async ({ page, request }) => {
	const saved = async () => (await (await request.get("/api/boxes/memory/settings")).json()).concurrency;
	await page.goto("/");
	await openMemorySettings(page);
	const atOnce = page.getByRole("spinbutton", { name: "Messages at once", exact: true });
	await expect(atOnce).toHaveValue("4");
	await atOnce.fill("12");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect.poll(saved).toBe(12);
	const { revision, ...settings } = await (await request.get("/api/boxes/memory/settings")).json();
	const refused = await request.post("/api/boxes/memory/settings/commands", {
		data: { ...settings, concurrency: 33, expectedRevision: revision },
	});
	expect(refused.status()).toBe(422);
});

test("extraction starts at low thinking effort, and a saved level is still chosen after a reload", async ({ page, request }) => {
	const saved = async () => (await (await request.get("/api/boxes/memory/settings")).json()).thinkingEffort;
	await page.goto("/");
	await openMemorySettings(page);
	const effort = page.getByRole("radiogroup", { name: "Thinking effort" });
	await expect(effort.getByRole("radio", { name: "Low" })).toBeChecked();
	await effort.getByRole("radio", { name: "Default" }).click();
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect.poll(saved).toBe(null);
	await page.reload();
	await openMemorySettings(page);
	await expect(effort.getByRole("radio", { name: "Default" })).toBeChecked();
});

test("an emptied Memory Allowance is not saved as zero, and a typed zero is", async ({ page }) => {
	await page.goto("/");
	await page.getByRole("group", { name: "Chat tools" }).getByRole("button", { name: "Memories", exact: true }).click();
	await page.getByRole("button", { name: "Memory Allowance" }).click();
	const field = page.getByRole("spinbutton", { name: "Estimated tokens" });
	const save = page.getByRole("dialog").getByRole("button", { name: "Save", exact: true });
	await field.fill("500");
	await save.click();
	await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
	await field.fill("");
	await save.click();
	await expect(field).toHaveValue("");
	await expect(field).toBeFocused();
	await field.fill("0");
	await save.click();
	await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
	await expect(field).toHaveValue("0");
});

test.describe("Memory Settings saved elsewhere", () => {
	test.use({ allowedBrowserErrors: /status of 409/ });
	test("a Memory Settings conflict shows the other tab's values, so saving again keeps them", async ({ page, request }) => {
		await page.goto("/");
		await openMemorySettings(page);
		const limit = page.getByRole("spinbutton", { name: "Context limit", exact: true });
		const reserve = page.getByRole("spinbutton", { name: "Output reserve", exact: true });
		await expect(limit).toBeVisible();
		const { revision, ...settings } = await (await request.get("/api/boxes/memory/settings")).json();
		const elsewhere = settings.outputReserve + 11;
		const saved = await request.post("/api/boxes/memory/settings/commands", {
			data: { ...settings, outputReserve: elsewhere, expectedRevision: revision },
		});
		expect(saved.ok()).toBe(true);
		await limit.fill("40960");
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByText("Memory Settings changed elsewhere.")).toBeVisible();
		await expect(reserve).toHaveValue(String(elsewhere));
		await limit.fill("40960");
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
		const after = await (await request.get("/api/boxes/memory/settings")).json();
		expect([after.contextLimit, after.outputReserve]).toEqual([40960, elsewhere]);
	});
});

test.describe("failed Connection Settings read", () => {
	test.use({ allowedBrowserErrors: /status of 503/ });
	test("is not reported as a deleted Memory connection", async ({ page, request }) => {
		const { profiles } = await (await request.get("/api/connection-settings")).json();
		const { revision, ...settings } = await (await request.get("/api/boxes/memory/settings")).json();
		const profile = profiles.find(({ apiFormat }: { apiFormat: string }) => apiFormat === "chat-completions");
		const saved = await request.post("/api/boxes/memory/settings/commands", {
			data: { ...settings, extractionProfileId: profile.id, extractionModel: "e2e-model", expectedRevision: revision },
		});
		expect(saved.ok()).toBe(true);
		await page.route("**/api/connection-settings", (route) => route.fulfill({ status: 503, json: { message: "Unavailable" } }));
		await page.goto("/");
		await openMemorySettings(page);
		await expect(page.getByText("Connection Settings could not be loaded.")).toBeVisible({ timeout: 15_000 });
		await expect(page.getByText("A saved Memory connection no longer exists.")).toHaveCount(0);
	});
});
