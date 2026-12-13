import { withDeadline } from "../../shared/test-fixtures/deadline";
import { historyVariant, historyMessage, historyPage, conversationSummary, installFetch } from "../test-fixtures/conversation";
import type { StoryState } from "../story";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, onlineManager } from "@tanstack/react-query";
import { flushHook, renderHook } from "../test-fixtures/render-hook";
import { createStoryOverlays, displayedVariantId, readStory, shownMessage } from "../story";
import type { ChatHistoryPage } from "../chat-history";
import type { ConversationSummary } from "../conversation";

const { useConversationSession } = await import("./useConversationSession");
const { useStoryMessageActions } = await import("./useStoryMessageActions");
const originalFetch = globalThis.fetch;
let originalDocument: PropertyDescriptor | undefined;
beforeEach(() => {
	originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
});
afterEach(() => {
	globalThis.fetch = originalFetch;
	onlineManager.setOnline(true);
	if (originalDocument === undefined) Reflect.deleteProperty(globalThis, "document");
	else Object.defineProperty(globalThis, "document", originalDocument);
});
const summary = (id = 1, revision = 5): ConversationSummary => conversationSummary({ id, revision, name: `Chat ${id}` });
const page = (id = 1, index = 1, revision = 5): ChatHistoryPage =>
	historyPage({
		conversationId: id,
		revision,
		name: `Chat ${id}`,
		cast: [],
		messages: Array.from({ length: 2 }, (_, i) =>
			historyMessage({
				id: id * 100 + 7 - index * 2 + i,
				position: 7 - index * 2 + i,
				authorRole: null,
				continuable: false,
				swipe: { eligible: false, reason: "conversation-not-playable" },
				author: null,
				variants: [historyVariant({ id: 1000 + i, content: "Before" })],
			}),
		),
		page: { index, totalMessages: 6, totalPages: 3, hasOlder: index < 3, hasNewer: index > 1 },
	});
type Request = { url: URL; init?: RequestInit };
async function harness(handler?: (request: Request) => Promise<Response>, strict = false) {
	const requests: Request[] = [];
	installFetch((input: RequestInfo | URL, init?: RequestInit) => {
		const request = { url: new URL(String(input)), init };
		requests.push(request);
		const id = Number(request.url.pathname.split("/")[3]);
		return handler?.(request) ?? Promise.resolve(Response.json(request.url.pathname.endsWith("history") ? page(id) : summary(id)));
	});
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
	const hook = await renderHook(
		() => {
			const session = useConversationSession({ initialChatId: "1" });
			const commands = useStoryMessageActions({
				signal: session.signal,
				story: session.story,
				dispatchStory: session.dispatchStory,
				setConversation: session.setConversation,
				waitForHistory: session.readSelectionHistory,
				queueSwipeScroll() {},
				canEnterPreview: true,
				onEnterPreview: (enter) => enter(),
			});
			return { ...session, ...commands };
		},
		client,
		strict,
	);
	Object.assign(window, {
		requestAnimationFrame: (callback: FrameRequestCallback) => {
			queueMicrotask(() => callback(0));
			return 0;
		},
		cancelAnimationFrame: () => {},
	});
	await flushHook();
	return {
		hook,
		client,
		requests,
		switchTo: async (id: number) => {
			await hook.act(async () => hook.current.selectChat(String(id)));
			await flushHook();
		},
	};
}

test("switching Conversation aborts both open reads and rejects their late response", async () => {
	const late = Promise.withResolvers<Response>();
	const h = await harness(({ url }) =>
		url.pathname.includes("/1") ? late.promise : Promise.resolve(Response.json(url.pathname.endsWith("history") ? page(2) : summary(2))),
	);
	const signals = h.requests.map(({ init }) => init?.signal);
	await h.switchTo(2);
	expect(signals).toHaveLength(2);
	expect(signals.every((signal) => signal?.aborted)).toBe(true);
	await h.hook.act(async () => late.resolve(Response.json(summary())));
	await flushHook();
	expect(h.hook.current.conversation?.id).toBe(2);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([205, 206]);
});

test("StrictMode, 21 summary readers, rerenders and reconnect issue one open pair and share writes", async () => {
	const { useConversationQuery } = await import("../conversation-query");
	let revision = 5;
	const h = await harness(
		({ url }) => Promise.resolve(Response.json(url.pathname.endsWith("history") ? page(1, 1, revision) : summary(1, revision))),
		true,
	);
	const readers = await renderHook(() => Array.from({ length: 21 }, () => useConversationQuery(1)), h.client, true);
	for (let i = 0; i < 5; i++) {
		await h.hook.rerender();
		await readers.rerender();
	}
	expect(h.requests).toHaveLength(2);
	revision = 6;
	await h.hook.act(async () => h.hook.current.setConversation({ ...summary(1, 6), name: "Saved" }));
	await h.hook.act(async () => {
		onlineManager.setOnline(false);
		onlineManager.setOnline(true);
	});
	await flushHook();
	expect(readers.current.map(({ data }) => data?.name)).toEqual(Array(21).fill("Saved"));
	const later = await renderHook(() => useConversationQuery(1), h.client);
	expect(later.current.data?.revision).toBe(6);
	expect(h.hook.current.activeChatTitle).toBe("Saved");
	expect(h.requests).toHaveLength(3);
});

for (const transition of ["unmount", "A to B to A"] as const)
	test(`a command settling after ${transition} cannot resurrect its Conversation owner`, async () => {
		const { runConversationCommand } = await import("../conversation-command-runner");
		const late = Promise.withResolvers<Response>();
		const h = await harness(({ url, init }) => {
			const id = Number(url.pathname.split("/")[3]);
			return init?.method === "POST"
				? late.promise
				: Promise.resolve(Response.json(url.pathname.endsWith("history") ? page(id) : summary(id)));
		});
		const adopted = h.hook.current.setConversation;
		let command: Promise<boolean> = Promise.resolve(true);
		await h.hook.act(async () => {
			command = runConversationCommand(
				{ conversationId: 1, revision: () => 5, onConversationChange: adopted, setNotice() {} },
				{ type: "rename-conversation", name: "Late" },
			);
		});
		if (transition === "unmount") await h.hook.unmount();
		else {
			await h.switchTo(2);
			await h.switchTo(1);
		}
		await h.hook.act(async () => {
			late.resolve(Response.json({ outcome: "applied", conversation: { ...summary(1, 6), name: "Late" } }));
			await command;
		});
		await flushHook();
		const { useConversationQuery } = await import("../conversation-query");
		const reader = await renderHook(() => useConversationQuery(1), h.client);
		expect(reader.current.data?.name).toBe("Chat 1");
		if (transition !== "unmount") expect(h.hook.current.conversation?.revision).toBe(5);
	});

test("commands use the current revision and a 409 publishes authority to every reader", async () => {
	const { runConversationCommand } = await import("../conversation-command-runner");
	const { useConversationQuery } = await import("../conversation-query");
	const h = await harness(({ url, init }) =>
		Promise.resolve(
			init?.method === "POST"
				? Response.json(
						{ outcome: "conflict", reason: "stale-revision", expectedRevision: 7, actualRevision: 9, current: summary(1, 9) },
						{ status: 409 },
					)
				: Response.json(url.pathname.endsWith("history") ? page() : summary()),
		),
	);
	const reader = await renderHook(() => useConversationQuery(1), h.client);
	await h.hook.act(async () => h.hook.current.setConversation(summary(1, 7)));
	await flushHook();
	const notices: string[] = [];
	await h.hook.act(async () =>
		runConversationCommand(
			{
				conversationId: 1,
				revision: () => h.hook.current.conversation?.revision ?? null,
				onConversationChange: h.hook.current.setConversation,
				setNotice: (notice) => notices.push(notice),
			},
			{ type: "rename-conversation", name: "Local" },
		),
	);
	await flushHook();
	expect(JSON.parse(String(h.requests.find(({ init }) => init?.method === "POST")?.init?.body))).toMatchObject({ expectedRevision: 7 });
	expect(h.hook.current.conversation?.revision).toBe(9);
	expect(reader.current.data?.revision).toBe(9);
	expect(notices).toEqual(["The Conversation changed elsewhere; the current Cast was loaded."]);
});

test("a late refresh cannot roll back a newer write or its history", async () => {
	const late = Promise.withResolvers<Response>();
	let historyReads = 0;
	const h = await harness(({ url }) => {
		if (!url.pathname.endsWith("history")) return Promise.resolve(Response.json(summary()));
		if (++historyReads === 1) return Promise.resolve(Response.json(page()));
		return late.promise.then((response) => response.clone());
	});
	let refresh: Promise<ConversationSummary | null> = Promise.resolve(null);
	await h.hook.act(async () => {
		refresh = h.hook.current.refreshStory(1).catch(() => null);
	});
	await flushHook();
	await h.hook.act(async () => h.hook.current.setConversation(summary(1, 8)));
	await h.hook.act(async () => {
		late.resolve(Response.json(page(1, 1, 5)));
		await refresh;
	});
	await flushHook();
	expect(h.hook.current.conversation?.revision).toBe(8);
	expect(readyStory(h.hook.current.story).revision).toBe(5);
});

