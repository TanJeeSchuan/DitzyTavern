import { describe, expect, test } from "bun:test";
import { formatImageReference } from "../../shared/image-reference";
import { captureLoreScanWindow } from "./scan";

const messages = [1, 2, 3, 4, 5].map((id) => ({ id, content: `Message ${id}` }));

describe("Lore Scan Window", () => {
	test("takes the most recent Messages up to the configured depth", () => {
		expect(captureLoreScanWindow({ messages, depth: 4 }).map((message) => message.id)).toEqual([2, 3, 4, 5]);
	});

	test("includes pending Send text in the same bounded window", () => {
		expect(captureLoreScanWindow({ messages, depth: 4, pendingHumanText: "Pending" })).toEqual([
			{ id: 3, content: "Message 3" },
			{ id: 4, content: "Message 4" },
			{ id: 5, content: "Message 5" },
			{ id: null, content: "Pending" },
		]);
	});

	test("does not scan when the configured depth is zero", () => {
		expect(captureLoreScanWindow({ messages, pendingHumanText: "Pending", depth: 0 })).toEqual([]);
	});

	test("reads Images only as Image Anchors, never their hash", () => {
		const hash = "e".repeat(64);
		const token = formatImageReference("the map", hash);
		const window = captureLoreScanWindow({ messages: [{ id: 1, content: `See ${token}.` }], depth: 2, pendingHumanText: `Then ${token}` });
		expect(window.map((message) => message.content)).toEqual(["See [Image: the map].", "Then [Image: the map]"]);
	});
});
