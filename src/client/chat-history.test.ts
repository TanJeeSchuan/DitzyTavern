import { historyPage, installFetch } from "./test-fixtures/conversation";
import { afterEach, expect, test } from "bun:test";
import { loadHistoryPage } from "./chat-history";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

test("passes cancellation to the history request", async () => {
	const controller = new AbortController();
	let signal: AbortSignal | null | undefined;
	installFetch(async (_input, init) => {
		signal = init?.signal;
		return Response.json(historyPage());
	});
	await loadHistoryPage(7, { page: 1 }, controller.signal);
	expect(signal).toBe(controller.signal);
});
