import { expect, test } from "bun:test";
import { reviewSillyTavernPromptPreset } from "./sillytavern";

test("a missing World Info definition leaves the next enabled Lore position available", () => {
	const order = [
		{ identifier: "worldInfoBefore", enabled: true },
		{ identifier: "worldInfoAfter", enabled: true },
	];
	const preview = reviewSillyTavernPromptPreset({
		source: {
			prompts: [{ identifier: "worldInfoAfter", marker: true, content: "" }],
			prompt_order: [{ character_id: 100001, order }],
		},
	});
	expect(preview.native.slots).toEqual([{ reference: "lore", enabled: true, role: "system" }]);
	expect(preview.diagnostics.map(({ code }) => code)).toEqual(["missing-definition"]);
});