test("a newer source position aborts the old window and never scrolls to its late result", async () => {
	const late = Promise.withResolvers<Response>();
	const h = await harness(({ url }) =>
		Promise.resolve(
			url.pathname.endsWith("history")
				? url.searchParams.get("aroundMessageId") === "101"
					? late.promise
					: Response.json(page(1, url.searchParams.has("aroundMessageId") ? 2 : 1))
				: Response.json(summary()),
		),
	);
	const scrolls: string[] = [];
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { querySelector: (selector: string) => ({ scrollIntoView: () => scrolls.push(selector) }) },
	});
	let older: Promise<void> = Promise.resolve();
	await h.hook.act(async () => {
		older = h.hook.current.navigateToSourceMessage(101);
	});
	await flushHook();
	const oldSignal = h.requests.at(-1)?.init?.signal;
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(103));
	expect(oldSignal?.aborted).toBe(true);
	await h.hook.act(async () => {
		late.resolve(Response.json(page(1, 3)));
		await older;
	});
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104]);
	expect(scrolls).toEqual(['[data-message-id="103"]']);
});

test("a source request can open before the first transcript page arrives", async () => {
	const first = Promise.withResolvers<Response>();
	try {
		const h = await harness(async ({ url }) => {
			if (!url.pathname.endsWith("history")) return Response.json(summary());
			return url.searchParams.has("aroundMessageId")
				? Response.json(page(1, 3))
				: withDeadline(first.promise, "the initial history page", 1_000);
		});
		const scrolls: string[] = [];
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { querySelector: (selector: string) => ({ scrollIntoView: () => scrolls.push(selector) }) },
		});
		let jump = Promise.resolve();
		await h.hook.act(async () => {
			jump = h.hook.current.navigateToSourceMessage(101);
		});
		await h.hook.act(async () => {
			first.resolve(Response.json(page()));
			await withDeadline(jump, "the source jump", 1_000);
		});
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102]);
		expect(scrolls).toEqual(['[data-message-id="101"]']);
	} finally {
		first.resolve(Response.json(page()));
	}
});

test("source navigation checks the committed window before React renders it", async () => {
	const h = await harness(async ({ url }) => {
		if (!url.pathname.endsWith("history")) return Response.json(summary());
		return Response.json(page(1, url.searchParams.get("aroundMessageId") === "101" ? 3 : 1));
	});
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	let second: Promise<void> | undefined;
	const unsubscribe = h.client.getQueryCache().subscribe((event) => {
		if (second !== undefined || event.type !== "updated" || event.action.type !== "success" || event.query.queryKey[0] !== "history-window")
			return;
		second = h.hook.current.navigateToSourceMessage(105);
	});
	try {
		await h.hook.act(async () => {
			await h.hook.current.navigateToSourceMessage(101);
			await second;
		});
	} finally {
		unsubscribe();
	}
	await flushHook();
	expect(
		h.requests.filter(({ url }) => url.searchParams.has("aroundMessageId")).map(({ url }) => url.searchParams.get("aroundMessageId")),
	).toEqual(["101", "105"]);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
});

test("a newer source request retires the initial source's pending scroll", async () => {
	const h = await harness(async ({ url }) => {
		const id = Number(url.pathname.split("/")[3]);
		return Response.json(url.pathname.endsWith("history") ? page(id, url.searchParams.has("aroundMessageId") ? 3 : 1) : summary(id));
	});
	const scrolls: string[] = [];
	const frames: FrameRequestCallback[] = [];
	const frame = async () =>
		h.hook.act(async () => {
			for (const callback of frames.splice(0)) callback(0);
		});
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { querySelector: (selector: string) => ({ scrollIntoView: () => scrolls.push(selector) }) },
	});
	Object.assign(window, { requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback) });
	try {
		await h.hook.act(async () => h.hook.current.selectChat("2", 201));
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([201, 202]);
		let jump = Promise.resolve();
		await h.hook.act(async () => {
			jump = h.hook.current.navigateToSourceMessage(202);
		});
		for (let i = 0; i < 4; i++) await frame();
		await withDeadline(jump, "the newer source scroll", 1_000);
		expect(scrolls).toEqual(['[data-message-id="202"]']);
	} finally {
		for (let i = 0; i < 4 && frames.length > 0; i++) await frame();
	}
});

test("a failed source jump leaves the current transcript readable", async () => {
	const h = await harness(({ url }) =>
		Promise.resolve(
			url.searchParams.has("aroundMessageId")
				? Response.json({ error: "Server bug" }, { status: 500 })
				: Response.json(url.pathname.endsWith("history") ? page() : summary()),
		),
	);
	await h.hook.act(async () => {
		await expect(h.hook.current.navigateToSourceMessage(101)).rejects.toBeInstanceOf(Error);
	});
	await flushHook();
	expect(h.hook.current.story.status).toBe("ready");
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
});

test("a failed off-window jump leaves the applied write's history refresh running", async () => {
	const fresh = Promise.withResolvers<Response>();
	let written = false;
	try {
		const h = await harness(async ({ url }) => {
			if (url.searchParams.has("aroundMessageId")) return Response.json({ error: "Server bug" }, { status: 500 });
			if (!url.pathname.endsWith("history")) return Response.json(summary());
			return written
				? withDeadline(fresh.promise, "the applied history refresh", 1_000).then((response) => response.clone())
				: Response.json(page());
		});
		written = true;
		await h.hook.act(async () => h.hook.current.setConversation(summary(1, 6)));
		await flushHook();
		await h.hook.act(async () => {
			await expect(h.hook.current.navigateToSourceMessage(101)).rejects.toBeInstanceOf(Error);
		});
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
		await h.hook.act(async () => fresh.resolve(Response.json(page(1, 1, 6))));
		await flushHook();
		expect(readyStory(h.hook.current.story).revision).toBe(6);
	} finally {
		fresh.resolve(Response.json(page(1, 1, 6)));
	}
});

test("a failed source jump leaves an earlier source read eligible to commit", async () => {
	const earlier = Promise.withResolvers<Response>();
	try {
		const h = await harness(async ({ url }) => {
			if (!url.pathname.endsWith("history")) return Response.json(summary());
			const source = url.searchParams.get("aroundMessageId");
			if (source === "101") return withDeadline(earlier.promise, "the earlier source page", 1_000);
			if (source === "103") return Response.json({ error: "Server bug" }, { status: 500 });
			return Response.json(page());
		});
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		let jump = Promise.resolve();
		await h.hook.act(async () => {
			jump = h.hook.current.navigateToSourceMessage(101);
		});
		await h.hook.act(async () => h.hook.current.navigateToSourceMessage(103).catch(() => undefined));
		await flushHook();
		expect(readyStory(h.hook.current.story).historyFailed).toBe(true);
		await h.hook.act(async () => {
			earlier.resolve(Response.json(page(1, 3)));
			await withDeadline(jump, "the earlier source jump", 1_000);
		});
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102]);
	} finally {
		earlier.resolve(Response.json(page(1, 3)));
	}
});

test("a write-triggered refresh retries a stale page and shows the applied revision", async () => {
	let historyReads = 0;
	const h = await harness(async ({ url }) =>
		Response.json(url.pathname.endsWith("history") ? page(1, 1, ++historyReads > 2 ? 6 : 5) : summary()),
	);
	await h.hook.act(async () => h.hook.current.setConversation(summary(1, 6)));
	await flushHook();
	expect(readyStory(h.hook.current.story).revision).toBe(6);
});

test("a write during refresh completion gets its own current transcript", async () => {
	let revision = 5;
	const h = await harness(async ({ url }) => Response.json(url.pathname.endsWith("history") ? page(1, 1, revision) : summary(1, revision)));
	const unsubscribe = h.client.getQueryCache().subscribe((event) => {
		if (revision !== 5 || event.type !== "updated" || event.action.type !== "success" || event.query.queryKey[0] !== "history-window")
			return;
		revision = 6;
		h.hook.current.setConversation(summary(1, revision));
	});
	try {
		await h.hook.act(async () => h.hook.current.refreshStory(1));
		await flushHook();
		expect(h.hook.current.conversation?.revision).toBe(6);
		expect(readyStory(h.hook.current.story).revision).toBe(6);
	} finally {
		unsubscribe();
	}
});

for (const initial of [false, true])
	test(`an accepted write recovers a failed joined ${initial ? "initial history read" : "history refresh"}`, async () => {
		let revision = 5;
		let historyReads = 0;
		const reading = Promise.withResolvers<void>();
		const failed = Promise.withResolvers<Response>();
		const heldRead = initial ? 1 : 2;
		try {
			const h = await harness(async ({ url }) => {
				if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
				if (++historyReads === heldRead) {
					reading.resolve();
					return withDeadline(failed.promise, "failure of the joined history read", 1_000);
				}
				return Response.json(page(1, 1, revision));
			});
			let refresh: Promise<unknown> | undefined;
			if (!initial) {
				await h.hook.act(async () => {
					refresh = h.hook.current.refreshStory(1).catch(() => null);
				});
			}
			await withDeadline(reading.promise, "the joined history read", 1_000);
			expect(h.hook.current.conversation?.revision).toBe(5);
			await h.hook.act(async () => h.hook.current.setConversation(summary(1, ++revision)));
			expect(historyReads).toBe(heldRead);
			await h.hook.act(async () => {
				failed.resolve(Response.json({ error: "Temporary failure" }, { status: 500 }));
				await withDeadline(Promise.resolve(refresh), "the failed refresh", 1_000);
			});
			await flushHook();

			expect(h.hook.current.conversation?.revision).toBe(6);
			expect(readyStory(h.hook.current.story).revision).toBe(6);
			expect(readyStory(h.hook.current.story).historyFailed).toBe(false);
			expect(historyReads).toBe(heldRead + 1);
		} finally {
			failed.resolve(Response.json({ error: "Temporary failure" }, { status: 500 }));
		}
	});

