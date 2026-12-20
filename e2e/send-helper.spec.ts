import { test, expect, send, story } from "./fixtures";
import { firstCall, isChatModelCall } from "./protocol";

test("send types again when its first text never reaches the composer", async ({ page, llm }) => {
	await page.addInitScript(() =>
		document.addEventListener(
			"beforeinput",
			(event) => {
				event.preventDefault();
				event.stopImmediatePropagation();
			},
			{ capture: true, once: true },
		),
	);
	await llm.chat({ chunks: ["The bell answers."] });
	await page.goto("/");
	await send(page, "I ring the bell.");
	await expect(story(page).getByText("The bell answers.")).toBeVisible();
	const call = firstCall((await llm.log()).calls, isChatModelCall);
	expect(JSON.stringify(call.body.messages)).toContain("I ring the bell.");
});
