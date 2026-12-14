import { historyMessage, historyPage, historyVariant, installFetch } from "./test-fixtures/conversation";
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { flushHook, renderHook } from "./test-fixtures/render-hook";
import { QueryClient, onlineManager } from "@tanstack/react-query";
import type { ConversationSummary, GenerationPreview } from "./conversation";
import type { PromptPlan } from "../shared/contract/conversation-schema";
import type { GenerationStreamSubscription } from "./conversation-stream";
import { createGenerationSessionRunner } from "./generation-session-runner";
import { createVariantStreams } from "./story/variant-streams";
import {
	createStoryOverlays,
	readStory,
	reduceStoryOverlays,
	retireStoryOverlays,
	toStoryMessage,
	type StoryAction,
	type StoryWindow,
} from "./story";
import { RequestedSendView } from "./story/RequestedSendView";

const { useAssemblyController } = await import("./workspace/useAssemblyController");
const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
	onlineManager.setOnline(true);
});
const plan = (content: string): PromptPlan => ({ blocks: [{ kind: "instruction", role: "system", content }], warnings: [], images: [] });
const preview = (conversationId = 7, content = "Expanded"): GenerationPreview => ({
	outcome: "available",
	previewId: "preview-1",
	conversationId,
	kind: "send",
	promptPlan: plan(content),
	participants: { human: null, model: null },
	pendingWrites: [],
	boxTraces: {},
	effectiveSettings: {
		modelId: "model",
		temperature: null,
		topP: null,
		frequencyPenalty: null,
		presencePenalty: null,
		contextLimit: 10,
		responseBudget: 1,
		safetyAllowance: 1,
		siblingGenerationLimit: null,
		continuationStrategy: null,
		continuationInstruction: null,
		continuationPrefillSuffix: null,
		repeatedImagePlacement: "first",
		requestOverrides: {},
	},
	budget: { tokenEstimate: 1, responseBudget: 1, safetyAllowance: 1, contextLimit: 10, totalRequiredTokens: 3, budgetFits: true },
});
const conversation = (id = 7, humanParticipantId = 1) => {
	// SAFETY: the assembly hook only reads id, revision, playable, the human seat and the Box pins; the fixture supplies that boundary.
	return {
		id,
		revision: 2,
		playable: true,
		boxVersions: {},
		control: { humanParticipantId, modelParticipantId: 2 },
	} as ConversationSummary;
};
const accepted = { outcome: "accepted", conversationId: 7, generationId: 10, messageId: 20, variantId: 30 } as const;

type Request = { url: string; init?: RequestInit };
async function assemblyHarness(handler: (request: Request) => Promise<Response>, strict = false) {
	const requests: Request[] = [];
	installFetch((input: RequestInfo | URL, init?: RequestInit) => {
		const request = { url: String(input), init };
		requests.push(request);
		return handler(request);
	});
	const cache = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
	const effects: string[] = [];
	const targets: GenerationStreamSubscription[] = [];
	const generations = createGenerationSessionRunner({
		adapter: {
			subscribe: (target) => {
				effects.push("subscribed");
				targets.push(target);
				return new Promise(() => {});
			},
		},
		streams: createVariantStreams(),
		getVariant: () => undefined,
		refreshConversation: async () => null,
	});
	const stories: StoryAction[] = [];
	let visit = new AbortController();
	const options: Parameters<typeof useAssemblyController>[0] = {
		get signal() {
			return visit.signal;
		},
		conversation: conversation(),
		activeChatIdRef: { current: "7" },
		ensureLatest: async () => options.conversation,
		refreshStory: async (_id: number) => {
			effects.push("refresh");
			return options.conversation;
		},
		isGenerating: false,
		variantPreviewActive: false,
		beforeInspect: (inspect) => inspect(),
		inspectPromptPlanBeforeGenerating: true,
		generations,
		dispatchStory: (action) => {
			stories.push(action);
		},
		takeComposer: () => {
			effects.push("clear");
			return () => {
				effects.push("restore");
			};
		},
	};
	const hook = await renderHook(() => useAssemblyController(options), cache, strict);
	const open = async (content = "Draft") => {
		await hook.act(async () => hook.current.requestGeneration({ target: { kind: "send", content } }));
		await flushHook();
		await flushHook();
	};
	const switchTo = async (id: number) => {
		await hook.act(async () => {
			reselect();
			options.activeChatIdRef.current = String(id);
			options.conversation = conversation(id);
		});
		await hook.rerender();
	};
	// The workspace owns the Chat visit: unmounting it ends the visit with the controller.
	const leave = async () => {
		visit.abort();
		generations.dispose();
		await hook.unmount();
	};
	const reselect = () => {
		visit.abort();
		generations.dispatch({ type: "conversation-switched" });
		visit = new AbortController();
	};
	return { hook, cache, effects, targets, stories, requests, options, open, switchTo, leave, reselect };
}