test("a source jump cannot replace the displayed window with an older revision", async () => {
	let summaryReads = 0;
	const h = await harness(async ({ url }) =>
		Response.json(
			url.pathname.endsWith("history")
				? url.searchParams.has("aroundMessageId")
					? page(1, 3, 5)
					: page(1, 1, 6)
				: summary(1, ++summaryReads === 1 ? 5 : 6),
		),
	);
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	expect(readyStory(h.hook.current.story).revision).toBe(6);
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101).catch(() => undefined));
	await flushHook();
	expect(readyStory(h.hook.current.story).revision).toBe(6);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	expect(readyStory(h.hook.current.story).historyFailed).toBe(true);
});

test("Delete uses the displayed history revision after a source jump", async () => {
	let revision = 5;
	const refreshed = Promise.withResolvers<Response>();
	try {
		const h = await harness(async ({ url, init }) => {
			if (init?.method === "POST") return Response.json({ outcome: "invalid", reason: "Test command" }, { status: 422 });
			if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
			if (url.searchParams.has("aroundMessageId")) {
				if (revision === 7) return withDeadline(refreshed.promise, "the refreshed source page", 1_000);
				revision = 6;
				return Response.json(page(1, 3, 6));
			}
			return Response.json(page());
		});
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
		await flushHook();
		revision = 7;
		await h.hook.act(async () => h.hook.current.setConversation(summary(1, 7)));
		await flushHook();
		expect(h.hook.current.conversation?.revision).toBe(7);
		expect(readyStory(h.hook.current.story).revision).toBe(6);
		await h.hook.act(async () => h.hook.current.deleteStoryMessage(101, 6));
		const command = h.requests.find(({ init }) => init?.method === "POST");
		expect(JSON.parse(String(command?.init?.body))).toMatchObject({
			expectedRevision: 6,
			action: { type: "delete-message", messageId: 101 },
		});
		await h.hook.act(async () => refreshed.resolve(Response.json(page(1, 3, 7))));
		await flushHook();
	} finally {
		refreshed.resolve(Response.json(page(1, 3, 7)));
	}
});

test("a history refresh that returns 404 reports failure and keeps the loaded transcript", async () => {
	let missing = false;
	const h = await harness(async ({ url }) => {
		if (!url.pathname.endsWith("history")) return Response.json(summary());
		return missing ? Response.json({ outcome: "not-found" }, { status: 404 }) : Response.json(page());
	});
	missing = true;
	await h.hook.act(async () => h.hook.current.refreshStory(1).catch(() => null));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	expect(readyStory(h.hook.current.story).historyFailed).toBe(true);
});

test("paging follows the current edge and deduplicates rapid calls independently of window size", async () => {
	const h = await harness(({ url }) => {
		const around = Number(url.searchParams.get("aroundMessageId"));
		const index = Number(url.searchParams.get("page")) || (around === 103 ? 2 : 1);
		return Promise.resolve(Response.json(url.pathname.endsWith("history") ? page(1, index) : summary()));
	});
	const first = h.hook.current.story.messages[0];
	let paging: Promise<void>[] = [];
	await h.hook.act(async () => {
		paging = [h.hook.current.loadMoreHistory(), h.hook.current.loadMoreHistory()];
		await Promise.all(paging);
	});
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104, 105, 106]);
	expect(h.requests).toHaveLength(3);
	expect(h.hook.current.story.messages[2]).toBe(first);
	await h.hook.act(async () => h.hook.current.loadMoreHistory());
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102, 103, 104, 105, 106]);
	expect(h.requests).toHaveLength(4);
	for (let i = 0; i < 5; i++) await h.hook.rerender();
	expect(h.requests).toHaveLength(4);
});

test("newer paging extends a detached window and generation refresh retains that complete window", async () => {
	let refreshing = false;
	const h = await harness(({ url }) => {
		const around = Number(url.searchParams.get("aroundMessageId"));
		const index = Number(url.searchParams.get("page")) || (around <= 102 ? 3 : around <= 104 ? 2 : 1);
		return Promise.resolve(
			Response.json(url.pathname.endsWith("history") ? page(1, index, refreshing ? 6 : 5) : summary(1, refreshing ? 6 : 5)),
		);
	});
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
	await h.hook.act(async () => h.hook.current.loadMoreHistory("newer"));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102, 103, 104]);
	expect(readyStory(h.hook.current.story).page.hasNewer).toBe(true);
	refreshing = true;
	const before = h.requests.length;
	await h.hook.act(async () => h.hook.current.refreshStory(1));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102, 103, 104]);
	expect(readyStory(h.hook.current.story).page.hasNewer).toBe(true);
	expect(readyStory(h.hook.current.story).revision).toBe(6);
	expect(h.requests.slice(before).map(({ url }) => url.search)).toEqual(["", "?aroundMessageId=101", "?page=2"]);
	await h.hook.act(async () => h.hook.current.loadMoreHistory("newer"));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102, 103, 104, 105, 106]);
	expect(readyStory(h.hook.current.story).page.hasNewer).toBe(false);
});

for (const loadedLatest of [false, true])
	test(`a refresh keeps the source ${loadedLatest ? "and latest edge" : "in a detached window"} when an append shifts pages`, async () => {
		let appended = false;
		const h = await harness(async ({ url }) => {
			const revision = appended ? 6 : 5;
			if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
			const index = Number(url.searchParams.get("page")) || (url.searchParams.has("aroundMessageId") ? (appended ? 4 : 3) : 1);
			const history = page(1, index, revision);
			if (appended) {
				history.page = { ...history.page, totalMessages: 7, totalPages: 4, hasOlder: index < 4 };
				history.messages = Array.from({ length: index === 4 ? 1 : 2 }, (_, offset) => {
					const position = index === 4 ? 1 : 8 - index * 2 + offset;
					return historyMessage({ id: 100 + position, position });
				});
			}
			return Response.json(history);
		});
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
		await h.hook.act(async () => h.hook.current.loadMoreHistory("newer"));
		if (loadedLatest) await h.hook.act(async () => h.hook.current.loadMoreHistory("newer"));
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual(loadedLatest ? [101, 102, 103, 104, 105, 106] : [101, 102, 103, 104]);

		appended = true;
		await h.hook.act(async () => h.hook.current.refreshStory(1));
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual(loadedLatest ? [101, 102, 103, 104, 105, 106, 107] : [101, 102, 103]);
		expect(readyStory(h.hook.current.story).page.hasNewer).toBe(!loadedLatest);
	});

test("newer paging preserves the anchor for deleted-source recovery", async () => {
	let deleted = false;
	const h = await harness(async ({ url }) => {
		const revision = deleted ? 6 : 5;
		if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
		if (url.searchParams.has("aroundMessageId"))
			return deleted ? Response.json({ outcome: "not-found" }, { status: 404 }) : Response.json(page(1, 3));
		const history = page(1, Number(url.searchParams.get("page")) || 1, revision);
		if (deleted) history.messages = history.messages.filter(({ id }) => id !== 101);
		return Response.json(history);
	});
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
	await h.hook.act(async () => h.hook.current.loadMoreHistory("newer"));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102, 103, 104]);
	deleted = true;
	await h.hook.act(async () => h.hook.current.refreshStory(1));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
});

test("a reload discards the local Preview even when React Query still has history", async () => {
	const history = page();
	history.messages[0]?.variants.push(historyVariant({ id: 1099, position: 2, selected: false }));
	const h = await harness(({ url }) => Promise.resolve(Response.json(url.pathname.endsWith("history") ? history : summary())));
	const message = h.hook.current.story.messages[0]!;
	await h.hook.act(async () => h.hook.current.selectSwipe(message.id, 1099));
	expect(displayedVariantId(h.hook.current.story, message)).toBe(1099);
	expect(h.requests.some(({ init }) => init?.method === "POST")).toBe(false);

	await h.hook.unmount();
	const reopened = await renderHook(() => useConversationSession({ initialChatId: "1" }), h.client);
	await flushHook();
	const reopenedStory = reopened.current.story;
	expect(displayedVariantId(reopenedStory, reopenedStory.messages[0]!)).toBe(1000);
	expect(reopenedStory.preview).toBeNull();
});

test("source navigation retires a refresh without cancelling its shared Summary read", async () => {
	const late = Promise.withResolvers<Response>();
	let summaries = 0;
	const h = await harness(({ url }) =>
		url.pathname.endsWith("history")
			? Promise.resolve(Response.json(page(1, url.searchParams.has("aroundMessageId") ? 3 : 1)))
			: ++summaries === 1
				? Promise.resolve(Response.json(summary()))
				: late.promise,
	);
	let refresh: Promise<unknown> = Promise.resolve();
	await h.hook.act(async () => {
		refresh = h.hook.current.refreshStory(1).catch(() => null);
	});
	await flushHook();
	const refreshSignal = h.requests.at(-1)?.init?.signal;
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
	expect(refreshSignal?.aborted).toBe(false);
	const count = h.requests.length;
	await h.hook.act(async () => {
		late.resolve(Response.json(summary()));
		await refresh;
	});
	await flushHook();
	expect(h.requests).toHaveLength(count);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102]);
});

