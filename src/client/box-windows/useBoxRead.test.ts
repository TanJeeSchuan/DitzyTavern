import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { phoneRead } from "../../boxes/phone/contract";
import { conversationSummary, installFetch } from "../test-fixtures/conversation";
import { flushHook, renderHook } from "../test-fixtures/render-hook";
import { useBoxRead } from "./useBoxRead";

const phone = (human: string) => Response.json({ human, threads: [] });

test("a Box keeps the previous read as a placeholder without caching past revisions", async () => {
	const client = new QueryClient();
	let chat = conversationSummary();
	installFetch(async () => phone("A"));
	const read = await renderHook(() => useBoxRead(chat, "phone", phoneRead), client);
	await flushHook();

	const refresh = Promise.withResolvers<Response>();
	installFetch(() => refresh.promise);
	chat = conversationSummary({ revision: 8 });
	await read.rerender();
	await flushHook();
	expect(read.current.isPlaceholderData).toBe(true);
	expect(read.current.data?.human).toBe("A");
	expect(client.getQueryCache().findAll({ queryKey: ["phone"] })).toHaveLength(1);

	await read.act(async () => refresh.resolve(phone("B")));
	await flushHook();
	expect(read.current.data?.human).toBe("B");
	expect(read.current.isPlaceholderData).toBe(false);
});

test("a Box waiting for another Chat never shows the last Chat's read", async () => {
	let chat = conversationSummary();
	installFetch(async () => phone("A"));
	const read = await renderHook(() => useBoxRead(chat, "phone", phoneRead), new QueryClient());
	await flushHook();
	expect(read.current.data?.human).toBe("A");

	const late = Promise.withResolvers<Response>();
	installFetch(() => late.promise);
	chat = conversationSummary({ revision: 8 });
	await read.rerender();
	const next = Promise.withResolvers<Response>();
	installFetch(() => next.promise);
	chat = conversationSummary({ id: 2 });
	await read.rerender();
	expect(read.current.data).toBeUndefined();
	await read.act(async () => next.resolve(phone("B")));
	await flushHook();
	await read.act(async () => late.resolve(phone("C")));
	await flushHook();
	expect(read.current.data?.human).toBe("B");
});
