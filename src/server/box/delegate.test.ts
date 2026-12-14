import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { DEFAULT_BOX_DELEGATE, boxDescriptor, boxRecordSchema } from "../../shared/contract/box";
import { createConnectionSettingsModule } from "../connection-settings";
import { initializeConnectionSecretKey } from "../connection-secrets";
import { key, profile } from "../contract/prompt-preset-test-fixtures";
import { insertBox, openObservedDatabase, setBoxState, pairChat } from "../test-fixtures/conversation";
import { DELEGATE_PROMPT_BYTES, DELEGATE_STEPS, runDelegateAgent } from "./delegate";
import { applyBoxDelegateSettings, readBoxDelegateSettings, resolveBoxDelegate } from "./delegate-settings";
import { prepareBoxDigests, queueBoxDigest, readBoxCatchUp, readDelegate, startBoxCatchUp, startBoxDigests } from "./digest";
import { createBoxWindowRoutes } from "../contract/box-window";
import { readRecordSlots, writeAutomaticRecord, writeDigestError } from "./records";
import { sha256 } from "../hash";
import { builtInBoxes, loadBoxes } from "./registry";

// @approved
//  The delegate's model, a localhost fake speaking Chat Completions: each
// request takes the next scripted reply, a call to `apply` with its
// arguments or plain text, and a reply may be held until the test releases
// it. Each request's body is kept, so a test reads the prompt it carried.
type Reply =
	| { readonly apply: unknown }
	| { readonly calls: readonly string[] }
	| { readonly text: string; readonly finish?: string }
	| { readonly held: Promise<void>; readonly then: Reply };
const replies: Reply[] = [];
const bodies: { readonly messages: readonly { readonly role: string; readonly content: unknown }[] }[] = [];
type Delta = {
	readonly role?: "assistant";
	readonly content?: string;
	readonly tool_calls?: readonly {
		readonly index: number;
		readonly id: string;
		readonly type: "function";
		readonly function: { readonly name: string; readonly arguments: string };
	}[];
};
const chunk = (delta: Delta, finish: string | null) =>
	`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 0, model: "stage-1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const answer = async (reply: Reply | undefined): Promise<Response> => {
	if (reply === undefined) return new Response("No reply scripted.", { status: 500 });
	if ("held" in reply) {
		await reply.held;
		return await answer(reply.then);
	}
	const chunks =
		"text" in reply
			? [chunk({ role: "assistant", content: reply.text }, null), chunk({}, reply.finish ?? "stop")]
			: "calls" in reply
				? [
						chunk(
							{
								role: "assistant",
								tool_calls: reply.calls.map((name, index) => ({
									index,
									id: `call_${bodies.length}_${index}`,
									type: "function" as const,
									function: { name, arguments: "{}" },
								})),
							},
							null,
						),
						chunk({}, "tool_calls"),
					]
				: [
						chunk(
							{
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: `call_${bodies.length}`,
										type: "function",
										function: { name: "apply", arguments: JSON.stringify(reply.apply) },
									},
								],
							},
							null,
						),
						chunk({}, "tool_calls"),
					];
	return new Response(`${chunks.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		bodies.push(await request.json());
		return await answer(replies.shift());
	},
});
/** @approved One successful delegate run: the batch, then the text that ends the turn. */
const applies = (...operations: { readonly kind: string; readonly prop: string }[]): Reply[] => [
	{ apply: { operations } },
	{ text: "Done." },
];
const promptOf = (index: number) => JSON.stringify(bodies[index]?.messages.at(-1)?.content);