test("a source jump supersedes paging without allowing the old completion to extend its window", async () => {
	const late = Promise.withResolvers<Response>();
	const h = await harness(({ url }) =>
		url.searchParams.get("page") === "2"
			? late.promise
			: Promise.resolve(
					Response.json(url.pathname.endsWith("history") ? page(1, url.searchParams.has("aroundMessageId") ? 3 : 1) : summary()),
				),
	);
	let paging: Promise<void> = Promise.resolve();
	await h.hook.act(async () => {
		paging = h.hook.current.loadMoreHistory();
	});
	const signal = h.requests.at(-1)?.init?.signal;
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
	expect(signal?.aborted).toBe(true);
	await h.hook.act(async () => {
		late.resolve(Response.json(page(1, 2)));
		await paging;
	});
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102]);
	expect(h.hook.current.story.status).toBe("ready");
});

test("a Conversation write supersedes a pending older page at the latest anchor", async () => {
	const late = Promise.withResolvers<Response>();
	const fresh = Promise.withResolvers<Response>();
	let written = false;
	try {
		const h = await harness(async ({ url }) => {
			if (!url.pathname.endsWith("history")) return Response.json(summary());
			if (url.searchParams.get("page") === "2") return withDeadline(late.promise, "the pending older page", 1_000);
			return written
				? withDeadline(fresh.promise, "the refreshed latest page", 1_000).then((response) => response.clone())
				: Response.json(page());
		});
		let paging = Promise.resolve();
		await h.hook.act(async () => {
			paging = h.hook.current.loadMoreHistory();
		});
		const pending = h.requests.at(-1);
		expect(pending?.url.search).toBe("?page=2");
		written = true;
		await h.hook.act(async () => h.hook.current.setConversation(summary(1, 6)));
		await h.hook.act(async () => late.resolve(Response.json(page(1, 2))));
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
		await h.hook.act(async () => {
			fresh.resolve(Response.json(page(1, 1, 6)));
			await withDeadline(paging, "superseded paging", 1_000);
		});
		await flushHook();
		expect(readyStory(h.hook.current.story).revision).toBe(6);
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	} finally {
		late.resolve(Response.json(page(1, 2)));
		fresh.resolve(Response.json(page(1, 1, 6)));
	}
});

test("jumping to a visible Message preserves the history refresh from an applied write", async () => {
	const fresh = Promise.withResolvers<Response>();
	let written = false;
	try {
		const h = await harness(async ({ url }) => {
			if (!url.pathname.endsWith("history")) return Response.json(summary());
			return written ? withDeadline(fresh.promise, "the applied edit history", 1_000) : Response.json(page());
		});
		written = true;
		await h.hook.act(async () => h.hook.current.setConversation(summary(1, 6)));
		await flushHook();
		expect(h.hook.current.conversation?.revision).toBe(6);
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		await h.hook.act(async () => h.hook.current.navigateToSourceMessage(105));
		const updated = page(1, 1, 6);
		updated.messages[0]!.variants[0]!.content = "Applied edit";
		await h.hook.act(async () => fresh.resolve(Response.json(updated)));
		await flushHook();
		expect(readyStory(h.hook.current.story).revision).toBe(6);
		expect(h.hook.current.story.messages[0]?.swipes[0]?.content).toBe("Applied edit");
	} finally {
		fresh.resolve(Response.json(page(1, 1, 6)));
	}
});

test("refresh retries a history page older than the Conversation revision", async () => {
	let historyReads = 0;
	const h = await harness(async ({ url }) =>
		Response.json(url.pathname.endsWith("history") ? page(1, 1, [6, 5, 7][historyReads++] ?? 7) : summary(1, historyReads >= 3 ? 7 : 6)),
	);
	await h.hook.act(async () => h.hook.current.refreshStory(1));
	await flushHook();
	expect(readyStory(h.hook.current.story).revision).toBe(7);
});

test("refresh restarts from the first page when the revision changes mid-window", async () => {
	let refreshing = false;
	let revision = 5;
	const h = await harness(async ({ url }) => {
		if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
		const index = Number(url.searchParams.get("page"));
		if (refreshing && index === 2) revision = 6;
		const result = page(1, index, revision);
		result.messages[0]!.variants[0]!.content = `Revision ${revision}`;
		return Response.json(result);
	});
	await h.hook.act(async () => h.hook.current.loadMoreHistory());
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104, 105, 106]);
	refreshing = true;
	await h.hook.act(async () => h.hook.current.refreshStory(1));
	await flushHook();
	expect(readyStory(h.hook.current.story).revision).toBe(6);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104, 105, 106]);
	expect(h.hook.current.story.messages.filter(({ id }) => id === 103 || id === 105).map((message) => message.swipes[0]?.content)).toEqual([
		"Revision 6",
		"Revision 6",
	]);
});

for (const direction of ["older", "newer"] as const) {
	test(`a late ${direction} page from another revision cannot extend the current window`, async () => {
		const adjacent = direction === "older" ? 3 : 1;
		const late = Promise.withResolvers<Response>();
		const fresh = Promise.withResolvers<Response>();
		let holdPage = false;
		let revision = 5;
		try {
			const h = await harness(({ url }) => {
				if (!url.pathname.endsWith("history")) return Promise.resolve(Response.json(summary(1, revision)));
				if (url.searchParams.has("aroundMessageId"))
					return revision === 5
						? Promise.resolve(Response.json(page(1, 2)))
						: withDeadline(fresh.promise, "the refreshed source page", 1_000);
				const index = Number(url.searchParams.get("page"));
				return holdPage && index === adjacent
					? withDeadline(late.promise, "the adjacent history page", 1_000)
					: Promise.resolve(Response.json(page(1, index, revision)));
			});
			Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
			await h.hook.act(async () => h.hook.current.navigateToSourceMessage(103));
			holdPage = true;
			let paging = Promise.resolve();
			await h.hook.act(async () => {
				paging = h.hook.current.loadMoreHistory(direction);
			});
			expect(h.requests.at(-1)?.url.search).toBe(`?page=${adjacent}`);

			revision = 6;
			holdPage = false;
			await h.hook.act(async () => late.resolve(Response.json(page(1, adjacent, 6))));
			await flushHook();
			expect(h.requests.at(-1)?.url.search).toBe("?aroundMessageId=103");
			expect(readyStory(h.hook.current.story).revision).toBe(5);
			expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104]);

			await h.hook.act(async () => {
				fresh.resolve(Response.json(page(1, 2, 6)));
				await withDeadline(paging, "paging after the refresh", 1_000);
			});
			await flushHook();
			expect(readyStory(h.hook.current.story).revision).toBe(6);
			expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104]);

			await h.hook.act(async () => h.hook.current.loadMoreHistory(direction));
			await flushHook();
			expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual(
				direction === "older" ? [101, 102, 103, 104] : [103, 104, 105, 106],
			);
		} finally {
			fresh.resolve(Response.json(page(1, 2, 6)));
			late.resolve(Response.json(page(1, adjacent, 6)));
		}
	});
}

test("a Conversation switch during the render wait suppresses the old jump's scroll", async () => {
	const h = await harness();
	const frames: FrameRequestCallback[] = [];
	Object.assign(window, {
		requestAnimationFrame: (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		},
	});
	const scrolls: string[] = [];
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { querySelector: (selector: string) => ({ scrollIntoView: () => scrolls.push(selector) }) },
	});
	let navigation: Promise<void> = Promise.resolve();
	await h.hook.act(async () => {
		navigation = h.hook.current.navigateToSourceMessage(105);
	});
	await h.switchTo(2);
	await h.hook.act(async () => {
		frames.shift()?.(0);
		frames.shift()?.(0);
		await navigation;
	});
	expect(scrolls).toEqual([]);
	expect(readyStory(h.hook.current.story).conversationId).toBe(2);
});

test("jump to latest replaces a detached window and ensureLatest reads newly published authority immediately", async () => {
	const h = await harness(({ url }) =>
		Promise.resolve(Response.json(url.pathname.endsWith("history") ? page(1, url.searchParams.has("aroundMessageId") ? 3 : 1) : summary())),
	);
	const scrolls: number[] = [];
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			querySelector: (selector: string) =>
				selector === ".story-scroll" ? { scrollHeight: 99, scrollTo: ({ top }: { top: number }) => scrolls.push(top) } : null,
		},
	});
	const ensureLatest = h.hook.current.ensureLatest;
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
	await h.hook.act(async () => {
		expect((await ensureLatest())?.revision).toBe(5);
	});
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	expect(scrolls).toEqual([99]);
	await h.hook.act(async () => {
		h.hook.current.setConversation(summary(1, 8));
		expect((await h.hook.current.ensureLatest())?.revision).toBe(8);
	});
});

test.each([500, 404])("jump to latest reports a %i and keeps the detached transcript", async (status) => {
	let unavailable = false;
	const h = await harness(async ({ url }) => {
		if (!url.pathname.endsWith("history")) return Response.json(summary());
		if (url.searchParams.has("aroundMessageId")) return Response.json(page(1, 3));
		return unavailable
			? Response.json(status === 404 ? { outcome: "not-found" } : { error: "Server bug" }, { status })
			: Response.json(page());
	});
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
	unavailable = true;
	await h.hook.act(async () => {
		await expect(h.hook.current.jumpToLatest()).rejects.toBeInstanceOf(Error);
	});
	expect(readyStory(h.hook.current.story).historyFailed).toBe(true);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102]);

	unavailable = false;
	await h.hook.act(async () => h.hook.current.jumpToLatest());
	expect(readyStory(h.hook.current.story).historyFailed).toBe(false);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
});

