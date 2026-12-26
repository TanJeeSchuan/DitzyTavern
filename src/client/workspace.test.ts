import { describe, expect, test } from "bun:test";
import { resolveWorkspaceActiveChat, type ChatSummary } from "./workspace";

const chats: ChatSummary[] = [
	{ id: "1", title: "First Chat", revision: 1, updatedAt: "2024-01-01", cast: [], excerpt: "" },
	{ id: "2", title: "Imported Chat", revision: 1, updatedAt: "2024-02-01", cast: [], excerpt: "" },
	{ id: "3", title: "Latest Chat", revision: 1, updatedAt: "2024-03-01", cast: [], excerpt: "" },
];

describe("preferred Chat workspace loading", () => {
	test("a present preferred Chat is selected over the authoritative active Chat", () => {
		expect(resolveWorkspaceActiveChat(chats, "3", "2")?.id).toBe("2");
	});

	test("an absent preferred Chat falls back to the authoritative active Chat", () => {
		expect(resolveWorkspaceActiveChat(chats, "1", "999")?.id).toBe("1");
	});

	test("a load without a preference keeps the authoritative active Chat", () => {
		expect(resolveWorkspaceActiveChat(chats, "3")?.id).toBe("3");
	});
});