const scratch = join(import.meta.dir, "../../../.scratch");
let plugins: string;
beforeAll(async () => {
	mkdirSync(scratch, { recursive: true });
	plugins = mkdtempSync(join(scratch, "delegate-job-"));
	cpSync(join(import.meta.dir, "../../../e2e/fixtures/boxes/scene"), join(plugins, "scene"), { recursive: true });
	mkdirSync(join(plugins, "gate"));
	const typebox = JSON.stringify(Bun.resolveSync("@sinclair/typebox", import.meta.dir));
	writeFileSync(
		join(plugins, "gate", "shared-descriptor.ts"),
		`import { Type } from ${typebox};
		export default { id: "gate", sdk: 2, label: "Gate", summary: "Counts what it is asked for.", role: "system", startsEnabled: false, instructions: "", alwaysRender: true,
			record: Type.Object({ count: Type.Integer() }),
			delegate: { tag: "gate", summary: "", description: "", off: "", operations: Type.Array(Type.Object({ kind: Type.String(), prop: Type.String() }), { maxItems: 4 }) } };`,
	);
	writeFileSync(
		join(plugins, "gate", "server.ts"),
		`export default {
		records: { initial: 0, fold: (_, { count }) => count },
		read: () => null,
		delegate: { apply: async ({ operations }) => {
			globalThis.delegateEntered?.();
			if (operations.length === 1) await globalThis.delegateGate;
			return { count: operations.length };
		} },
	};`,
	);
	await loadBoxes([builtInBoxes, plugins]);
});
afterAll(async () => {
	await server.stop(true);
	rmSync(plugins, { recursive: true, force: true });
	await loadBoxes([builtInBoxes]);
});

let database: Database;
let stop: (() => Promise<void>) | undefined;
beforeEach(() => {
	initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.from(key).toString("base64") } });
	database = openObservedDatabase();
	replies.length = 0;
	bodies.length = 0;
});
afterEach(async () => {
	await stop?.();
	stop = undefined;
	database.close();
});

/** @approved A Chat holding the Scene, with the delegate set to the fake model at `requestUrl`, and the queue running. */
const sceneChat = (requestUrl = `http://127.0.0.1:${server.port}/v1/`, box = "scene", applyMs?: number) => {
	const chat = pairChat(database, "Stage");
	setBoxState(database, chat.id, "memory", "absent");
	const instance = insertBox(database, chat.id, box);
	const connections = createConnectionSettingsModule(database, { masterKey: key });
	const profileId = connections
		.createProfile({
			expectedRevision: connections.get().revision,
			profile: { ...profile, displayName: "Stage", requestUrl },
			credential: "stage-secret",
		})
		.profiles.find(({ displayName }) => displayName === "Stage")!.id; // @approved The profile was just created.
	applyBoxDelegateSettings(database, box, {
		type: "apply",
		expectedRevision: readBoxDelegateSettings(database, box).revision,
		profileId,
		model: "stage-1",
	});
	stop = startBoxDigests(database, { applyMs });
	const slot = (variantId: number) =>
		readRecordSlots(drizzle(database), box, boxRecordSchema(boxDescriptor(box)), instance, [variantId]).get(variantId);
	return { chat, instance, slot };
};

const resolveReady = () => {
	const setting = resolveBoxDelegate(database, "scene");
	if (setting.kind !== "ready") throw new Error("The Scene's delegate setting did not resolve.");
	return setting;
};

const addPassage = (conversationId: number, position: number, content: string): number => {
	const message = database
		.query<{ id: number }, [number, number]>(
			"INSERT INTO messages (conversation_id, position, timestamp) VALUES (?, ?, '2026-01-01') RETURNING id",
		)
		.get(conversationId, position)!; // @approved RETURNING answers the inserted row.
	return database
		.query<{ id: number }, [number, string]>(
			"INSERT INTO message_variant (message_id, position, content, timestamp, selected) VALUES (?, 0, ?, '2026-01-01', 1) RETURNING id",
		)
		.get(message.id, content)!.id; // @approved RETURNING answers the inserted row.
};
const edit = (variantId: number, content: string) =>
	database.query("UPDATE message_variant SET content = ? WHERE id = ?").run(content, variantId);
const touch = (conversationId: number, ...variantIds: number[]) =>
	prepareBoxDigests(database, { conversationId, touchedVariantIds: variantIds, removedVariantIds: [] })();
const settled = async (condition: () => boolean) => {
	for (let attempt = 0; attempt < 2000 && !condition(); attempt += 1) await Bun.sleep(2);
	if (!condition()) throw new Error("The condition never became true.");
};

test("a tagged passage runs its delegate once and lands its record; an untagged one gets no job", async () => {
	const { chat, slot } = sceneChat();
	const quiet = addPassage(chat.id, 1, "The hall is quiet.");
	const tagged = addPassage(chat.id, 2, "Maren waits. <scene>put the lantern on the table</scene>");
	replies.push(...applies({ kind: "place", prop: "lantern" }));
	touch(chat.id, quiet, tagged);
	await settled(() => slot(tagged)?.automatic !== undefined);
	expect(slot(tagged)?.automatic).toEqual({ props: ["lantern"] });
	expect(slot(quiet)).toBeUndefined();
	expect(readDelegate(database, chat.id, "scene")?.landed).toBe(1);
	expect(bodies).toHaveLength(2);
	expect(promptOf(0)).toContain("put the lantern on the table");
	touch(chat.id, tagged);
	await Bun.sleep(50);
	expect(bodies).toHaveLength(2);
});