test("an old Stop mutation cannot settle a newer Stop after A to B to A", async () => {
	const { useGenerationController } = await import("./useGenerationController");
	const responses = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
	let stops = 0;
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	installFetch((input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).endsWith("/stop")) return responses[stops++]!.promise;
		return new Promise<Response>((_, reject) =>
			init?.signal?.addEventListener("abort", () => reject(new Error("Detached")), { once: true }),
		);
	});
	const activeGenerations = [{ generationId: 7, messageId: 105, variantId: 1005, startedAt: "2026-01-01T00:00:00.000Z" }];
	let conversation = { ...summary(), activeGenerations };
	const activeChatIdRef = { current: "1" };
	const dispatchStory = () => {};
	let visit = new AbortController();
	const reselect = () => {
		visit.abort();
		visit = new AbortController();
	};
	const hook = await renderHook(
		() =>
			useGenerationController({
				signal: visit.signal,
				conversation,
				story: readStory({
					overlays: createStoryOverlays(),
					window: null,
					conversationId: conversation.id,
					historyFailed: false,
					loadingMore: false,
				}),
				dispatchStory,
				activeChatIdRef,
				refreshStory: async () => conversation,
				ensureLatest: async () => conversation,
				beforeInspect: (inspect) => inspect(),
				inspectPromptPlanBeforeGenerating: false,
			}),
		client,
	);
	let older: Promise<void> = Promise.resolve();
	await hook.act(async () => {
		older = hook.current.cancelGeneration();
	});
	await hook.act(async () => {
		hook.current.conversationSwitched();
		reselect();
		conversation = { ...conversation, id: 2, activeGenerations: [] };
		activeChatIdRef.current = "2";
	});
	await hook.rerender();
	await hook.act(async () => {
		hook.current.conversationSwitched();
		reselect();
		conversation = { ...conversation, id: 1, activeGenerations };
		activeChatIdRef.current = "1";
	});
	await hook.rerender();
	let newer: Promise<void> = Promise.resolve();
	await hook.act(async () => {
		newer = hook.current.cancelGeneration();
	});
	expect(stops).toBe(2);
	expect(hook.current.stopPending).toBe(true);
	await hook.act(async () => {
		responses[0]!.resolve(Response.json({ outcome: "stopped", generationId: 7 }));
		await older;
	});
	expect(hook.current.stopPending).toBe(true);
	await hook.act(async () => {
		responses[1]!.resolve(Response.json({ outcome: "stopped", generationId: 7 }));
		await newer;
	});
	expect(hook.current.stopPending).toBe(false);
	await hook.unmount();
	client.clear();
});

test("after a Stop settles, the next Stop targets the Generation still running", async () => {
	const { useGenerationController } = await import("./useGenerationController");
	const { conversationKey, useConversationQuery } = await import("../conversation-query");
	const active = (generationId: number) => ({
		generationId,
		messageId: 100 + generationId,
		variantId: 1000 + generationId,
		startedAt: "2026-01-01T00:00:00.000Z",
	});
	const conversation = { ...summary(), activeGenerations: [active(7), active(8)] };
	const stopped: string[] = [];
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(conversationKey(conversation.id), conversation);
	installFetch((input: RequestInfo | URL, init?: RequestInit) => {
		const stop = /generations\/(\d+)\/stop$/.exec(String(input));
		if (stop === null)
			return new Promise<Response>((_, reject) =>
				init?.signal?.addEventListener("abort", () => reject(new Error("Detached")), { once: true }),
			);
		stopped.push(stop[1]!);
		const remaining = conversation.activeGenerations.filter((generation) => String(generation.generationId) !== stop[1]);
		return Promise.resolve(
			Response.json({
				outcome: "stopped",
				generationId: Number(stop[1]),
				conversation: { ...conversation, revision: conversation.revision + 1, activeGenerations: remaining },
			}),
		);
	});
	const hook = await renderHook(() => {
		const current = useConversationQuery(conversation.id).data ?? conversation;
		return useGenerationController({
			signal: new AbortController().signal,
			conversation: current,
			story: readStory({
				overlays: createStoryOverlays(),
				window: null,
				conversationId: conversation.id,
				historyFailed: false,
				loadingMore: false,
			}),
			dispatchStory: () => {},
			activeChatIdRef: { current: "1" },
			refreshStory: async () => current,
			ensureLatest: async () => current,
			beforeInspect: (inspect) => inspect(),
			inspectPromptPlanBeforeGenerating: false,
		});
	}, client);
	await hook.act(async () => {
		await hook.current.cancelGeneration();
	});
	await hook.act(async () => {
		await hook.current.cancelGeneration();
	});
	// Reject stopping the finished Generation again while the other keeps running.
	expect(stopped).toEqual(["7", "8"]);
	await hook.unmount();
	client.clear();
});

test("publication aborts a late summary read and every reader retains the newer revision", async () => {
	const { conversationKey, useConversationQuery } = await import("../conversation-query");
	const late = Promise.withResolvers<Response>();
	let reads = 0;
	const h = await harness(({ url }) =>
		url.pathname.endsWith("history")
			? Promise.resolve(Response.json(page()))
			: ++reads === 1
				? Promise.resolve(Response.json(summary()))
				: late.promise,
	);
	await h.hook.act(async () => {
		void h.client.invalidateQueries({ queryKey: conversationKey(1) });
	});
	const signal = h.requests.at(-1)?.init?.signal;
	await h.hook.act(async () => h.hook.current.setConversation(summary(1, 8)));
	expect(signal?.aborted).toBe(true);
	await h.hook.act(async () => late.resolve(Response.json(summary())));
	await flushHook();
	expect(h.hook.current.conversation?.revision).toBe(8);
	const reader = await renderHook(() => useConversationQuery(1), h.client);
	expect(reader.current.data?.revision).toBe(8);
});

test("reopening after a write and late refresh fetches fresh history and never displays the old cached page", async () => {
	const late = Promise.withResolvers<Response>();
	const fresh = Promise.withResolvers<Response>();
	let reads = 0;
	const history = () =>
		++reads === 1 ? Promise.resolve(Response.json(page())) : (reads === 2 ? late : fresh).promise.then((response) => response.clone());
	const h = await harness(({ url }) => (url.pathname.endsWith("history") ? history() : Promise.resolve(Response.json(summary()))));
	let refresh: Promise<ConversationSummary | null> = Promise.resolve(null);
	await h.hook.act(async () => {
		refresh = h.hook.current.refreshStory(1).catch(() => null);
	});
	await flushHook();
	await h.hook.act(async () => h.hook.current.setConversation(summary(1, 8)));
	await h.hook.act(async () => {
		late.resolve(Response.json(page()));
	});
	await h.hook.unmount();
	await refresh;
	const reopened = await renderHook(() => useConversationSession({ initialChatId: "1" }), h.client);
	await flushHook();
	expect(reads).toBeGreaterThanOrEqual(3);
	expect(reopened.current.story.messages).toEqual([]);
	await reopened.act(async () => fresh.resolve(Response.json(page(1, 1, 8))));
	await flushHook();
	expect(readyStory(reopened.current.story).revision).toBe(8);
	expect(reopened.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
});

test("Delete settling after A to B to A cannot remove a replacement Story Message", async () => {
	const late = Promise.withResolvers<Response>();
	const h = await harness(({ url, init }) => {
		const id = Number(url.pathname.split("/")[3]);
		return init?.method === "POST"
			? late.promise
			: Promise.resolve(Response.json(url.pathname.endsWith("history") ? page(id) : summary(id)));
	});
	let command = Promise.resolve();
	await h.hook.act(async () => {
		command = h.hook.current.deleteStoryMessage(105, 5);
	});
	await h.switchTo(2);
	await h.switchTo(1);
	await h.hook.act(async () => {
		late.resolve(Response.json({ outcome: "applied", conversation: summary(1, 6) }));
		await command;
	});
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	expect(h.hook.current.conversation?.revision).toBe(5);
});

test("refresh stops retrying stale pages and keeps the newer cached window", async () => {
	let stale = false;
	const h = await harness(({ url }) => {
		const history = page(1, 1, stale ? 6 : 8);
		if (stale) history.messages[0]!.variants[0]!.content = "Obsolete edit";
		return Promise.resolve(Response.json(url.pathname.endsWith("history") ? history : summary(1, 8)));
	});
	stale = true;
	await h.hook.act(async () => {
		await expect(h.hook.current.refreshStory(1)).rejects.toBeInstanceOf(Error);
	});
	await flushHook();
	expect(h.requests.filter(({ url }) => url.pathname.endsWith("history"))).toHaveLength(4);
	expect(readyStory(h.hook.current.story).revision).toBe(8);
	expect(h.hook.current.story.messages[0]?.swipes[0]?.content).toBe("Before");
});

test("refresh falls back to latest when the detached source anchor is deleted", async () => {
	let deleted = false;
	const h = await harness(({ url }) =>
		Promise.resolve(
			url.pathname.endsWith("history")
				? url.searchParams.has("aroundMessageId") && deleted
					? Response.json({ outcome: "not-found" }, { status: 404 })
					: Response.json(page(1, url.searchParams.has("aroundMessageId") ? 3 : 1, deleted ? 6 : 5))
				: Response.json(summary(1, deleted ? 6 : 5)),
		),
	);
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
	deleted = true;
	await h.hook.act(async () => h.hook.current.refreshStory(1));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	expect(readyStory(h.hook.current.story).historyFailed).toBe(false);
});

test("initial history behind Conversation authority refetches and finishes opening", async () => {
	const fresh = Promise.withResolvers<Response>();
	let reads = 0;
	const h = await harness(
		({ url }) =>
			url.pathname.endsWith("history")
				? ++reads === 1
					? Promise.resolve(Response.json(page()))
					: fresh.promise
				: Promise.resolve(Response.json(summary(1, 6))),
		true,
	);
	for (let i = 0; i < 5; i++) await h.hook.rerender();
	expect(reads).toBe(2);
	expect(h.hook.current.story.status).toBe("loading-first");
	await h.hook.act(async () => fresh.resolve(Response.json(page(1, 1, 6))));
	await flushHook();
	expect(h.hook.current.story.status).toBe("ready");
	expect(readyStory(h.hook.current.story).revision).toBe(6);
	expect(h.requests).toHaveLength(3);
});

test("refresh adopts the authoritative latest page, dropping Messages deleted on the server", async () => {
	const latest = page(1, 1, 6);
	const afterDelete = { ...latest, messages: [page(1, 2, 6).messages[1], latest.messages[0]] };
	let refreshed = false;
	const h = await harness(({ url }) =>
		Promise.resolve(
			url.pathname.endsWith("history") ? Response.json(refreshed ? afterDelete : page()) : Response.json(summary(1, refreshed ? 6 : 5)),
		),
	);
	refreshed = true;
	await h.hook.act(async () => {
		await h.hook.current.refreshStory(1);
	});
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([104, 105]);
});

test("navigation to a visible Message cancels paging and permits another older page", async () => {
	const late = Promise.withResolvers<Response>();
	let reads = 0;
	const h = await harness(({ url }) =>
		url.searchParams.get("page") === "2" && ++reads === 1
			? late.promise
			: Promise.resolve(Response.json(url.pathname.endsWith("history") ? page(1, Number(url.searchParams.get("page")) || 1) : summary())),
	);
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	let paging = Promise.resolve();
	await h.hook.act(async () => {
		paging = h.hook.current.loadMoreHistory();
	});
	await flushHook();
	const signal = h.requests.at(-1)?.init?.signal;
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(105));
	expect(signal?.aborted).toBe(true);
	expect(h.hook.current.story.status).toBe("ready");
	await h.hook.act(async () => {
		late.resolve(Response.json(page(1, 2)));
		await paging;
	});
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	await h.hook.act(async () => h.hook.current.loadMoreHistory());
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104, 105, 106]);
});

