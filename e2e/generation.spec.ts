import { activeChatUrl, command, test, expect, send, story } from "./fixtures";
import { firstCall, isChatModelCall, messageText } from "./protocol";

test("a sent message streams the scripted reply and survives a reload", async ({ page, llm }) => {
	await llm.chat({ chunks: ["The lamp ", "flickers twice."] });
	await page.goto("/");
	await send(page, "I climb the stairs.");
	await expect(story(page).getByText("The lamp flickers twice.")).toBeVisible();
	await page.reload();
	await expect(story(page).getByText("I climb the stairs.")).toBeVisible();
	await expect(story(page).getByText("The lamp flickers twice.")).toBeVisible();
	const call = firstCall((await llm.log()).calls, isChatModelCall);
	expect(JSON.stringify(call.body.messages)).toContain("I climb the stairs.");
});

test("stopping mid-stream keeps the partial reply", async ({ page, llm }) => {
	await llm.chat({ chunks: ["The tide turns against the pier.\n\n", "Then the"], hold: true });
	await page.goto("/");
	await send(page, "Wait.");
	await expect(story(page).getByText("The tide turns against the pier.")).toBeVisible();
	await page.getByLabel("Stop Generation").click();
	await expect(page.getByRole("button", { name: "Generate Variant" })).toBeVisible();
	await page.reload();
	await expect(story(page).getByText("The tide turns against the pier.")).toBeVisible();
});

test("a Chat's Thinking Effort is sent once chosen, until a Request Override of the same field replaces it", async ({
	page,
	request,
	llm,
}) => {
	await llm.chat({ chunks: ["First reply."] }, { chunks: ["Second reply."] });
	const sentEfforts = async () => (await llm.log()).calls.filter(isChatModelCall).map(({ body }) => body.reasoning_effort);
	const openSettings = () =>
		page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Generation", exact: true }).click();
	const effort = page.getByRole("radiogroup", { name: "Thinking effort" });
	await page.goto("/");
	await openSettings();
	await expect(effort.getByRole("radio", { name: "Default" })).toBeChecked();
	await effort.getByRole("radio", { name: "Low" }).click();
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
	await page.getByRole("button", { name: "Close Generation Settings", exact: true }).click();
	await send(page, "Go on.");
	await expect(story(page).getByText("First reply.")).toBeVisible();
	const reply = story(page).locator("article", { hasText: "First reply." });
	await reply.hover();
	await reply.getByRole("button", { name: "Details", exact: true }).click();
	const details = page.getByRole("complementary", { name: "Generation details" });
	await expect(details.getByRole("definition").filter({ hasText: /^low$/ })).toBeVisible();

	const url = await activeChatUrl(request);
	const { connectionProfileId: _profile, ...settings } = await (await request.get(`${url}/generation-settings`)).json();
	await command(request, url, {
		type: "update-generation-settings",
		settings: { ...settings, requestOverrides: { ...settings.requestOverrides, "chat-completions": { reasoning_effort: "xhigh" } } },
	});
	await page.reload();
	await openSettings();
	await expect(effort.getByRole("radio", { name: "Low" })).toBeChecked();
	await page.getByRole("button", { name: /^Request Overrides/ }).click();
	await expect(page.getByText("These keys replace the Thinking effort setting, which is not sent: reasoning_effort.")).toBeVisible();
	await page.goto("/");
	await send(page, "Finish.");
	await expect(story(page).getByText("Second reply.")).toBeVisible();
	expect(await sentEfforts()).toEqual(["low", "xhigh"]);
});

test("a new swipe generates an alternative next to the original", async ({ page, llm }) => {
	await llm.chat({ chunks: ["First take."] }, { chunks: ["Second take."] });
	await page.goto("/");
	await send(page, "Again.");
	const reply = story(page).locator("article").last();
	await expect(reply.getByText("First take.")).toBeVisible();
	await reply.getByRole("button", { name: "New Swipe" }).click();
	await page.getByRole("button", { name: "Send exact plan" }).click();
	await expect(reply.getByText("Second take.")).toBeVisible();
	await expect(reply.getByText("2 of 2")).toBeVisible();
	await reply.getByRole("button", { name: "Previous Swipe" }).click();
	await expect(reply.getByText("First take.")).toBeVisible();
});

test("a provider error is reported", async ({ page, llm }) => {
	await llm.chat({ status: 503, error: "The upstream model is overloaded.", hold: true });
	await page.goto("/");
	await send(page, "Hello?");
	await expect(story(page).getByRole("status", { name: "Theodora Kline is writing" })).toBeVisible();
	await llm.release();
	await expect(page.getByText("The provider request failed with HTTP 503.", { exact: true })).toBeVisible();
});

test("a provider error that fails before the client subscribes is still reported", async ({ page, llm }) => {
	await llm.chat({ status: 401, error: "Invalid API key." });
	await page.route("**/api/conversations/*/generations", async (route) => {
		const response = await route.fetch();
		const { generationId } = await response.json();
		const terminal = await page.request.get(`${route.request().url()}/${generationId}/events`);
		expect(await terminal.text()).toContain('"reason":"The provider request failed with HTTP 401."');
		await route.fulfill({ response });
	});
	await page.clock.install();
	await page.goto("/");
	await send(page, "Hello?");
	const failure = page.getByText("The provider request failed with HTTP 401.", { exact: true });
	await expect(failure).toBeVisible();
	await page.clock.fastForward(10_000);
	await page.clock.resume();
	await expect(failure).toHaveCount(1);
	await expect(story(page).getByText("Hello?", { exact: true })).toBeVisible();
	await page.getByRole("textbox", { name: "Message draft" }).fill("Still here.");
	await expect(page.getByRole("button", { name: "Generate Variant" })).toBeEnabled();
	await page.getByRole("button", { name: "Dismiss generation error" }).click();
	await page.reload();
	await expect(story(page).getByText("Hello?", { exact: true })).toBeVisible();
	await expect(failure).toHaveCount(0);
});