test("only a host default queues a tagged passage and lands its delegate record", async () => {
	const { chat, slot } = sceneChat();
	const { profileId, model } = readBoxDelegateSettings(database, "scene");
	applyBoxDelegateSettings(database, DEFAULT_BOX_DELEGATE, { type: "apply", expectedRevision: 0, profileId, model });
	applyBoxDelegateSettings(database, "scene", {
		type: "apply",
		expectedRevision: readBoxDelegateSettings(database, "scene").revision,
		profileId: null,
		model: "",
	});
	const passage = addPassage(chat.id, 1, "<scene>place the lantern</scene>");
	replies.push(...applies({ kind: "place", prop: "lantern" }));
	touch(chat.id, passage);
	await settled(() => slot(passage)?.automatic !== undefined);
	expect(slot(passage)?.automatic).toEqual({ props: ["lantern"] });
	expect(bodies).toHaveLength(2);
});

test("the notice counts only tagged passages without a current record or failure, and exposes catch-up progress", async () => {
	const { chat, instance } = sceneChat();
	const missing = addPassage(chat.id, 1, "<scene>place a lantern</scene>");
	const fresh = addPassage(chat.id, 2, "<scene>place a table</scene>");
	const failed = addPassage(chat.id, 3, "<scene>place a chair</scene>");
	addPassage(chat.id, 4, "The hall is quiet.");
	addPassage(chat.id, 5, "<scene> </scene> <scene><scene>nested</scene></scene>");
	const stale = addPassage(chat.id, 6, "<scene>place a lamp</scene>");
	const descriptor = boxDescriptor("scene");
	writeAutomaticRecord(drizzle(database), descriptor, instance, fresh, { props: ["table"] }, sha256("<scene>place a table</scene>"));
	writeDigestError(drizzle(database), descriptor, instance, failed, sha256("<scene>place a chair</scene>"), "Cannot place chair.");
	writeAutomaticRecord(drizzle(database), descriptor, instance, stale, { props: ["old lamp"] }, sha256("<scene>place an old lamp</scene>"));
	expect(readDelegate(database, chat.id, "scene")).toMatchObject({ pending: 2, landed: 1, catchUp: null, failed: { variantId: failed } });
	const held = Promise.withResolvers<void>();
	replies.push(
		{ held: held.promise, then: { apply: { operations: [{ kind: "place", prop: "lantern" }] } } },
		{ text: "Done." },
		...applies({ kind: "place", prop: "chair" }),
		...applies({ kind: "place", prop: "lamp" }),
	);
	try {
		startBoxCatchUp(database, chat.id, "scene");
		expect(readDelegate(database, chat.id, "scene")?.catchUp).toEqual({ total: 3, remaining: 3, failed: 0 });
	} finally {
		held.resolve();
	}
	await settled(() => readDelegate(database, chat.id, "scene")?.landed === 4);
	expect(readDelegate(database, chat.id, "scene")).toMatchObject({ pending: 0, catchUp: null, failed: null });
	expect(readRecordSlots(drizzle(database), "scene", boxRecordSchema(descriptor), instance, [missing]).get(missing)?.automatic).toEqual({
		props: ["lantern"],
	});
});

test("two tagged passages run in order, the second seeing the first's record", async () => {
	const { chat, slot } = sceneChat();
	const first = addPassage(chat.id, 1, "<scene>light the lantern</scene>");
	const second = addPassage(chat.id, 2, "<scene>set the table</scene>");
	const release = Promise.withResolvers<void>();
	replies.push(
		{ held: release.promise, then: { apply: { operations: [{ kind: "place", prop: "lantern" }] } } },
		{ text: "Done." },
		...applies({ kind: "place", prop: "table" }),
	);
	touch(chat.id, second, first);
	await settled(() => bodies.length === 1);
	await Bun.sleep(30);
	expect(bodies).toHaveLength(1);
	expect(promptOf(0)).toContain("light the lantern");
	release.resolve();
	await settled(() => slot(second)?.automatic !== undefined);
	expect(promptOf(2)).toContain(JSON.stringify(JSON.stringify(["lantern"])).slice(1, -1));
	expect(slot(second)?.automatic).toEqual({ props: ["lantern", "table"] });
});