test("batched A to B to A selection creates a usable replacement owner", async () => {
	const h = await harness();
	const oldPublication = h.hook.current.setConversation;
	const oldSignal = h.hook.current.signal;
	await h.hook.act(async () => {
		h.hook.current.selectChat("2");
		h.hook.current.selectChat("1");
	});
	await flushHook();
	expect(oldSignal.aborted).toBe(true);
	expect(h.hook.current.signal.aborted).toBe(false);
	await h.hook.act(async () => {
		oldPublication(summary(1, 9));
		h.hook.current.setConversation(summary(1, 6));
	});
	await flushHook();
	expect(h.hook.current.conversation?.revision).toBe(6);
});

function readyStory(state: StoryState) {
	if (state.status !== "ready") throw new Error("Story was not ready.");
	return state;
}

for (const operation of ["edit", "save as new", "Moves"] as const)
	test(`${operation} refuses to overwrite unseen authority with a stale transcript`, async () => {
		let revision = 5;
		let stored = "Other tab's work";
		const history = Promise.withResolvers<Response>();
		try {
			const h = await harness(async ({ url, init }) => {
				if (init?.method === "POST") {
					const { expectedRevision } = JSON.parse(String(init.body));
					if (expectedRevision !== revision)
						return Response.json(
							{ outcome: "conflict", reason: "stale-revision", expectedRevision, actualRevision: revision, current: summary(1, revision) },
							{ status: 409 },
						);
					stored = "Overwritten";
					return Response.json({ outcome: "applied", conversation: summary(1, ++revision) });
				}
				if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
				return revision === 5
					? Response.json(page())
					: withDeadline(history.promise, "history for the new revision", 1_000).then((response) => response.clone());
			});
			revision = 6;
			await h.hook.act(async () => h.hook.current.setConversation(summary(1, revision)));
			await flushHook();
			await h.hook.act(async () => {
				if (operation === "Moves") await h.hook.current.setMessageMoves(105, {}, 5);
				else expect(await h.hook.current.editStoryMessage(105, 1000, "Edited", operation === "save as new", 5)).toBe(false);
			});
			expect(
				h.requests.filter(({ init }) => init?.method === "POST").map(({ init }) => JSON.parse(String(init?.body)).expectedRevision),
			).toEqual([5]);
			expect(stored).toBe("Other tab's work");
			await h.hook.act(async () => history.resolve(Response.json(page(1, 1, 6))));
			await flushHook();
			expect(readyStory(h.hook.current.story).revision).toBe(6);
		} finally {
			history.resolve(Response.json(page(1, 1, 6)));
		}
	});

test("a retained transcript command keeps its displayed revision before React renders", async () => {
	const h = await harness(async ({ url, init }) =>
		init?.method === "POST"
			? Response.json({ outcome: "invalid", reason: "Probe" }, { status: 422 })
			: Response.json(url.pathname.endsWith("history") ? page() : summary()),
	);
	const remove = h.hook.current.deleteStoryMessage;
	await h.hook.act(async () => {
		h.hook.current.setConversation(summary(1, 9));
		await remove(105, 5);
	});
	const command = h.requests.find(({ init }) => init?.method === "POST");
	expect(JSON.parse(String(command?.init?.body)).expectedRevision).toBe(5);
});

test("fresh history cannot authorize a second removal from pending Moves", async () => {
	const moves = (...bodies: string[]) => ({ phone: bodies.map((text) => ({ to: "Mara", text })) });
	let stored = moves("A", "B", "C");
	let revision = 5;
	const sent = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = await harness(async ({ url, init }) => {
		if (init?.method === "POST") {
			const { expectedRevision, action } = JSON.parse(String(init.body));
			sent.resolve();
			await withDeadline(release.promise, "release of the first Moves command", 1_000);
			if (expectedRevision !== revision)
				return Response.json(
					{ outcome: "conflict", reason: "stale-revision", expectedRevision, actualRevision: revision, current: summary(1, revision) },
					{ status: 409 },
				);
			stored = action.moves;
			return Response.json({ outcome: "applied", conversation: summary(1, ++revision) });
		}
		if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
		const history = page(1, 1, revision);
		history.messages[0]!.moves = stored;
		return Response.json(history);
	});
	let first = Promise.resolve();
	try {
		await h.hook.act(async () => {
			first = h.hook.current.setMessageMoves(105, moves("B", "C"), 5);
			await withDeadline(sent.promise, "the first Moves command", 1_000);
		});
		stored = moves("A", "B", "C", "From another tab");
		revision++;
		await h.hook.act(async () => h.hook.current.refreshStory(1));
		await flushHook();
		const story = readyStory(h.hook.current.story);
		expect(story.revision).toBe(6);
		const visible = shownMessage(story, story.messages[0]!);
		expect(visible.moves).toEqual(moves("B", "C"));
		await h.hook.act(async () => {
			const second = h.hook.current.setMessageMoves(105, { phone: visible.moves.phone!.slice(1) }, story.revision);
			release.resolve();
			await Promise.all([first, second]);
		});
	} finally {
		release.resolve();
	}
	await flushHook();
	expect(stored).toEqual(moves("A", "B", "C", "From another tab"));
	expect(h.requests.filter(({ init }) => init?.method === "POST")).toHaveLength(1);
});

test("a failed jump that advances Summary refreshes the window the reader stays on", async () => {
	let revision = 5;
	const h = await harness(async ({ url }) => {
		if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
		if (url.searchParams.has("aroundMessageId")) {
			revision = 7;
			return Response.json(page(1, 3, 6));
		}
		return Response.json(page(1, 1, revision));
	});
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101).catch(() => undefined));
	await flushHook();
	expect(h.hook.current.conversation?.revision).toBe(7);
	expect(readyStory(h.hook.current.story).revision).toBe(7);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
});

test("opening a Chat at a missing source opens its latest Messages", async () => {
	const h = await harness(async ({ url }) => {
		const id = Number(url.pathname.split("/")[3]);
		return url.searchParams.has("aroundMessageId")
			? Response.json({ outcome: "not-found" }, { status: 404 })
			: Response.json(url.pathname.endsWith("history") ? page(id) : summary(id));
	});
	await h.hook.act(async () => h.hook.current.selectChat("2", 999));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([205, 206]);
	expect(readyStory(h.hook.current.story).page.hasNewer).toBe(false);
});

for (const recovery of ["reselect", "latest"] as const)
	test(`${recovery} recovers an initial history failure`, async () => {
		let failed = true;
		const h = await harness(async ({ url }) =>
			url.pathname.endsWith("history") && failed
				? Response.json({ error: "Unavailable" }, { status: 500 })
				: Response.json(url.pathname.endsWith("history") ? page() : summary()),
		);
		expect(h.hook.current.story.status).toBe("error");
		failed = false;
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		await h.hook.act(async () => {
			if (recovery === "reselect") h.hook.current.selectChat("1");
			else await h.hook.current.jumpToLatest();
		});
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	});

test("a remount with a warm cache opens latest instead of the previous visit's detached window", async () => {
	const h = await harness(async ({ url }) =>
		Response.json(url.pathname.endsWith("history") ? page(1, url.searchParams.has("aroundMessageId") ? 3 : 1) : summary()),
	);
	Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
	await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102]);
	await h.hook.unmount();
	const reopened = await renderHook(() => useConversationSession({ initialChatId: "1" }), h.client);
	await flushHook();
	expect(reopened.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	expect(readyStory(reopened.current.story).page.hasNewer).toBe(false);
});

