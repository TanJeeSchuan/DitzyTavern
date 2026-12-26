import { boxDescriptor } from "../../shared/contract/box";
import { openObservedDatabase, insertBox, insertPassage, pairChat, acceptTestGeneration } from "../test-fixtures/conversation";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { initialWorldClockSetup, worldClockRecord, type WorldClockSetup, type WorldClockRecord } from "../../boxes/world-clock/contract";
import { digestRead } from "../../shared/contract/box-digest";
import { generationPreview, type ConversationAction } from "../../shared/contract/conversation-schema";
import { readRecordSlots, writeAutomaticRecord, writeDigestError } from "../box/records";
import { sha256 } from "../hash";
import { createContract } from ".";
import { advanceRace } from "../../boxes/race/logic-engine";
import { fillRaceField, initialRaceSetup } from "../../boxes/race/shared-data";

const initial = initialWorldClockSetup;

let database: Database;
beforeEach(() => {
	database = openObservedDatabase();
});
afterEach(() => database.close());

const createClockChat = () => pairChat(database, "Clock Chat");

const command = (app: ReturnType<typeof createContract>, id: number, revision: number, action: ConversationAction) =>
	app.handle(
		new Request(`http://localhost/api/conversations/${id}/commands`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ expectedRevision: revision, action }),
		}),
	);

const saveSetup = (app: ReturnType<typeof createContract>, id: number, revision: number, setup: WorldClockSetup) =>
	command(app, id, revision, { type: "set-box-setup", box: "world-clock", setup });

const readClock = async (app: ReturnType<typeof createContract>, id: number) =>
	Value.Decode(
		digestRead(worldClockRecord),
		await (await app.handle(new Request(`http://localhost/api/conversations/${id}/boxes/world-clock`))).json(),
	);

const preview = async (app: ReturnType<typeof createContract>, id: number) => {
	const response = await app.handle(
		new Request(`http://localhost/api/conversations/${id}/generations/preview`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ target: { kind: "send", content: "Look outside." } }),
		}),
	);
	expect(response.status).toBe(200);
	return Value.Decode(generationPreview, await response.json());
};

test("the World Clock runs only while the Chat has it enabled", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const clocked = async () => (await preview(app, chat.id)).promptPlan.blocks.some((block) => block.kind === "box:world-clock");
	expect(await clocked()).toBe(false);
	expect((await command(app, chat.id, chat.revision, { type: "set-box-state", box: "world-clock", state: "enabled" })).status).toBe(200);
	expect(await clocked()).toBe(true);
	expect((await command(app, chat.id, chat.revision + 1, { type: "set-box-state", box: "world-clock", state: "disabled" })).status).toBe(
		200,
	);
	expect(await clocked()).toBe(false);
});

test("the window read folds the selected passages and reports the dock status", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const { messageId, variantId } = insertPassage(database, chat.id, { position: 1, content: "*The lamp* turns.\n\nSlowly." });
	const read = await readClock(app, chat.id);
	expect(read.status).toBe("8:00 AM");
	expect(read.passages).toEqual([
		{
			messageId,
			variantId,
			author: null,
			excerpt: "The lamp turns. Slowly.",
			record: null,
			status: { kind: "missing" },
		},
	]);
});

test("the window read reports a missing Chat", async () => {
	const app = createContract(database);
	const response = await app.handle(new Request("http://localhost/api/conversations/424242/boxes/world-clock"));
	expect(response.status).toBe(404);
	expect(await response.json()).toEqual({ outcome: "not-found" });
});

const passage = "The lamp turns.";
const addPassage = (conversationId: number) => insertPassage(database, conversationId, { position: 1, content: passage });
const digested = (clock: string, variantId: number, record: WorldClockRecord) =>
	writeAutomaticRecord(drizzle(database), boxDescriptor("world-clock"), clock, variantId, record, sha256(passage));