test("an edit runs the passage again on the state before it, never its own record, and leaves a later passage alone; a retry runs only the failed passage", async () => {
	const { chat, slot } = sceneChat();
	const first = addPassage(chat.id, 1, "<scene>light the lantern</scene>");
	const second = addPassage(chat.id, 2, "<scene>set the table</scene>");
	replies.push(...applies({ kind: "place", prop: "lantern" }), ...applies({ kind: "place", prop: "table" }));
	touch(chat.id, first, second);
	await settled(() => slot(second)?.automatic !== undefined);
	edit(first, "<scene>light the lantern again</scene>");
	replies.push(...applies({ kind: "place", prop: "lantern" }));
	touch(chat.id, first);
	await settled(() => slot(first)?.source === sha256("<scene>light the lantern again</scene>"));
	await Bun.sleep(30);
	expect(promptOf(4)).toContain("State before the passage, as JSON:\\n[]");
	expect(slot(first)?.automatic).toEqual({ props: ["lantern"] });
	expect(bodies).toHaveLength(6);

	edit(first, "<scene>light the lantern once more</scene>");
	replies.push({ text: "I will not." });
	touch(chat.id, first);
	await settled(() => slot(first)?.error !== undefined);
	replies.push(...applies({ kind: "place", prop: "lantern" }));
	queueBoxDigest(database, chat.id, "scene", { variantId: first });
	await settled(() => slot(first)?.error === undefined);
	await Bun.sleep(30);
	expect(bodies).toHaveLength(9);
	expect(slot(second)?.automatic).toEqual({ props: ["lantern", "table"] });
});

const failure = async (scripted: readonly Reply[], content = "<scene>put the lantern on the table</scene>") => {
	const { chat, slot } = sceneChat();
	const passage = addPassage(chat.id, 1, content);
	replies.push(...scripted);
	touch(chat.id, passage);
	await settled(() => slot(passage)?.error !== undefined);
	expect(slot(passage)?.automatic).toBeUndefined();
	return slot(passage)?.error?.message;
};

test("a batch outside the operations goes back to the model, and an agent that never sends a valid one fails with the batch's reason", async () => {
	expect(await failure([{ apply: { operations: [{ kind: "burn", prop: "lantern" }] } }, { text: "Done." }])).toBe(
		"The delegate's batch is invalid at /operations/0: Expected union value.",
	);
});

test("a second apply fails the run", async () => {
	expect(await failure([{ apply: { operations: [] } }, { apply: { operations: [] } }])).toBe("The delegate called apply a second time.");
});

test("an agent that ends without apply fails the run", async () => {
	expect(await failure([{ text: "The lantern is lovely." }])).toBe("The delegate ended without calling apply.");
});

test(`model requests and tool calls past ${DELEGATE_STEPS} steps fail the run`, async () => {
	expect(await failure(Array.from({ length: 10 }, () => ({ apply: { operations: [{ kind: "burn", prop: "lantern" }] } })))).toBe(
		`The delegate passed its ${DELEGATE_STEPS}-step limit.`,
	);
	expect(bodies).toHaveLength(5);
});

test("state over the prompt limit fails the run before any request, rather than cut short", async () => {
	sceneChat();
	const { options } = resolveReady();
	const state = Array.from({ length: DELEGATE_PROMPT_BYTES / 4 }, (_, index) => `prop ${index}`);
	const run = runDelegateAgent({
		options,
		label: "Scene",
		summary: "",
		operations: boxDescriptor("scene").delegate!.operations,
		passage: "<scene>tidy up</scene>",
		request: "tidy up",
		state,
		signal: new AbortController().signal,
	}); // @approved The Scene delegates.
	await expect(run).rejects.toThrow("The delegate's prompt is over its 64 KiB limit, and its state is not cut short to fit.");
	expect(bodies).toHaveLength(0);
});

test("a reducer that throws fails the run with its message", async () => {
	expect(await failure(applies({ kind: "remove", prop: "lantern" }))).toBe(
		"The scene Box's delegate.apply threw Error: There is no lantern on stage.",
	);
});