test("a cancelled page cannot clear the replacement page's loading indicator", async () => {
	const old = Promise.withResolvers<Response>();
	const replacement = Promise.withResolvers<Response>();
	let pages = 0;
	try {
		const h = await harness(async ({ url }) =>
			url.searchParams.get("page") === "2"
				? withDeadline((++pages === 1 ? old : replacement).promise, "the held older page", 1_000)
				: Response.json(url.pathname.endsWith("history") ? page() : summary()),
		);
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		let first = Promise.resolve();
		let second = Promise.resolve();
		await h.hook.act(async () => {
			first = h.hook.current.loadMoreHistory();
		});
		expect(readyStory(h.hook.current.story).loadingMore).toBe(true);
		await h.hook.act(async () => h.hook.current.navigateToSourceMessage(105));
		expect(readyStory(h.hook.current.story).loadingMore).toBe(false);
		await h.hook.act(async () => {
			second = h.hook.current.loadMoreHistory();
		});
		await h.hook.act(async () => {
			old.resolve(Response.json(page(1, 2)));
			await withDeadline(first, "the cancelled paging request", 1_000);
		});
		expect(readyStory(h.hook.current.story).loadingMore).toBe(true);
		await h.hook.act(async () => {
			replacement.resolve(Response.json(page(1, 2)));
			await withDeadline(second, "the replacement paging request", 1_000);
		});
		expect(readyStory(h.hook.current.story).loadingMore).toBe(false);
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104, 105, 106]);
	} finally {
		old.resolve(Response.json(page(1, 2)));
		replacement.resolve(Response.json(page(1, 2)));
	}
});

test("accepted authority supersedes a Summary reconciliation without stranding its history refresh", async () => {
	const late = Promise.withResolvers<Response>();
	let summaries = 0;
	let histories = 0;
	try {
		const h = await harness(async ({ url }) => {
			if (!url.pathname.endsWith("history"))
				return ++summaries === 1 ? Response.json(summary()) : withDeadline(late.promise, "the superseded Summary", 1_000);
			return Response.json(page(1, 1, [5, 7, 8][histories++] ?? 8));
		});
		await h.hook.act(async () => h.hook.current.setConversation(summary(1, 6)));
		await flushHook();
		expect(summaries).toBe(2);
		await h.hook.act(async () => h.hook.current.setConversation(summary(1, 8)));
		await flushHook();
		expect(readyStory(h.hook.current.story).revision).toBe(8);
		await h.hook.act(async () => late.resolve(Response.json(summary(1, 7))));
		await flushHook();
		expect(h.hook.current.conversation?.revision).toBe(8);
		expect(readyStory(h.hook.current.story).revision).toBe(8);
	} finally {
		late.resolve(Response.json(summary(1, 7)));
	}
});

test("an overlay callback retained from an ended visit cannot change the reopened Chat", async () => {
	const h = await harness();
	const abandoned = h.hook.current.dispatchStory;
	await h.switchTo(2);
	await h.switchTo(1);
	await h.hook.act(async () => abandoned({ type: "generation-requested", request: { kind: "send", content: "Old draft" } }));
	expect(h.hook.current.story.requestedGeneration).toBeNull();
	await h.hook.act(async () =>
		h.hook.current.dispatchStory({ type: "generation-requested", request: { kind: "send", content: "Current draft" } }),
	);
	await h.hook.act(async () => abandoned({ type: "generation-request-failed" }));
	expect(h.hook.current.story.requestedGeneration?.request).toEqual({ kind: "send", content: "Current draft" });
});

test("batched reselection ends the visit before old queued work or overlays can run", async () => {
	const h = await harness();
	const departed = h.hook.current;
	await h.hook.act(async () => {
		const command = departed.deleteStoryMessage(105, 5);
		departed.selectChat("2");
		departed.selectChat("1");
		departed.dispatchStory({ type: "generation-requested", request: { kind: "send", content: "Abandoned" } });
		await command;
	});
	await flushHook();
	expect(h.requests.filter(({ init }) => init?.method === "POST")).toEqual([]);
	expect(h.hook.current.story.requestedGeneration).toBeNull();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
});