describe("assembly session", () => {
	test("inspection locks editors from the history read through the open preview", async () => {
		const latest = Promise.withResolvers<ConversationSummary>();
		const h = await assemblyHarness(async () => Response.json(preview()));
		h.options.ensureLatest = () => latest.promise;
		await h.hook.rerender();
		await h.hook.act(async () => h.hook.current.requestGeneration({ target: { kind: "send", content: "Keep reading" } }));
		expect(h.hook.current.assembly).toBeNull();
		expect(h.hook.current.inspectionLocked).toBe(true);
		await h.hook.act(async () => latest.resolve(conversation()));
		expect(h.hook.current.assembly).not.toBeNull();
		expect(h.hook.current.inspectionLocked).toBe(true);
		await h.hook.act(async () => h.hook.current.cancelPromptPlanPreview());
		expect(h.hook.current.inspectionLocked).toBe(false);
	});

	test("acceptance sends the edited plan once and closes on success", async () => {
		const response = Promise.withResolvers<Response>();
		const h = await assemblyHarness(({ url }) => (url.endsWith("/preview") ? Promise.resolve(Response.json(preview())) : response.promise));
		await h.open();
		await h.hook.act(async () => h.hook.current.editPromptPlanPreview(plan("Edited")));
		await flushHook();
		await h.hook.act(async () => {
			h.hook.current.sendPromptPlanPreview();
			h.hook.current.sendPromptPlanPreview();
		});
		const starts = h.requests.filter(({ url }) => !url.endsWith("/preview"));
		expect(starts).toHaveLength(1);
		expect(JSON.parse(String(starts[0]?.init?.body))).toMatchObject({ expectedRevision: 2, promptPlan: plan("Edited") });
		await h.hook.act(async () => response.resolve(Response.json(accepted)));
		await flushHook();
		expect(h.hook.current.assembly).toBeNull();
		expect(h.effects).toEqual(["clear", "subscribed", "refresh"]);
		expect(h.targets).toMatchObject([{ conversationId: 7, generationId: 10, messageId: 20, variantId: 30, afterEventId: 0 }]);
	});

	test("a second request in the same tick is refused while the first prepares", async () => {
		const h = await assemblyHarness(async () => Response.json(preview()));
		let reads = 0;
		h.options.ensureLatest = async () => {
			reads += 1;
			return h.options.conversation;
		};
		await h.hook.rerender();
		await h.hook.act(async () => {
			h.hook.current.requestGeneration({ target: { kind: "send", content: "First" } });
			h.hook.current.requestGeneration({ target: { kind: "send", content: "Second" } });
		});
		await flushHook();
		await flushHook();
		expect(reads).toBe(1);
		expect(h.requests.map(({ init }) => JSON.parse(String(init?.body)).target.content)).toEqual(["First"]);
	});

	test("an accepted preview shows its requested Send until a page places it", async () => {
		const h = await assemblyHarness(async ({ url }) => Response.json(url.endsWith("/preview") ? preview() : accepted));
		await h.open();
		await h.hook.act(async () => h.hook.current.sendPromptPlanPreview());
		await flushHook();
		const overlays = h.stories.reduce(reduceStoryOverlays, createStoryOverlays());
		const renderSend = (window: StoryWindow) =>
			renderToStaticMarkup(
				createElement(RequestedSendView, {
					story: readStory({
						overlays: retireStoryOverlays(overlays, window, null),
						window,
						conversationId: 7,
						historyFailed: false,
						loadingMore: false,
					}),
					human: { id: 1, name: "Writer" },
					model: { name: "Model" },
					lens: undefined,
				}),
			);
		const { page } = historyPage();
		const awaitingHistory = renderSend({ page, revision: 2, messages: [] });
		expect(awaitingHistory).toContain("Draft");
		expect(awaitingHistory).toContain('aria-label="Model is writing"');

		const messages = [toStoryMessage(historyMessage({ id: 20, variants: [historyVariant({ id: 30 })] }))];
		expect(renderSend({ page, revision: 3, messages })).toBe("");
	});

	test("reopening the same request assembles a fresh plan", async () => {
		let count = 0;
		const h = await assemblyHarness(async () => Response.json(preview(7, ++count === 1 ? "First" : "Fresh")));
		await h.open();
		await h.hook.act(async () => h.hook.current.editPromptPlanPreview(plan("Edited")));
		await flushHook();
		await h.hook.act(async () => h.hook.current.cancelPromptPlanPreview());
		await h.open();
		expect(h.hook.current.assembly?.preview?.promptPlan).toEqual(plan("Fresh"));
		expect(count).toBe(2);
	});

	test("an edited plan survives reconnect; explicit Refresh replaces it", async () => {
		const h = await assemblyHarness(async () => Response.json(preview()));
		await h.open();
		await h.hook.act(async () => h.hook.current.editPromptPlanPreview(plan("Edited")));
		await flushHook();
		await h.hook.act(async () => {
			onlineManager.setOnline(false);
			onlineManager.setOnline(true);
		});
		await flushHook();
		expect(h.hook.current.assembly?.preview?.promptPlan).toEqual(plan("Edited"));
		expect(h.requests).toHaveLength(1);
		await h.hook.act(async () => h.hook.current.refreshPromptPlanPreview());
		await flushHook();
		expect(h.hook.current.assembly?.preview?.promptPlan).toEqual(plan("Expanded"));
		expect(h.requests).toHaveLength(2);
	});

	test("a Send whose seat changed before its turn is not sent with the old seat's seat-bound Moves", async () => {
		const h = await assemblyHarness(async () => Response.json(preview()));
		await h.hook.act(async () =>
			h.hook.current.requestGeneration({ target: { kind: "send", content: "", moves: { phone: [{ to: "Mara", text: "u up?" }] } } }),
		);
		await flushHook();
		await flushHook();
		h.options.conversation = conversation(7, 3);
		await h.hook.act(async () => h.hook.current.sendPromptPlanPreview());
		await flushHook();
		expect(h.hook.current.assembly?.error).toBe("The writer changed before this Send went out, so it was not sent.");
		expect(h.requests.filter(({ url }) => !url.endsWith("/preview"))).toHaveLength(0);
	});

	test("a Retry after the Chat moved a Box to another version is refused, not sent with the old version's Moves", async () => {
		const h = await assemblyHarness(async ({ url }) =>
			url.endsWith("/preview") ? Response.json(preview()) : Response.json({ outcome: "invalid", reason: "Start failed." }, { status: 422 }),
		);
		const pinned = (version: string): ConversationSummary => ({ ...conversation(), boxVersions: { jar: version } });
		await h.hook.act(async () => {
			h.options.inspectPromptPlanBeforeGenerating = false;
			h.options.conversation = pinned("v1");
		});
		await h.hook.rerender();
		await h.hook.act(async () =>
			h.hook.current.requestGeneration({ target: { kind: "send", content: "", moves: { jar: [{ coins: 1 }] } } }),
		);
		await flushHook();
		await flushHook();
		const starts = () => h.requests.filter(({ url }) => !url.endsWith("/preview")).length;
		expect([starts(), h.hook.current.directStartError]).toEqual([1, "Start failed."]);
		await h.hook.act(async () => {
			h.options.conversation = pinned("v2");
		});
		await h.hook.rerender();
		await h.hook.act(async () => h.hook.current.retryGeneration?.());
		await flushHook();
		await flushHook();
		expect([starts(), h.hook.current.directStartError]).toEqual([
			1,
			"A Box in this Chat was updated before this Send went out, so it was not sent.",
		]);
	});

	test("an edited plan survives acceptance failure and is sent again on retry", async () => {
		let starts = 0;
		const h = await assemblyHarness(async ({ url }) =>
			url.endsWith("/preview")
				? Response.json(preview())
				: ++starts === 1
					? Response.json({ outcome: "invalid", reason: "Start failed." }, { status: 422 })
					: Response.json(accepted),
		);
		await h.open();
		await h.hook.act(async () => h.hook.current.editPromptPlanPreview(plan("Edited")));
		await flushHook();
		await h.hook.act(async () => h.hook.current.sendPromptPlanPreview());
		await flushHook();
		expect(h.hook.current.assembly?.phase).toBe("failed");
		expect(h.hook.current.assembly?.error).toBe("Start failed.");
		expect(h.hook.current.assembly?.preview?.promptPlan).toEqual(plan("Edited"));
		await h.hook.act(async () => h.hook.current.sendPromptPlanPreview());
		await flushHook();
		expect(h.hook.current.assembly).toBeNull();
		expect(h.requests.filter(({ url }) => !url.endsWith("/preview")).map(({ init }) => JSON.parse(String(init?.body)).promptPlan)).toEqual([
			plan("Edited"),
			plan("Edited"),
		]);
	});

	test("cancel closes the preview, aborts its read, and rejects a late response", async () => {
		const response = Promise.withResolvers<Response>();
		const h = await assemblyHarness(() => response.promise);
		await h.open();
		expect(h.hook.current.assembly?.phase).toBe("assembling");
		const signal = h.requests[0]?.init?.signal;
		await h.hook.act(async () => h.hook.current.cancelPromptPlanPreview());
		expect(signal?.aborted).toBe(true);
		await h.hook.act(async () => response.resolve(Response.json(preview())));
		await flushHook();
		expect(h.hook.current.assembly).toBeNull();
		expect(h.effects).toEqual([]);
	});

	test("conversation switch closes the preview and rejects the older read", async () => {
		const response = Promise.withResolvers<Response>();
		const h = await assemblyHarness(({ url }) =>
			url.includes("/7/") ? response.promise : Promise.resolve(Response.json(preview(8, "New Chat"))),
		);
		await h.open();
		const signal = h.requests[0]?.init?.signal;
		await h.switchTo(8);
		expect(h.hook.current.assembly).toBeNull();
		expect(signal?.aborted).toBe(true);
		await h.open();
		await h.hook.act(async () => response.resolve(Response.json(preview(7, "Old Chat"))));
		await flushHook();
		expect(h.hook.current.assembly?.preview?.conversationId).toBe(8);
		expect(h.hook.current.assembly?.preview?.promptPlan).toEqual(plan("New Chat"));
	});

	test("an old acceptance cannot close a new preview after A to B to A", async () => {
		const response = Promise.withResolvers<Response>();
		const h = await assemblyHarness(({ url }) => (url.endsWith("/preview") ? Promise.resolve(Response.json(preview())) : response.promise));
		await h.open();
		await h.hook.act(async () => h.hook.current.sendPromptPlanPreview());
		const signal = h.requests.at(-1)?.init?.signal;
		await h.switchTo(8);
		await h.switchTo(7);
		await h.open("New Draft");
		await h.hook.act(async () => h.hook.current.editPromptPlanPreview(plan("New Plan")));
		await h.hook.act(async () => response.resolve(Response.json(accepted)));
		await flushHook();
		expect(signal?.aborted).toBe(true);
		expect(h.hook.current.assembly?.preview?.promptPlan).toEqual(plan("New Plan"));
		expect(h.effects).toEqual(["clear"]);
	});

	test("a direct start failing after a batched A to B to A reports nothing to the returned visit", async () => {
		const response = Promise.withResolvers<Response>();
		const h = await assemblyHarness(() => response.promise);
		h.options.inspectPromptPlanBeforeGenerating = false;
		await h.hook.rerender();
		await h.hook.act(async () => h.hook.current.requestGeneration({ target: { kind: "send", content: "Draft" } }));
		await flushHook();
		await h.hook.act(async () => {
			for (const id of [8, 7]) {
				h.reselect();
				h.options.activeChatIdRef.current = String(id);
			}
		});
		await h.hook.rerender();
		await h.hook.act(async () => response.resolve(Response.json({ outcome: "not-found" }, { status: 404 })));
		await flushHook();
		expect(h.hook.current.directStartError).toBeNull();
		expect(h.effects).toEqual(["clear"]);
	});

	test("a Chat deleted while a Send waits for latest opens no preview for it", async () => {
		const h = await assemblyHarness(async () => Response.json(preview()));
		const latest = Promise.withResolvers<ConversationSummary | null>();
		h.options.ensureLatest = () => latest.promise;
		await h.hook.rerender();
		await h.hook.act(async () => h.hook.current.requestGeneration({ target: { kind: "send", content: "Draft" } }));
		h.options.conversation = null;
		await h.hook.rerender();
		await h.hook.act(async () => latest.resolve(null));
		await flushHook();
		expect(h.hook.current.assembly).toBeNull();
		expect(h.requests).toHaveLength(0);
	});

	test("switching while acceptance waits for latest prevents the network call", async () => {
		const h = await assemblyHarness(async () => Response.json(preview()));
		await h.open();
		const latest = Promise.withResolvers<ConversationSummary>();
		h.options.ensureLatest = () => latest.promise;
		await h.hook.rerender();
		await h.hook.act(async () => h.hook.current.sendPromptPlanPreview());
		await h.switchTo(8);
		await h.switchTo(7);
		await h.hook.act(async () => latest.resolve(conversation()));
		await flushHook();
		expect(h.requests).toHaveLength(1);
		expect(h.effects).toEqual(["clear"]);
	});

	test("acceptance subscribes while the story refresh is still in flight", async () => {
		const h = await assemblyHarness(async ({ url }) => Response.json(url.endsWith("/preview") ? preview() : accepted));
		await h.open();
		const refreshed = Promise.withResolvers<ConversationSummary>();
		h.options.refreshStory = async () => {
			h.effects.push("refresh");
			return refreshed.promise;
		};
		await h.hook.rerender();
		await h.hook.act(async () => h.hook.current.sendPromptPlanPreview());
		await flushHook();
		expect(h.effects).toEqual(["clear", "subscribed", "refresh"]);
		expect(h.targets).toMatchObject([{ conversationId: 7, generationId: 10, messageId: 20, variantId: 30, afterEventId: 0 }]);
	});

	test("preparation cannot reopen a preview after its owner unmounts", async () => {
		const h = await assemblyHarness(async () => Response.json(preview()));
		const latest = Promise.withResolvers<ConversationSummary>();
		h.options.ensureLatest = () => latest.promise;
		await h.hook.rerender();
		await h.hook.act(async () => h.hook.current.requestGeneration({ target: { kind: "send", content: "Draft" } }));
		await h.leave();
		await h.hook.act(async () => latest.resolve(conversation()));
		await flushHook();
		expect(h.requests).toEqual([]);
		expect(h.effects).toEqual([]);
	});

	test("acceptance settling after unmount neither reports acceptance nor restores the draft", async () => {
		const response = Promise.withResolvers<Response>();
		const h = await assemblyHarness(({ url }) => (url.endsWith("/preview") ? Promise.resolve(Response.json(preview())) : response.promise));
		await h.open();
		expect(h.hook.current.assembly?.phase).toBe("ready");
		await h.hook.act(async () => h.hook.current.sendPromptPlanPreview());
		await h.leave();
		await h.hook.act(async () => response.resolve(Response.json(accepted)));
		await flushHook();
		expect(h.effects).toEqual(["clear"]);
	});
});