test("an edit makes the automatic result stale, and it still folds", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const clock = insertBox(database, chat.id, "world-clock");
	const { variantId } = addPassage(chat.id);
	digested(clock, variantId, { minutes: 60, weather: "rain" });
	expect((await readClock(app, chat.id)).passages[0]?.status).toEqual({ kind: "fresh" });
	database.run("UPDATE message_variant SET content = ? WHERE id = ?", ["The lamp goes dark.", variantId]);
	const stale = (await readClock(app, chat.id)).passages[0];
	expect(stale?.status).toEqual({ kind: "stale" });
	expect(stale?.record).toEqual({ minutes: 60, weather: "rain" });
});

test("a digest failure counts only for the text it failed on, and a Writer override settles it", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const clock = insertBox(database, chat.id, "world-clock");
	const { messageId, variantId } = addPassage(chat.id);
	writeDigestError(drizzle(database), boxDescriptor("world-clock"), clock, variantId, sha256(passage), "The model refused.");
	const failed = { kind: "failed" as const, error: "The model refused.", stale: false };
	expect((await readClock(app, chat.id)).passages[0]?.status).toEqual(failed);
	const applied = await command(app, chat.id, chat.revision, {
		type: "set-box-record",
		box: "world-clock",
		messageId,
		variantId,
		record: { minutes: 5, weather: null },
		expected: null,
	});
	expect(applied.status).toBe(200);
	expect((await readClock(app, chat.id)).passages[0]?.status).toEqual({ kind: "overridden", automatic: failed });
	database.run("UPDATE message_variant SET content = ? WHERE id = ?", ["The lamp goes dark.", variantId]);
	expect((await readClock(app, chat.id)).passages[0]?.status).toEqual({ kind: "overridden", automatic: { kind: "missing" } });
});

test("a Writer override sets the effective value, survives a later automatic digest, and resets", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const clock = insertBox(database, chat.id, "world-clock");
	const { messageId, variantId } = addPassage(chat.id);
	digested(clock, variantId, { minutes: 60, weather: "rain" });

	const override = { minutes: 600, weather: "clear" as const };
	const applied = await command(app, chat.id, chat.revision, {
		type: "set-box-record",
		box: "world-clock",
		messageId,
		variantId,
		record: override,
		expected: { minutes: 60, weather: "rain" },
	});
	expect(applied.status).toBe(200);
	expect((await readClock(app, chat.id)).passages[0]).toMatchObject({
		record: override,
		status: { kind: "overridden", automatic: { kind: "fresh" } },
	});
	// @approved
	//  The override changes the folded clock and never the passage's prose.
	expect((await readClock(app, chat.id)).status).toMatch(/^6:00 PM/);
	expect(database.query<{ content: string }, [number]>("SELECT content FROM message_variant WHERE id = ?").get(variantId)?.content).toBe(
		"The lamp turns.",
	);

	// @approved
	//  A digest still in flight lands after the override and may only fill
	//  `automatic`; the effective value stays the Writer's.
	digested(clock, variantId, { minutes: 120, weather: "storm" });
	expect((await readClock(app, chat.id)).passages[0]).toMatchObject({ record: override, status: { kind: "overridden" } });

	const revision: number = (await applied.json()).conversation.revision;
	const reset = await command(app, chat.id, revision, { type: "reset-box-record", box: "world-clock", messageId, variantId });
	expect(reset.status).toBe(200);
	expect((await readClock(app, chat.id)).passages[0]).toMatchObject({
		record: { minutes: 120, weather: "storm" },
		status: { kind: "fresh" },
	});
});

test("an override is refused once a digest changed the record it replaces, or wrote one where it read none", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const clock = insertBox(database, chat.id, "world-clock");
	const { messageId, variantId } = addPassage(chat.id);
	const read = { minutes: 60, weather: "rain" as const };
	digested(clock, variantId, read);
	digested(clock, variantId, { minutes: 120, weather: "storm" });
	const override = {
		type: "set-box-record" as const,
		box: "world-clock" as const,
		messageId,
		variantId,
		record: { minutes: 600, weather: "clear" as const },
	};
	const refusal = { outcome: "invalid", reason: "This record changed since you read it. Review it before changing it again." };
	expect(await (await command(app, chat.id, chat.revision, { ...override, expected: read })).json()).toEqual(refusal);
	expect(await (await command(app, chat.id, chat.revision, { ...override, expected: null })).json()).toEqual(refusal);
	expect((await command(app, chat.id, chat.revision, { ...override, expected: { minutes: 120, weather: "storm" } })).status).toBe(200);
	expect((await readClock(app, chat.id)).passages[0]).toMatchObject({ record: override.record, status: { kind: "overridden" } });
});