for (const secureContext of [false, true])
	test(`visits reopen latest history with crypto.randomUUID ${secureContext ? "available" : "unavailable"}`, async () => {
		const descriptor = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
		if (!secureContext) Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
		try {
			const h = await harness(async ({ url }) =>
				Response.json(url.pathname.endsWith("history") ? page(1, url.searchParams.has("aroundMessageId") ? 3 : 1) : summary()),
			);
			Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
			await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
			await h.hook.unmount();
			const reopened = await renderHook(() => useConversationSession({ initialChatId: "1" }), h.client);
			await flushHook();
			expect(reopened.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
		} finally {
			if (descriptor === undefined) Reflect.deleteProperty(crypto, "randomUUID");
			else Object.defineProperty(crypto, "randomUUID", descriptor);
		}
	});

test("retrying an active Chat keeps readable rows and its pending generation through another failure", async () => {
	let fail = false;
	const h = await harness(async ({ url }) =>
		url.pathname.endsWith("history") && fail
			? Response.json({ error: "Unavailable" }, { status: 500 })
			: Response.json(url.pathname.endsWith("history") ? page() : summary()),
	);
	const owner = h.hook.current.signal;
	await h.hook.act(async () =>
		h.hook.current.dispatchStory({ type: "generation-requested", request: { kind: "send", content: "Pending guidance" } }),
	);
	fail = true;
	await h.hook.act(async () => {
		await expect(h.hook.current.refreshStory(1)).rejects.toBeInstanceOf(Error);
	});
	await flushHook();
	await h.hook.act(async () => h.hook.current.selectChat("1"));
	await flushHook();
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
	expect(owner.aborted).toBe(false);
	expect(h.hook.current.story.requestedGeneration?.request).toEqual({ kind: "send", content: "Pending guidance" });
	fail = false;
	await h.hook.act(async () => h.hook.current.selectChat("1"));
	await flushHook();
	await h.hook.act(async () => h.hook.current.dispatchStory({ type: "generation-request-failed" }));
	expect(h.hook.current.story.requestedGeneration).toBeNull();
	expect(readyStory(h.hook.current.story).historyFailed).toBe(false);
});

test("a successful newer source jump reads its destination once without a spurious error", async () => {
	const oldRefresh = Promise.withResolvers<Response>();
	let revision = 5;
	let sources = 0;
	try {
		const h = await harness(async ({ url }) => {
			if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
			if (url.searchParams.has("aroundMessageId")) {
				revision = 6;
				return ++sources === 1 ? Response.json(page(1, 3, revision)) : Response.json({ outcome: "not-found" }, { status: 404 });
			}
			return revision === 5
				? Response.json(page())
				: withDeadline(oldRefresh.promise, "the superseded history refresh", 1_000).then((response) => response.clone());
		});
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
		await flushHook();
		await h.hook.act(async () => oldRefresh.resolve(Response.json(page(1, 1, 6))));
		await flushHook();
		expect(sources).toBe(1);
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([101, 102]);
		expect(readyStory(h.hook.current.story).historyFailed).toBe(false);
	} finally {
		oldRefresh.resolve(Response.json(page(1, 1, 6)));
	}
});

test("Jump to latest survives cancellation of an unrelated refresh sharing its Summary", async () => {
	const shared = Promise.withResolvers<Response>();
	let summaries = 0;
	try {
		const h = await harness(async ({ url }) =>
			url.pathname.endsWith("history")
				? Response.json(page(1, url.searchParams.has("aroundMessageId") ? 3 : 1))
				: ++summaries === 1
					? Response.json(summary())
					: withDeadline(shared.promise, "the shared Summary", 1_000).then((response) => response.clone()),
		);
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		await h.hook.act(async () => h.hook.current.navigateToSourceMessage(101));
		const owner = new AbortController();
		let refresh: Promise<unknown> = Promise.resolve();
		let jump: Promise<unknown> = Promise.resolve();
		await h.hook.act(async () => {
			refresh = h.hook.current.refreshStory(1, owner.signal).catch(() => null);
		});
		await flushHook();
		await h.hook.act(async () => {
			jump = h.hook.current.jumpToLatest().catch(() => null);
		});
		await flushHook();
		await h.hook.act(async () => {
			owner.abort();
			shared.resolve(Response.json(summary()));
			await withDeadline(Promise.all([refresh, jump]), "the latest jump and cancelled refresh", 1_000);
		});
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([105, 106]);
		expect(readyStory(h.hook.current.story).page.hasNewer).toBe(false);
		expect(readyStory(h.hook.current.story).historyFailed).toBe(false);
	} finally {
		shared.resolve(Response.json(summary()));
	}
});

test("a missing initial source on the final consistency attempt still opens latest", async () => {
	let sources = 0;
	const h = await harness(async ({ url }) => {
		const id = Number(url.pathname.split("/")[3]);
		if (url.searchParams.has("aroundMessageId"))
			return ++sources < 3 ? Response.json(page(id, 3, 4)) : Response.json({ outcome: "not-found" }, { status: 404 });
		return Response.json(url.pathname.endsWith("history") ? page(id) : summary(id));
	});
	await h.hook.act(async () => h.hook.current.selectChat("2", 999));
	await flushHook();
	expect(sources).toBe(3);
	expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([205, 206]);
	expect(readyStory(h.hook.current.story).page.hasNewer).toBe(false);
});

for (const index of [1, 3])
	test(`a deleted source on page ${index} returns to latest on active Chat retry`, async () => {
		let unreachable = false;
		let deleted = false;
		const sourceId = index === 1 ? 205 : 201;
		const h = await harness(async ({ url }) => {
			const id = Number(url.pathname.split("/")[3]);
			const revision = deleted ? 6 : 5;
			if (!url.pathname.endsWith("history")) return Response.json(summary(id, revision));
			if (unreachable) return Response.json({ error: "Server bug" }, { status: 500 });
			if (url.searchParams.has("aroundMessageId"))
				return deleted ? Response.json({ outcome: "not-found" }, { status: 404 }) : Response.json(page(id, index));
			const latest = page(id, 1, revision);
			return Response.json(deleted ? { ...latest, messages: latest.messages.filter(({ id }) => id !== sourceId) } : latest);
		});
		Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
		await h.hook.act(async () => h.hook.current.selectChat("2", sourceId));
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toContain(sourceId);
		unreachable = true;
		await h.hook.act(async () => h.hook.current.refreshStory(2).catch(() => null));
		await flushHook();
		expect(readyStory(h.hook.current.story).historyFailed).toBe(true);
		const signal = h.hook.current.signal;
		unreachable = false;
		deleted = true;
		await h.hook.act(async () => h.hook.current.selectChat("2"));
		await flushHook();
		expect(h.hook.current.signal).toBe(signal);
		expect(readyStory(h.hook.current.story).revision).toBe(6);
		expect(readyStory(h.hook.current.story).historyFailed).toBe(false);
		expect(readyStory(h.hook.current.story).page.hasNewer).toBe(false);
		expect(h.hook.current.story.messages.map(({ id }) => id)).not.toContain(sourceId);
		expect(h.requests.filter(({ url }) => url.searchParams.has("aroundMessageId"))).toHaveLength(3);
		await h.hook.act(async () => h.hook.current.refreshStory(2));
		expect(h.requests.filter(({ url }) => url.searchParams.has("aroundMessageId"))).toHaveLength(3);
	});

test("paging survives a same-revision refresh that changes the live checkpoint", async () => {
	const pending = Promise.withResolvers<Response>();
	let refreshed = false;
	let pages = 0;
	try {
		const h = await harness(async ({ url }) => {
			if (!url.pathname.endsWith("history")) return Response.json(summary());
			if (url.searchParams.get("page") === "2")
				return ++pages === 1 ? withDeadline(pending.promise, "the older page during refresh", 1_000) : Response.json(page(1, 2));
			const current = page();
			if (refreshed) current.messages[0]!.variants[0]!.content = "Live checkpoint";
			return Response.json(current);
		});
		let paging = Promise.resolve();
		await h.hook.act(async () => {
			paging = h.hook.current.loadMoreHistory();
		});
		refreshed = true;
		await h.hook.act(async () => {
			await h.hook.current.refreshStory(1);
		});
		await h.hook.act(async () => {
			pending.resolve(Response.json(page(1, 2)));
			await withDeadline(paging, "paging after the checkpoint refresh", 1_000);
		});
		await flushHook();
		expect(h.hook.current.story.messages.map(({ id }) => id)).toEqual([103, 104, 105, 106]);
		expect(h.hook.current.story.messages.find(({ id }) => id === 105)?.swipes[0]?.content).toBe("Live checkpoint");
		expect(pages).toBe(1);
	} finally {
		pending.resolve(Response.json(page(1, 2)));
	}
});

test("selectChat retires a queued command before dispatch and leaves the replacement visit usable", async () => {
	const { queueConversationCommand } = await import("../conversation-command-runner");
	const h = await harness(async ({ url, init }) =>
		init?.method === "POST"
			? Response.json({ outcome: "invalid", reason: "No change" }, { status: 422 })
			: Response.json(
					url.pathname.endsWith("history") ? page(Number(url.pathname.split("/")[3])) : summary(Number(url.pathname.split("/")[3])),
				),
	);
	const gate = Promise.withResolvers<void>();
	const blocker = queueConversationCommand(1, async () => {
		await withDeadline(gate.promise, "release of the command queue", 1_000);
		return false;
	});
	try {
		let abandoned = Promise.resolve();
		await h.hook.act(async () => {
			abandoned = h.hook.current.deleteStoryMessage(105, 5);
			h.hook.current.selectChat("2");
		});
		await h.switchTo(1);
		await h.hook.act(async () => {
			gate.resolve();
			await withDeadline(Promise.all([blocker, abandoned]), "the retired command queue", 1_000);
			await h.hook.current.deleteStoryMessage(106, 5);
		});
		expect(
			h.requests.filter(({ init }) => init?.method === "POST").map(({ init }) => JSON.parse(String(init?.body)).action.messageId),
		).toEqual([106]);
	} finally {
		gate.resolve();
	}
});

test.each([422, 409])("a queued Swipe after a %i write revalidates while rendering is paused", async (status) => {
	const { queueConversationCommand } = await import("../conversation-command-runner");
	let revision = 5;
	const h = await harness(async ({ url, init }) => {
		if (init?.method === "POST") {
			if (JSON.parse(String(init.body)).action.type === "set-message-moves") {
				if (status === 422) return Response.json({ outcome: "invalid", reason: "Moves refused." }, { status });
				return Response.json(
					{ outcome: "conflict", reason: "stale-revision", expectedRevision: 5, actualRevision: ++revision, current: summary(1, revision) },
					{ status },
				);
			}
			return Response.json({ outcome: "applied", conversation: summary(1, ++revision) });
		}
		if (!url.pathname.endsWith("history")) return Response.json(summary(1, revision));
		const history = page(1, 1, revision);
		history.messages[0]!.moves = { phone: [{ to: "Mara", text: "Wait." }] };
		history.messages.at(-1)!.variants.push(historyVariant({ id: 1099, position: 2, selected: false }));
		return Response.json(history);
	});
	const frames = new Map<number, FrameRequestCallback>();
	let nextFrame = 0;
	Object.assign(window, {
		requestAnimationFrame: (callback: FrameRequestCallback) => {
			frames.set(++nextFrame, callback);
			return nextFrame;
		},
		cancelAnimationFrame: (id: number) => frames.delete(id),
	});
	let moves = Promise.resolve();
	let swipe = Promise.resolve();
	try {
		await h.hook.act(async () => {
			moves = h.hook.current.setMessageMoves(105, {}, 5);
			swipe = h.hook.current.selectSwipe(106, 1099);
			const following = queueConversationCommand(1, async (revision) => revision);
			expect(await withDeadline(following, "the command after the queued Swipe", 1_000)).toBe(status === 409 ? 7 : 6);
		});
		const writes = h.requests.filter(({ init }) => init?.method === "POST").map(({ init }) => JSON.parse(String(init?.body)));
		expect(writes.map(({ action, expectedRevision }) => [action.type, expectedRevision])).toEqual([
			["set-message-moves", 5],
			["select-variant", status === 409 ? 6 : 5],
		]);
	} finally {
		await h.hook.act(async () => {
			while (frames.size > 0) {
				const pending = [...frames.values()];
				frames.clear();
				for (const frame of pending) frame(0);
			}
			await withDeadline(Promise.all([moves, swipe]), "the queued Swipe to settle", 1_000);
		});
	}
});

test("retiring a visit releases a queued Swipe waiting for history", async () => {
	let revision = 5;
	const refreshRequested = Promise.withResolvers<void>();
	const heldRefresh = Promise.withResolvers<Response>();
	let waiting = false;
	const h = await harness(async ({ url, init }) => {
		const id = Number(url.pathname.split("/")[3]);
		if (init?.method === "POST") return Response.json({ outcome: "applied", conversation: summary(id, ++revision) });
		if (!url.pathname.endsWith("history")) return Response.json(summary(id, revision));
		if (id === 1 && revision === 6 && !waiting) {
			waiting = true;
			refreshRequested.resolve();
			return withDeadline(heldRefresh.promise, "release of the retired history read", 3_000);
		}
		const history = page(id, 1, revision);
		const older = history.messages[0]!;
		older.authorRole = "human";
		older.moves = revision === 5 ? { phone: [{ to: "Mara", text: "Wait." }] } : {};
		history.messages.at(-1)!.variants.push(historyVariant({ id: 1099, position: 2, selected: false }));
		return Response.json(history);
	});
	let moves = Promise.resolve();
	let swipe = Promise.resolve();
	try {
		await h.hook.act(async () => {
			moves = h.hook.current.setMessageMoves(105, {}, 5);
			swipe = h.hook.current.selectSwipe(106, 1099);
		});
		await withDeadline(refreshRequested.promise, "the queued Swipe's history refresh", 1_000);
		await h.switchTo(2);
		await h.switchTo(1);
		await h.hook.act(async () => {
			await withDeadline(h.hook.current.deleteStoryMessage(105, 6), "the replacement visit's Delete", 1_000);
		});
		const writes = h.requests.filter(({ init }) => init?.method === "POST");
		expect(writes.map(({ init }) => JSON.parse(String(init?.body)).action.type)).toEqual(["set-message-moves", "delete-message"]);
	} finally {
		heldRefresh.resolve(Response.json(page(1, 1, 6)));
		await h.hook.act(async () => {
			await withDeadline(Promise.all([moves, swipe]), "the original visit's commands", 1_000);
		});
	}
});
