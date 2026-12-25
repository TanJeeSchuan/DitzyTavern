import type { APIRequestContext } from "@playwright/test";
import { test, expect, story } from "./fixtures";
import { firstCall, isChatModelCall } from "./protocol";

test("a swipe the page left out shows its text and regenerates from it", async ({ page, request, llm }) => {
	const { activeChatId } = await (await request.get("/api/workspace")).json();
	const url = `/api/conversations/${activeChatId}`;
	const conversation = await (await request.get(url)).json();
	const created = await request.post(`${url}/commands`, {
		data: {
			expectedRevision: conversation.revision,
			action: {
				type: "create-message",
				timestamp: new Date(Date.UTC(2026, 0, 2)).toISOString(),
				authorParticipantId: conversation.control.humanParticipantId,
				variantContents: ["The first take.", "The second take."],
			},
		},
	});
	expect(created.ok()).toBe(true);
	const { messages } = await (await request.get(`${url}/history`)).json();
	const latest = messages.at(-1);
	const unselected = latest.variants.find((variant: { selected: boolean }) => !variant.selected);
	expect(unselected.content).toBeUndefined();
	const unselectedText = unselected.position === 1 ? "The first take." : "The second take.";

	await page.goto("/");
	const message = story(page).locator(`[data-message-id="${latest.id}"]`);
	await message.hover();
	await message.getByRole("button", { name: unselected.position === 1 ? "Previous Swipe" : "Next Swipe" }).click();
	await expect(message.getByText(unselectedText, { exact: true })).toBeVisible();

	await llm.chat({ chunks: ["The answer arrives."] });
	await message.hover();
	await message.getByRole("button", { name: "Regenerate response" }).click();
	await page.getByRole("button", { name: "Send exact plan" }).click();
	await expect(story(page).getByText("The answer arrives.", { exact: true })).toBeVisible();
	const call = firstCall((await llm.log()).calls, isChatModelCall);
	expect(JSON.stringify(call.body.messages)).toContain(unselectedText);
});

test("saving an edit as a new Swipe keeps the original one Swipe back", async ({ page, request }) => {
	const { activeChatId } = await (await request.get("/api/workspace")).json();
	const { messages } = await (await request.get(`/api/conversations/${activeChatId}/history`)).json();
	const latest = messages.at(-1);
	const original = latest.variants.find((variant: { selected: boolean }) => variant.selected).content;

	await page.goto("/");
	const message = story(page).locator(`[data-message-id="${latest.id}"]`);
	await message.hover();
	await message.getByRole("button", { name: "Edit", exact: true }).click();
	await message.getByRole("textbox", { name: "Edit Message" }).fill("The rewritten take.");
	await message.getByRole("button", { name: "Save as new Swipe", exact: true }).click();
	await expect(message.getByText("The rewritten take.", { exact: true })).toBeVisible();

	await message.hover();
	await message.getByRole("button", { name: "Previous Swipe" }).click();
	await expect(message.getByText(original, { exact: true })).toBeVisible();
});

test("Macro Variables follow the selected Variant after a Swipe", async ({ page, request }) => {
	const { activeChatId } = await (await request.get("/api/workspace")).json();
	const url = `/api/conversations/${activeChatId}`;
	const conversation = await (await request.get(url)).json();
	const created = await request.post(`${url}/commands`, {
		data: {
			expectedRevision: conversation.revision,
			action: {
				type: "create-message",
				timestamp: new Date(Date.UTC(2026, 0, 2)).toISOString(),
				authorParticipantId: conversation.control.modelParticipantId,
				variantContents: ["The lamp is lit.", "The lamp is out."],
			},
		},
	});
	expect(created.ok()).toBe(true);
	const { messages } = await (await request.get(`${url}/history`)).json();
	const latest = messages.at(-1);
	const first = latest.variants.find((variant: { selected: boolean }) => variant.selected).position === 1;
	const [away, back] = first ? ["Next Swipe", "Previous Swipe"] : ["Previous Swipe", "Next Swipe"];

	await page.goto("/");
	const message = story(page).locator(`[data-message-id="${latest.id}"]`);
	await expect(message).toBeVisible();
	await page.getByRole("button", { name: "Macro Variables", exact: true }).click();
	const panel = page.getByRole("complementary", { name: "Macro Variables" });
	const list = panel.getByRole("region", { name: "Effective Macro Variables" });
	await panel.getByRole("textbox", { name: "Name", exact: true }).fill("lampState");
	await panel.getByRole("textbox", { name: "Value", exact: true }).fill("burning");
	await panel.getByRole("button", { name: "Add Variable", exact: true }).click();
	await expect(list).toContainText("lampState");

	await message.hover();
	await message.getByRole("button", { name: away }).click();
	await expect(list).not.toContainText("lampState");
	await message.hover();
	await message.getByRole("button", { name: back }).click();
	await expect(list).toContainText("lampState");
});

const setMacroVariable = async (request: APIRequestContext, url: string, position: number, value: string) => {
	const { revision } = await (await request.get(url)).json();
	const { promptPresetId } = await (await request.get(`${url}/macro-variables`)).json();
	const edited = await request.post(`${url}/macro-variables`, {
		data: { expectedRevision: revision, promptPresetId, position, operation: "set", name: "lampState", value },
	});
	expect(edited.ok()).toBe(true);
};

test("a Macro Variable changed elsewhere is not replaced until the writer saves again", async ({ page, request }) => {
	const { activeChatId } = await (await request.get("/api/workspace")).json();
	const url = `/api/conversations/${activeChatId}`;
	const position = (await (await request.get(`${url}/history`)).json()).messages.at(-1).position;
	await setMacroVariable(request, url, position, "burning");
	await page.goto("/");
	await expect(story(page).locator("article[data-message-id]").last()).toBeVisible();
	await page.getByRole("button", { name: "Macro Variables", exact: true }).click();
	const panel = page.getByRole("complementary", { name: "Macro Variables" });
	const list = panel.getByRole("region", { name: "Effective Macro Variables" });
	const row = list.getByRole("article").filter({ hasText: "lampState" });
	await row.getByRole("button", { name: "Edit", exact: true }).click();
	const value = panel.getByRole("textbox", { name: "Value", exact: true });
	await value.fill("smoking");

	await setMacroVariable(request, url, position, "guttering");
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
	await expect(row).toContainText("guttering");
	const save = panel.getByRole("button", { name: "Save Variable", exact: true });
	await save.click();
	await expect(panel.getByRole("alert")).toContainText("lampState changed after you started editing.");
	await expect(row).toContainText("guttering");
	await expect(value).toHaveText("smoking");
	await save.click();
	await expect(row).toContainText("smoking");
});

test.describe(() => {
	test.use({ allowedBrowserErrors: /status of 422/ });

	test("Macro Variables can move to another position after their Message is deleted", async ({ page }) => {
		await page.goto("/");
		const message = story(page).locator("article[data-message-id]").last();
		await expect(message).toBeVisible();
		await page.getByRole("button", { name: "Macro Variables", exact: true }).click();
		const panel = page.getByRole("complementary", { name: "Macro Variables" });
		const list = panel.getByRole("region", { name: "Effective Macro Variables" });
		await expect(list).toBeVisible();
		page.once("dialog", (dialog) => void dialog.accept());
		await message.hover();
		await message.getByRole("button", { name: "Delete", exact: true }).click();
		await expect(panel.getByRole("alert")).toHaveText("This history position is not available.");
		await panel.getByRole("combobox", { name: "History position" }).click();
		await page.getByRole("option", { name: "Before first Message", exact: true }).click();
		await expect(list).toBeVisible();
	});
});