test("a Variant still generating takes no Writer override, so its own record can land when it settles", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	insertBox(database, chat.id, "race");
	const accepted = acceptTestGeneration(
		database,
		chat,
		{ kind: "send", expectedRevision: chat.revision, content: "Go." },
		{
			seed: "override-seed",
			timestamp: "2026-08-27T00:00:00.000Z",
		},
	);
	const setup = { ...initialRaceSetup, raceId: "race-a", phase: "running" as const, slots: fillRaceField([], [], "field") };
	const record = advanceRace({ setup, state: null, seed: "stretch", intent: "respond", moves: [] })?.record;
	if (record === undefined) throw new Error("The Stretch produced no record.");
	const { messageId, provisionalVariantId: variantId, conversation } = accepted;
	const response = await command(app, chat.id, conversation.revision, {
		type: "set-box-record",
		box: "race",
		messageId,
		variantId,
		record,
		expected: null,
	});
	expect(await response.json()).toEqual({
		outcome: "invalid",
		reason: "This Variant is still generating. Override its record once it settles.",
	});
});

test("an override outside the Box record schema is refused", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const clock = insertBox(database, chat.id, "world-clock");
	const { messageId, variantId } = addPassage(chat.id);
	const response = await command(app, chat.id, chat.revision, {
		type: "set-box-record",
		box: "world-clock",
		messageId,
		variantId,
		record: { minutes: -5, weather: "storm" },
		expected: null,
	});
	expect(response.status).toBe(422);
	expect(readRecordSlots(drizzle(database), "world-clock", worldClockRecord, clock, [variantId]).size).toBe(0);
});

test("an unknown Box id is not found by the Box routes and fails each Box command before anything is written", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	for (const path of [
		`/api/conversations/${chat.id}/boxes/nope`,
		`/api/conversations/${chat.id}/boxes/nope/status`,
		"/api/boxes/nope/decision-settings",
	]) {
		expect((await app.handle(new Request(`http://localhost${path}`))).status).toBe(404);
	}
	expect(
		(await app.handle(new Request(`http://localhost/api/conversations/${chat.id}/boxes/nope/catch-up`, { method: "POST" }))).status,
	).toBe(404);
	expect(
		(
			await app.handle(
				new Request("http://localhost/api/boxes/nope/decision-settings/commands", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						type: "apply",
						expectedRevision: 0,
						decisionProfileId: null,
						decisionModel: "",
						decisionStateTokenLimit: 16000,
					}),
				}),
			)
		).status,
	).toBe(404);
	for (const action of [
		{ type: "set-box-state", box: "nope", state: "enabled" },
		{ type: "set-box-setup", box: "nope", setup: "" },
		{
			type: "commit-box",
			box: "nope",
			writes: [{ owner: { type: "library" }, key: "note", value: "{}" }],
			expected: [{ owner: { type: "library" }, key: "note", revision: 0 }],
		},
	] satisfies ConversationAction[]) {
		const response = await command(app, chat.id, chat.revision, action);
		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({ outcome: "invalid", reason: "There is no nope Box." });
	}
	expect(
		database
			.query(
				"SELECT namespace FROM conversation_data WHERE namespace = 'box:nope' UNION SELECT namespace FROM library_data WHERE namespace = 'box:nope'",
			)
			.all(),
	).toEqual([]);
});

