import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { withDeadline } from "../src/shared/test-fixtures/deadline";
import { test, expect, story } from "./fixtures";

const sentAt = (minute: number, second = 0) => new Date(Date.UTC(2026, 0, 1, 0, minute, second)).toISOString();

const exportFile = (integrity: string) =>
	Buffer.from(
		[
			{ chat_metadata: { integrity }, user_name: "TANJS", character_name: "Rulership" },
			{ name: "Writer", is_user: true, send_date: sentAt(0, 1), mes: "Guidance 1: the lantern house waits." },
			{
				name: "Rulership",
				is_user: false,
				send_date: "2026-08-08T13:04:55.256Z",
				mes: "Second alternative, still saved",
				swipes: ["First alternative text", "Second alternative, still saved", ""],
				swipe_id: 1,
				swipe_info: [
					{ send_date: "2026-08-08T13:04:50.000Z" },
					{ send_date: "2026-08-08T13:04:55.256Z" },
					{ send_date: "2026-08-08T13:05:00.000Z" },
				],
			},
			...Array.from({ length: 58 }, (_, offset) => offset + 3).map((index) =>
				index % 2 === 0
					? { name: "Rulership", is_user: false, send_date: sentAt(index), mes: `Rulership answers ${index} with measured prose.` }
					: { name: "Writer", is_user: true, send_date: sentAt(0, index), mes: `Guidance ${index}: the lantern house waits.` },
			),
		]
			.map((record) => JSON.stringify(record))
			.join("\n"),
	);

for (const layout of [
	{ name: "desktop", viewport: { width: 1440, height: 900 } },
	{ name: "narrow", viewport: { width: 420, height: 820 } },
]) {
	test.describe(layout.name, () => {
		test.use({ viewport: layout.viewport, allowedBrowserErrors: /status of 410/ });

		test("an imported SillyTavern chat opens with its swipes, history and preserved source", async ({ page, request, llm }) => {
			const filename = `夜 - ${layout.name}.jsonl`;
			const source = exportFile(`e2e-${layout.name}`);
			await page.goto("/");
			if (layout.name === "narrow") await page.getByRole("button", { name: "Open navigation" }).click();
			await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Chats", exact: true }).click();
			await page.getByRole("button", { name: "Import", exact: true }).click();
			await page
				.getByRole("complementary")
				.locator('input[type="file"]')
				.setInputFiles({ name: filename, mimeType: "application/jsonl", buffer: source });
			await expect(page.getByText("Resolve Participants", { exact: true })).toBeVisible();
			await page.getByPlaceholder("Title this Chat").fill("Lantern House Import");
			await page.getByRole("button", { name: "Continue to review", exact: true }).click();
			await page.getByRole("button", { name: "Import this Chat", exact: true }).click();
			await expect(page.getByText("Chat imported", { exact: true })).toBeVisible();
			await page.getByRole("button", { name: "Open Chat", exact: true }).click();

			await expect(story(page).getByRole("heading", { name: "Lantern House Import" })).toBeVisible();
			await expect(story(page).locator(".message-author strong").filter({ hasText: "Writer" }).first()).toBeVisible();
			await expect(story(page).locator(".message-author strong").filter({ hasText: "Rulership" }).first()).toBeVisible();

			await expect(story(page).getByText("Rulership answers 60")).toBeVisible();
			await story(page).getByRole("button", { name: "Load more Messages", exact: true }).click();
			const swiped = story(page).locator("article").filter({ hasText: "Second alternative, still saved" });
			const messageId = await swiped.getAttribute("data-message-id");
			const message = story(page).locator(`[data-message-id="${messageId}"]`);
			await message.hover();
			await expect(message.getByText("2 of 3", { exact: true })).toBeVisible();
			await message.getByRole("button", { name: "Next Swipe", exact: true }).click();
			await expect(message.getByText("3 of 3", { exact: true })).toBeVisible();
			await expect(message.getByText("(empty alternative)", { exact: true })).toBeVisible();
			await message.getByRole("button", { name: "Previous Swipe", exact: true }).click();
			await expect(message.getByText("2 of 3", { exact: true })).toBeVisible();

			if (layout.name === "narrow") {
				await story(page).getByRole("heading", { name: "Lantern House Import" }).getByRole("button").click();
				await page.getByRole("menuitem", { name: "Chat information" }).click();
			} else {
				await page.getByRole("button", { name: "Chat information", exact: true }).click();
			}
			await expect(page.getByRole("heading", { name: "Import Details", exact: true })).toBeVisible();
			const download = page.waitForEvent("download");
			await page.getByRole("button", { name: "Download original file", exact: true }).click();
			expect((await download).suggestedFilename()).toBe(filename);
			expect(readFileSync(await (await download).path()).equals(source)).toBe(true);

			if (layout.name === "desktop") {
				const id = await page.getByText("Chat ID", { exact: true }).locator("..").locator("dd").textContent();
				const details = await (await request.get(`/api/conversations/${id}/import-details`)).json();
				rmSync(join(await llm.directory(), "artifacts", details.artifact.relativePath));
				await page.getByRole("button", { name: "Download original file", exact: true }).click();
				await expect(page.getByRole("alert").filter({ hasText: "The original file is missing" })).toHaveCount(1);
				await expect(page.getByText("The original file is present")).toHaveCount(0);
				await expect(page.getByRole("button", { name: "Download original file", exact: true })).toBeDisabled();
			}
		});
	});
}