for (const outcome of ["applied", "stopped"] as const) {
	test(`a Generation already ${outcome} before acceptance settles without a failure toast`, async ({ page, llm }) => {
		await llm.chat({ chunks: ["A quiet answer."], hold: outcome === "stopped" });
		await page.route("**/api/conversations/*/generations", async (route) => {
			const response = await route.fetch();
			const { generationId } = await response.json();
			const generationUrl = `${route.request().url()}/${generationId}`;
			if (outcome === "stopped") {
				await expect.poll(async () => (await llm.log()).calls.length).toBe(1);
				expect((await page.request.post(`${generationUrl}/stop`, { data: {} })).ok()).toBe(true);
			}
			const terminal = await page.request.get(`${generationUrl}/events`);
			expect(await terminal.text()).toContain(`"outcome":"${outcome}"`);
			await route.fulfill({ response });
		});
		await page.goto("/");
		await send(page, "A quick question.");
		await expect(story(page).getByText("A quick question.", { exact: true })).toBeVisible();
		if (outcome === "applied") await expect(story(page).getByText("A quiet answer.", { exact: true })).toBeVisible();
		const composer = page.getByRole("textbox", { name: "Message draft" });
		await expect(composer).toHaveAttribute("contenteditable", "true");
		await composer.fill("Next question.");
		await expect(page.getByRole("button", { name: "Generate Variant" })).toBeEnabled();
		await expect(page.getByText("Generation failed", { exact: true })).toHaveCount(0);
	});
}

for (const layout of [
	{ name: "desktop", viewport: { width: 1440, height: 900 } },
	{ name: "narrow", viewport: { width: 390, height: 844 } },
]) {
	test.describe(layout.name, () => {
		test.use({ viewport: layout.viewport });

		test("Settings opens during Prompt Plan inspection and keeps the edited plan", async ({ page, llm }) => {
			await llm.chat({ chunks: ["Edited reply."] });
			await page.goto("/");
			const draft = page.getByRole("textbox", { name: "Message draft" });
			await expect(draft).toHaveAttribute("contenteditable", "true");
			await draft.fill("Original guidance.");
			await page.getByRole("button", { name: "Generate Variant" }).click();
			const preview = page.getByRole("complementary", { name: "Prompt Plan preview" });
			await preview.getByText(/^History ·/).click();
			await preview.getByRole("textbox").filter({ hasText: "Original guidance." }).fill("Rewritten guidance.");

			if (layout.name === "desktop")
				await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Settings" }).click();
			else await preview.getByRole("button", { name: "Open Settings" }).click();
			const inspection = page.getByRole("switch", { name: "Inspect Prompt Plan before generating" });
			await expect(inspection).toBeVisible();
			// The click also proves Settings layers above the Prompt Plan on narrow screens.
			await page
				.getByRole("complementary")
				.filter({ has: inspection })
				.getByRole("button", { name: layout.name === "desktop" ? "Close Settings" : "Back to Chat" })
				.click();
			await expect(inspection).toBeHidden();

			await preview.getByRole("button", { name: "Send exact plan" }).click();
			await expect(story(page).getByText("Edited reply.")).toBeVisible();
			const calls = (await llm.log()).calls.filter(isChatModelCall);
			expect(calls).toHaveLength(1);
			const messages = JSON.stringify(firstCall(calls, isChatModelCall).body.messages);
			expect(messages).toContain("Rewritten guidance.");
			expect(messages).not.toContain("Original guidance.");
		});
	});
}

// @approved
//  Providers cache a request's longest prefix they saw recently. Every Send
// must start with the previous request up to its newest human message, or the
// whole Chat is billed again at full input price.
test("each Send's request starts with the previous request up to its newest human message", async ({ page, llm }) => {
	const turns = [
		["I climb the stairs.", "The landing creaks."],
		["I knock twice.", "Nobody answers."],
		["I try the handle.", "It turns easily."],
		["I step inside.", "Dust hangs in the lamplight."],
	] as const;
	await llm.chat(...turns.map(([, reply]) => ({ chunks: [reply] })));
	await page.goto("/");
	for (const [sent, reply] of turns) {
		await send(page, sent);
		await expect(story(page).getByText(reply)).toBeVisible();
	}
	const requests = (await llm.log()).calls.filter(isChatModelCall).map(({ body }) => body.messages);
	expect(requests).toHaveLength(turns.length);
	for (const [index, [sent]] of turns.slice(0, -1).entries()) {
		const stable = requests[index]!.slice(0, requests[index]!.findLastIndex((message) => messageText(message).includes(sent)) + 1);
		expect(stable.length, `request ${index + 1} holds "${sent}" after the preset's opening blocks`).toBeGreaterThan(1);
		expect(requests[index + 1]!.slice(0, stable.length), `request ${index + 2} prefix`).toEqual(stable);
	}
});
