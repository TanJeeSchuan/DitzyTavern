import { conversationSummary, installFetch } from "../test-fixtures/conversation";
import { afterEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { ConversationPromptPreset } from "../../shared/contract/prompt-preset";
import { loadConversationPromptPreset } from "../conversation";
import { setPromptPresetBlockEnabled } from "../prompt-preset-library";
import { flushHook, renderHook } from "../test-fixtures/render-hook";
import { presetRecipeQuery, usePromptPresetEditor } from "./prompt-preset/usePromptPresetEditor";
import { useLorebookAttachments } from "./useLorebookAttachments";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

// A server whose one preset holds a Lore block that a toggle turns on or off.
const servePreset = (enabled: boolean) => {
	const preset = (): ConversationPromptPreset => ({
		id: 3,
		name: "Default",
		slots: [{ id: 9, reference: "lore", enabled, role: "system" }],
	});
	installFetch(async (input, init) => {
		const { pathname } = new URL(String(input), "http://localhost");
		if (pathname === "/api/conversations/1/prompt-preset") return Response.json(preset());
		if (pathname === "/api/prompt-presets/3/blocks/9/toggle") {
			({ enabled } = JSON.parse(String(init?.body)));
			return Response.json({ outcome: "applied" });
		}
		return Response.json({ outcome: "not-found" }, { status: 404 });
	});
};
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

test("enabling the Lore block from Lorebooks shows in a Prompt Presets panel opened again", async () => {
	servePreset(false);
	const client = newClient();
	const panelRead = () => client.fetchQuery(presetRecipeQuery(1, 7, undefined));
	expect((await panelRead())?.slots[0]?.enabled).toBe(false);
	const lorebooks = await renderHook(() => useLorebookAttachments(1), client);
	await flushHook();
	await lorebooks.act(async () => lorebooks.current.enableLoreSlot());
	await flushHook();
	expect(lorebooks.current.notice).toBe("Lore block enabled in the selected Prompt Preset.");
	expect((await panelRead())?.slots[0]?.enabled).toBe(true);
});

test("a block turned off in Prompt Presets reaches the preset read an open Box window's notice shows", async () => {
	servePreset(true);
	const client = newClient();
	const noticeRead = () =>
		client.fetchQuery({
			queryKey: ["conversation-preset", 1, 7],
			staleTime: Infinity,
			queryFn: ({ signal }) => loadConversationPromptPreset(1, signal),
		});
	const preset = await noticeRead();
	expect(preset?.slots[0]?.enabled).toBe(true);
	const editor = await renderHook(
		() =>
			usePromptPresetEditor({
				conversation: conversationSummary(),
				preset,
				presetId: undefined,
				recipePending: false,
				onConversationChange: () => {},
				onNotice: () => {},
			}),
		client,
	);
	await editor.act(() => editor.current.runRecipeOperation(() => setPromptPresetBlockEnabled(3, 9, false)));
	expect(editor.current.problem).toBeNull();
	expect((await noticeRead())?.slots[0]?.enabled).toBe(false);
});