test("a setup outside its Box's setup schema is refused before anything is written", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	insertBox(database, chat.id, "world-clock");
	const response = await command(app, chat.id, chat.revision, {
		type: "set-box-setup",
		box: "world-clock",
		setup: { ...initial, climate: "lava" },
	});
	expect(response.status).toBe(422);
	expect(await response.json()).toEqual({ outcome: "invalid", reason: "The World Clock setup does not match its schema." });
	expect((await (await app.handle(new Request(`http://localhost/api/conversations/${chat.id}`))).json()).boxSetups["world-clock"]).toEqual(
		initial,
	);
});

test("Moves outside their Box's Move schema, or for a Box that takes none, are refused before a Generation is captured", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	insertBox(database, chat.id, "phone");
	const send = async (moves: Readonly<Record<string, readonly object[]>>) =>
		(
			await app.handle(
				new Request(`http://localhost/api/conversations/${chat.id}/generations/preview`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ target: { kind: "send", content: "Hello.", moves } }),
				}),
			)
		).json();
	expect(await send({ phone: [{ to: "Maren" }] })).toEqual({ outcome: "invalid", reason: "The Phone Moves do not match their schema." });
	expect(await send({ "world-clock": [{}] })).toEqual({ outcome: "invalid", reason: "No world-clock Box takes Moves." });
});

test("setup is refused while the Box is absent and kept while it is disabled", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const absent = await saveSetup(app, chat.id, chat.revision, { ...initial, era: "BE" });
	expect(absent.status).toBe(422);
	expect(await absent.json()).toEqual({ outcome: "invalid", reason: "The world-clock Box is not in this Chat." });
	const setup = async () =>
		(await (await app.handle(new Request(`http://localhost/api/conversations/${chat.id}`))).json()).boxSetups["world-clock"];
	insertBox(database, chat.id, "world-clock");
	expect(await setup()).toEqual(initial);
	expect((await command(app, chat.id, chat.revision, { type: "set-box-state", box: "world-clock", state: "disabled" })).status).toBe(200);
	expect((await saveSetup(app, chat.id, chat.revision + 1, { ...initial, era: "BE" })).status).toBe(200);
	expect(await setup()).toEqual({ ...initial, era: "BE" });
});

test("Box data cannot reach the host's Decision Model settings for that Box", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	insertBox(database, chat.id, "world-clock");
	const written = await command(app, chat.id, chat.revision, {
		type: "commit-box",
		box: "world-clock",
		writes: [{ owner: { type: "library" }, key: "decision", value: "{}" }],
		expected: [{ owner: { type: "library" }, key: "decision", revision: 0 }],
	});
	expect(written.status).toBe(200);
	const settings = await app.handle(new Request("http://localhost/api/boxes/world-clock/decision-settings"));
	expect(settings.status).toBe(200);
	expect(await settings.json()).toMatchObject({ decisionModel: "", revision: 0 });
});

test("an impossible calendar date is rejected instead of rolling into the next month", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	insertBox(database, chat.id, "world-clock");
	const response = await saveSetup(app, chat.id, chat.revision, { ...initial, start: "2025-02-31T08:00" });
	expect(response.status).toBe(422);
	expect(await response.json()).toEqual({ outcome: "invalid", reason: "Enter a real calendar date and time, such as 2025-06-01T08:00." });
	expect((await readClock(app, chat.id)).status).toBe("8:00 AM");
});

test("a passage whose prose was cleared leaves the timeline but keeps its record in the status, as in the prompt", async () => {
	const chat = createClockChat();
	const app = createContract(database);
	const clock = insertBox(database, chat.id, "world-clock");
	const { variantId } = addPassage(chat.id);
	digested(clock, variantId, { minutes: 60, weather: null });
	database.run("UPDATE message_variant SET content = '' WHERE id = ?", [variantId]);
	const read = await readClock(app, chat.id);
	expect(read.passages).toEqual([]);
	expect(read.status).toBe("9:00 AM");
	expect(await (await app.handle(new Request(`http://localhost/api/conversations/${chat.id}/boxes/world-clock/status`))).json()).toEqual({
		status: "9:00 AM",
	});
});