test("an edit while the delegate runs drops its result, and the new text runs instead", async () => {
	const { chat, slot } = sceneChat();
	const passage = addPassage(chat.id, 1, "<scene>light the lantern</scene>");
	const release = Promise.withResolvers<void>();
	replies.push({ held: release.promise, then: { apply: { operations: [{ kind: "place", prop: "lantern" }] } } });
	touch(chat.id, passage);
	await settled(() => bodies.length === 1);
	edit(passage, "<scene>set the table</scene>");
	replies.push(...applies({ kind: "place", prop: "table" }));
	touch(chat.id, passage);
	await settled(() => slot(passage)?.automatic !== undefined);
	release.resolve();
	await Bun.sleep(50);
	expect(slot(passage)?.automatic).toEqual({ props: ["table"] });
});

test("without a delegate setting nothing runs; a broken one fails each run with its reason, which the notice read shows", async () => {
	const { chat, slot } = sceneChat("http://192.168.1.4:8080/v1/");
	const passage = addPassage(chat.id, 1, "<scene>light the lantern</scene>");
	touch(chat.id, passage);
	await settled(() => slot(passage)?.error !== undefined);
	const reason = "Stage uses HTTP; an agent sends HTTP only to localhost, so use HTTPS.";
	expect(readDelegate(database, chat.id, "scene")).toEqual({
		setting: { kind: "broken", reason },
		landed: 0,
		pending: 0,
		catchUp: null,
		failed: { messageId: expect.any(Number), variantId: passage, number: 1, error: reason },
	});

	applyBoxDelegateSettings(database, "scene", {
		type: "apply",
		expectedRevision: readBoxDelegateSettings(database, "scene").revision,
		profileId: null,
		model: "",
	});
	const later = addPassage(chat.id, 2, "<scene>set the table</scene>");
	touch(chat.id, later);
	startBoxCatchUp(database, chat.id, "scene");
	await Bun.sleep(50);
	expect(slot(later)).toBeUndefined();
	expect(bodies).toHaveLength(0);
	expect(readDelegate(database, chat.id, "scene")?.setting).toEqual({ kind: "off" });
});

test("catch-up queues only tagged passages without a record, and the retry route answers with the notice read", async () => {
	const { chat, slot } = sceneChat();
	addPassage(chat.id, 1, "The hall is quiet.");
	const first = addPassage(chat.id, 2, "<scene>light the lantern</scene>");
	const second = addPassage(chat.id, 3, "<scene>set the table</scene>");
	replies.push(...applies({ kind: "place", prop: "lantern" }), ...applies({ kind: "place", prop: "table" }));
	startBoxCatchUp(database, chat.id, "scene");
	expect(readBoxCatchUp(database, chat.id, "scene")).toEqual({ total: 2, remaining: 2, failed: 0 });
	await settled(() => slot(second)?.automatic !== undefined);
	expect(slot(first)?.automatic).toEqual({ props: ["lantern"] });
	const retried = await createBoxWindowRoutes(database).handle(
		new Request(`http://localhost/api/conversations/${chat.id}/boxes/scene/digest`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ variantId: first }),
		}),
	);
	expect(await retried.json()).toEqual({ setting: { kind: "ready" }, landed: 2, pending: 0, catchUp: null, failed: null });
	await Bun.sleep(30);
	expect(bodies).toHaveLength(4);
});

test("a turn that applies a batch but is cut off before it ends commits nothing", async () => {
	expect(
		await failure([
			{ apply: { operations: [{ kind: "place", prop: "lantern" }] } },
			{ text: "And then", finish: "length" },
			{ text: "And then", finish: "length" },
			{ text: "And then", finish: "length" },
		]),
	).toBe("The delegate's turn ended without finishing (max_output_tokens).");
});

