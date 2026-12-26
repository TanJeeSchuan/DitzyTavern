import { test, expect, activeChatUrl, command, holdRoute } from "./fixtures";
import { emptyPromptChannels } from "../src/shared/definition";

test.use({ allowedBrowserErrors: /status of 422/ });

test("a refused Cast removal keeps the Participant editor open", async ({ page, request }) => {
	const url = await activeChatUrl(request);
	await command(request, url, {
		type: "add-participant",
		definition: { name: "Guest", prompt: emptyPromptChannels(), sendAppearanceImages: true, openings: [] },
	});
	await page.goto("/");
	await page.getByRole("button", { name: "Characters", exact: true }).click();
	await page.getByRole("button", { name: "Guest", exact: true }).click();
	await page.route(`**${url}/commands`, (route) =>
		route.fulfill({ status: 422, json: { outcome: "invalid", reason: "Removal refused for this test." } }),
	);
	await page.getByRole("button", { name: "Actions for Guest" }).click();
	await page.getByRole("menuitem", { name: "Remove from Chat" }).click();
	await page
		.getByRole("dialog")
		.getByRole("button", { name: /Remove/ })
		.click();
	await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Guest");
	await expect(page.getByText("Removal refused for this test.")).toBeVisible();
});

test("Escape cannot dismiss a prompt save that is still running", async ({ page }) => {
	await page.goto("/");
	await page.getByRole("button", { name: "Prompt Presets" }).click();
	await page.getByRole("button", { name: "Edit Author Note" }).click();
	const editor = page.getByRole("dialog", { name: "Author Note" });
	await editor.getByRole("textbox", { name: "Instructions" }).fill("Keep the note concise.");
	await editor.getByRole("button", { name: "Done" }).click();
	await page.getByRole("button", { name: "Close Prompt Presets" }).click();
	const dialog = page.getByRole("dialog", { name: "Unsaved changes" });
	const save = await holdRoute(page, "**/api/prompt-presets/*/blocks/patches");
	try {
		await dialog.getByRole("button", { name: "Save and leave" }).click();
		await save.reached();
		await expect(dialog.getByRole("button", { name: "Keep editing" })).toBeDisabled();
		await page.keyboard.press("Escape");
		await expect(dialog).toBeVisible();
	} finally {
		save.release();
	}
	await expect(dialog).toBeHidden();
});

test("a Portrait upload keeps its dialog and editor locked until it settles", async ({ page }) => {
	await page.goto("/");
	await page.getByRole("button", { name: "Characters", exact: true }).click();
	await page
		.getByRole("button", { name: /Theodora Kline maps coastlines/ })
		.first()
		.click();
	await page.getByRole("button", { name: /(?:Add a|Edit the) Portrait/ }).click();
	const dialog = page.getByRole("dialog", { name: "Portrait", exact: true });
	const upload = await holdRoute(page, "**/api/images");
	try {
		await dialog.getByLabel("Portrait file").setInputFiles({
			name: "portrait.png",
			mimeType: "image/png",
			buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1EAAAAASUVORK5CYII=", "base64"),
		});
		await upload.reached();
		await expect(dialog.getByRole("button", { name: "Done", exact: true })).toBeDisabled();
		await page.keyboard.press("Escape");
		await expect(dialog).toBeVisible();
		await expect(dialog.getByLabel("Portrait file")).toBeDisabled();
	} finally {
		upload.release();
	}
	await expect(dialog.getByRole("button", { name: "Done", exact: true })).toBeEnabled();
	await expect(dialog.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
});
