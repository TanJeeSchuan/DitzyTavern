import { test, expect, insertBox, send, story } from "./fixtures";

test("the composer recedes while reading back, returns on Write, and comes back at the latest Message", async ({ page, llm }) => {
	await llm.chat({ chunks: [Array.from({ length: 40 }, (_, line) => `Line ${line} of a long reply.`).join("\n\n")] });
	await page.goto("/");
	await send(page, "Tell me everything.");
	await expect(story(page).getByText("Line 39 of a long reply.")).toBeVisible();
	const composer = page.locator("form.composer");
	const write = page.getByRole("button", { name: /^Write/ });
	const scroller = story(page).locator(".story-scroll");
	await scroller.evaluate((element) => element.scrollTo({ top: 0, behavior: "instant" }));
	await expect(composer).toHaveAttribute("data-receded", "true");
	await expect(write).toBeVisible();

	await write.click();
	await expect(composer).toHaveAttribute("data-receded", "false");
	await expect(page.getByRole("textbox", { name: "Message draft" })).toBeFocused();
	await story(page).getByText("Line 0 of a long reply.").click();
	await expect(composer).toHaveAttribute("data-receded", "true");

	await scroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight, behavior: "instant" }));
	await expect(composer).toHaveAttribute("data-receded", "false");
	await expect(write).toBeHidden();
});

test("a long draft never covers the latest Message's actions", async ({ page, llm }) => {
	await llm.chat({ chunks: [Array.from({ length: 40 }, (_, line) => `Line ${line} of a long reply.`).join("\n\n")] });
	await page.goto("/");
	await send(page, "Tell me everything.");
	await expect(story(page).getByText("Line 39 of a long reply.")).toBeVisible();
	await expect(page.getByRole("button", { name: "Generate Variant" })).toBeVisible();
	const actions = story(page).locator("article").last().locator(".message-actions");
	const clearance = async () => {
		const [row, composer] = [await actions.boundingBox(), await page.locator("form.composer").boundingBox()];
		return row === null || composer === null ? -1 : composer.y - (row.y + row.height);
	};
	await page.getByRole("textbox", { name: "Message draft" }).fill(Array.from({ length: 12 }, (_, line) => `Draft line ${line}`).join("\n"));
	await expect.poll(async () => (await page.locator("form.composer").boundingBox())?.height).toBeGreaterThan(200);
	await expect.poll(clearance).toBeGreaterThan(0);
});

for (const width of [1440, 390])
	test(`a minimized Box never covers the latest Message's actions at ${width}px`, async ({ page, llm }) => {
		await page.setViewportSize({ width, height: 844 });
		await llm.chat({ chunks: [Array.from({ length: 40 }, (_, line) => `Line ${line} of a long reply.`).join("\n\n")] });
		await page.goto("/");
		await insertBox(page, "Race");
		await send(page, "Tell me everything.");
		await expect(story(page).getByText("Line 39 of a long reply.")).toBeVisible();
		await expect(page.getByRole("button", { name: "Generate Variant" })).toBeVisible();
		await page.getByRole("button", { name: "Race", exact: true }).click();
		await page.getByRole("button", { name: "Minimize Race" }).click();
		const dock = page.getByRole("toolbar", { name: "Minimized Boxes" });
		await expect(dock).toBeVisible();
		await story(page)
			.locator(".story-scroll")
			.evaluate((element) => element.scrollTo({ top: element.scrollHeight, behavior: "instant" }));
		const actions = story(page).locator("article").last().locator(".message-actions");
		await expect
			.poll(async () => {
				const [row, tabs] = [await actions.boundingBox(), await dock.boundingBox()];
				return row === null || tabs === null ? -1 : tabs.y - (row.y + row.height);
			})
			.toBeGreaterThan(0);
	});