test("a dropped job keeps its Chat and Box's lane until it settles, so its replacement never runs beside it", async () => {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	Object.assign(globalThis, { delegateGate: gate.promise, delegateEntered: entered.resolve });
	try {
		const { chat, slot } = sceneChat(undefined, "gate");
		const passage = addPassage(chat.id, 1, "<gate>count one</gate>");
		replies.push(...applies({ kind: "place", prop: "a" }), ...applies({ kind: "place", prop: "a" }, { kind: "place", prop: "b" }));
		touch(chat.id, passage);
		await entered.promise;
		edit(passage, "<gate>count two</gate>");
		touch(chat.id, passage);
		await Bun.sleep(50);
		expect(bodies).toHaveLength(2);
		gate.resolve();
		await settled(() => slot(passage)?.automatic !== undefined);
		expect(slot(passage)?.automatic).toEqual({ count: 2 });
	} finally {
		gate.resolve();
		Object.assign(globalThis, { delegateGate: undefined, delegateEntered: undefined });
	}
});

test("editing a landed request away removes its record, so later passages no longer fold it", async () => {
	const { chat, slot } = sceneChat();
	const first = addPassage(chat.id, 1, "<scene>light the lantern</scene>");
	replies.push(...applies({ kind: "place", prop: "lantern" }));
	touch(chat.id, first);
	await settled(() => slot(first)?.automatic !== undefined);
	edit(first, "Maren lights it herself.");
	touch(chat.id, first);
	expect(slot(first)).toBeUndefined();
	const second = addPassage(chat.id, 2, "<scene>set the table</scene>");
	replies.push(...applies({ kind: "place", prop: "table" }));
	touch(chat.id, second);
	await settled(() => slot(second)?.automatic !== undefined);
	expect(promptOf(2)).toContain("State before the passage, as JSON:\\n[]");
	expect(slot(second)?.automatic).toEqual({ props: ["table"] });
});

test("editing a running passage's tag away drops its run, so a later passage runs without waiting for it", async () => {
	const { chat, slot } = sceneChat();
	const first = addPassage(chat.id, 1, "<scene>light the lantern</scene>");
	const second = addPassage(chat.id, 2, "<scene>set the table</scene>");
	replies.push({ held: new Promise<void>(() => {}), then: { text: "Never." } });
	touch(chat.id, first, second);
	await settled(() => bodies.length === 1);
	replies.push(...applies({ kind: "place", prop: "table" }));
	edit(first, "Maren lights it herself.");
	touch(chat.id, first);
	await settled(() => slot(second)?.automatic !== undefined);
	expect(slot(second)?.automatic).toEqual({ props: ["table"] });
	expect(slot(first)).toBeUndefined();
});

test("a reducer that never settles fails its run at the deadline, holding the lane until then, and the next passage runs after it", async () => {
	Object.assign(globalThis, { delegateGate: new Promise<void>(() => {}) });
	try {
		const { chat, slot } = sceneChat(undefined, "gate", 200);
		const first = addPassage(chat.id, 1, "<gate>count one</gate>");
		const second = addPassage(chat.id, 2, "<gate>count two</gate>");
		replies.push(...applies({ kind: "place", prop: "a" }), ...applies({ kind: "place", prop: "a" }, { kind: "place", prop: "b" }));
		touch(chat.id, first, second);
		await settled(() => bodies.length === 2);
		await Bun.sleep(100);
		expect(bodies).toHaveLength(2);
		await settled(() => slot(second)?.automatic !== undefined);
		expect(slot(first)?.error?.message).toBe("The gate Box's delegate.apply did not settle within 0.2 s.");
		expect(slot(second)?.automatic).toEqual({ count: 2 });
	} finally {
		Object.assign(globalThis, { delegateGate: undefined });
	}
});

test("stopping the queue does not wait for a reducer that never settles", async () => {
	const entered = Promise.withResolvers<void>();
	Object.assign(globalThis, { delegateGate: new Promise<void>(() => {}), delegateEntered: entered.resolve });
	try {
		const { chat } = sceneChat(undefined, "gate");
		const passage = addPassage(chat.id, 1, "<gate>count one</gate>");
		replies.push(...applies({ kind: "place", prop: "a" }));
		touch(chat.id, passage);
		await entered.promise;
		const started = performance.now();
		await stop?.();
		stop = undefined;
		expect(performance.now() - started).toBeLessThan(1_000);
	} finally {
		Object.assign(globalThis, { delegateGate: undefined, delegateEntered: undefined });
	}
});

test("calls to tools the agent does not have count against the step cap too", async () => {
	expect(await failure([{ calls: Array.from({ length: 11 }, () => "look_around") }, ...applies({ kind: "place", prop: "lantern" })])).toBe(
		`The delegate passed its ${DELEGATE_STEPS}-step limit.`,
	);
});