const stageImport = async (page: Page, name: string, buffer: Buffer) => {
	await page.goto("/");
	await page.getByRole("button", { name: "Chats", exact: true }).click();
	await page.getByRole("button", { name: "Import", exact: true }).click();
	await page.getByRole("complementary").locator('input[type="file"]').setInputFiles({ name, mimeType: "application/jsonl", buffer });
	await expect(page.getByText("Resolve Participants", { exact: true })).toBeVisible();
};

test("an import that finishes saving while Chats is closed shows its receipt when Chats reopens", async ({ page }) => {
	await stageImport(page, "closed-while-saving.jsonl", exportFile("e2e-closed"));
	await page.getByRole("button", { name: "Continue to review", exact: true }).click();
	const release = Promise.withResolvers<void>();
	await page.route("**/api/imports/chats/*/commit", async (route) => {
		await withDeadline(release.promise, "release of the held import commit");
		await route.continue();
	});
	const chats = page.getByRole("button", { name: "Chats", exact: true });
	const saving = page.getByText("Saving the import", { exact: true });
	try {
		await page.getByRole("button", { name: "Import this Chat", exact: true }).click();
		await expect(saving).toBeVisible();
		await chats.click();
		await expect(saving).toBeHidden();
	} finally {
		release.resolve();
	}
	await chats.click();
	await expect(page.getByText("Chat imported", { exact: true })).toBeVisible();
});

test("Messages chosen for a Participant that was merged away move into a new Participant", async ({ page }) => {
	await page.addInitScript(() => Reflect.deleteProperty(Crypto.prototype, "randomUUID"));
	const source = [
		{ chat_metadata: { integrity: "e2e-merged-target" }, user_name: "Ada", character_name: "Brin" },
		...["Ada", "Brin", "Cato", "Ada"].map((name, index) => ({
			name,
			is_user: name === "Ada",
			send_date: sentAt(index),
			mes: `${name} speaks.`,
		})),
	];
	await stageImport(page, "merged-target.jsonl", Buffer.from(source.map((record) => JSON.stringify(record)).join("\n")));
	const groups = page.locator(".import-group");
	const group = (name: string) => groups.filter({ has: page.locator("header strong", { hasText: name }) });
	await expect(groups).toHaveCount(3);
	await group("Ada").getByRole("button", { name: "Inspect Messages (2)" }).click();
	await group("Ada")
		.getByRole("checkbox", { name: /^Message 1\b/ })
		.check();
	const splitTarget = group("Ada").getByRole("combobox", { name: "Split target" });
	await splitTarget.click();
	await page.getByRole("option", { name: "into Brin", exact: true }).click();

	await group("Brin").getByRole("checkbox", { name: "Merge" }).check();
	await group("Cato").getByRole("checkbox", { name: "Merge" }).check();
	await group("Brin").getByRole("combobox", { name: "Merge target" }).click();
	await page.getByRole("option", { name: "Cato", exact: true }).click();
	await expect(groups).toHaveCount(2);

	await expect(splitTarget).toHaveText("into a new Participant");
	await group("Ada").getByRole("button", { name: "Move", exact: true }).click();
	await expect(groups).toHaveCount(3);
});
