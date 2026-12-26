import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { completionReply } from "../test-fixtures/completion-reply";
import { basename, join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { authoringSessions, type AuthoringMeta } from "../../shared/contract/authoring";
import { builtInBoxes, loadBoxes } from "../box/registry";
import { authoringServer, type Body } from "../test-fixtures/authoring";

type Message = { readonly role: string; readonly content: unknown };
/** @approved A scenario whose input passes the 64 KiB the panel is sent of a tool call's input: five turns of 15,000 characters of prose. */
const longScenario = {
	cast: ["Writer", "Mara"],
	seed: "long",
	turns: Array.from({ length: 5 }, (_, index) => ({ prose: String(index).repeat(15_000) })),
};
// @approved
//  Runs `act` against an authoring server whose fake model answers each
// request with "Answer <n>.", except "Write CSS.", which it answers by
// calling write_css, and "Hold.", which it answers once `release` is
// called, and records the messages each request sent.
// `restart` stops the server's sessions and builds a new one on the same
// folder, sweeping it as the app does at startup.
const withAuthoring = async (
	act: (server: {
		readonly root: string;
		readonly sent: readonly (readonly Message[])[];
		readonly request: (method: string, path: string, body?: Body) => Promise<Response>;
		readonly start: () => Promise<string>;
		readonly prompt: (session: string, text: string) => Promise<string>;
		readonly restart: () => Promise<void>;
		readonly profileId: number;
		readonly release: () => void;
	}) => Promise<void>,
) => {
	const sent: (readonly Message[])[] = [];
	const hold = Promise.withResolvers<void>();
	const server = authoringServer(async (request) => {
		const body: { readonly messages: readonly Message[] } = await request.json();
		sent.push(body.messages);
		const asked = body.messages.at(-1)?.content;
		if (asked === "Hold.") await hold.promise;
		if (asked === "Write CSS.")
			return completionReply({ calls: [{ name: "write_css", arguments: JSON.stringify({ content: "p { margin: 0; }" }) }] });
		if (asked === "Run a long scenario.")
			return completionReply({ calls: [{ name: "run_scenario", arguments: JSON.stringify(longScenario) }] });
		return completionReply({ text: `Answer ${sent.length}.` });
	});
	try {
		await act({
			...server,
			sent,
			release: () => hold.resolve(),
			prompt: async (session, text) => await (await server.request("POST", `/api/authoring/sessions/${session}/prompts`, { text })).text(),
		});
	} finally {
		hold.resolve();
		await server.close();
	}
};
const open = (request: (method: string, path: string, body?: Body) => Promise<Response>, session: string, profileId: number) =>
	request("POST", `/api/authoring/sessions/${session}/open`, { profileId, model: "coder-1", steps: 40 });
const listed = async (request: (method: string, path: string) => Promise<Response>) => {
	const answer: unknown = await (await request("GET", "/api/authoring/sessions")).json();
	if (!Value.Check(authoringSessions, answer)) throw new Error(`Not a session list: ${JSON.stringify(answer)}`);
	return answer.sessions;
};
const logTypes = async (request: (method: string, path: string) => Promise<Response>, session: string) =>
	(await (await request("GET", `/api/authoring/sessions/${session}/log`)).text())
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const entry: { readonly type: string; readonly text?: string; readonly delta?: string } = JSON.parse(line);
			return entry.text ?? entry.delta ?? entry.type;
		});

// @approved
//  A restored agent that lost its conversation would send the second message
// alone; a log that missed the stream would replay nothing; tools not bound
// again to the kept candidate would fail the first tool call after restore.
test("a session survives a restart: the agent resumes from its checkpoint, its tools write the kept candidate, and its log replays both turns", () =>
	withAuthoring(async ({ root, request, start, prompt, restart, sent, profileId }) => {
		const session = await start();
		await prompt(session, "First.");
		await restart();
		expect((await open(request, session, profileId)).status).toBe(200);
		await prompt(session, "Second.");
		expect(
			sent
				.at(-1)
				?.filter(({ role }) => role !== "system")
				.map(({ content }) => content),
		).toEqual(["First.", "Answer 1.", "Second."]);
		expect(await logTypes(request, session)).toEqual(["First.", "Answer 1.", "end", "Second.", "Answer 2.", "end"]);
		await prompt(session, "Write CSS.");
		const [box] = readdirSync(join(root, session)).filter((name) => name.startsWith("authored-"));
		expect(await Bun.file(join(root, session, box ?? "", "ui.css")).text()).toBe("p { margin: 0; }");
	}));

test("closing the panel keeps a session the writer messaged, drops one they never did, and Discard removes its folder and listing", () =>
	withAuthoring(async ({ root, request, start, prompt }) => {
		const session = await start();
		await prompt(session, "First.");
		const untouched = await start();
		await request("POST", `/api/authoring/sessions/${session}/close`);
		await request("POST", `/api/authoring/sessions/${untouched}/close`);
		expect((await listed(request)).map((row) => row.session)).toEqual([session]);
		await request("DELETE", `/api/authoring/sessions/${session}`);
		expect([await listed(request), existsSync(join(root, session))]).toEqual([[], false]);
	}));

test("the startup sweep removes only folders that never got their meta.json", () =>
	withAuthoring(async ({ root, request, start, prompt, restart }) => {
		const session = await start();
		await prompt(session, "First.");
		mkdirSync(join(root, "half-made", "authored-0"), { recursive: true });
		await restart();
		expect(readdirSync(root)).toEqual([session]);
		expect((await listed(request)).map((row) => row.session)).toEqual([session]);
	}));

// @approved
//  The link to an installed Box is only its id: a session lists its Box as
// installed while a Box with that id is loaded, and a session whose Box is
// gone lists it as not installed, rather than failing or hiding the session.
test("a session lists its Box as installed only while that Box is loaded", () =>
	withAuthoring(async ({ root, request, profileId }) => {
		await loadBoxes([builtInBoxes]);
		const save = (session: string, box: string) => {
			mkdirSync(join(root, session, box), { recursive: true });
			const meta: AuthoringMeta = {
				box,
				profileId,
				model: "coder-1",
				steps: 40,
				installed: true,
				updated: session === loadedSession ? "2026-11-05T02:00:00.000Z" : "2026-11-05T01:00:00.000Z",
			};
			writeFileSync(join(root, session, "meta.json"), JSON.stringify(meta));
		};
		const loadedSession = crypto.randomUUID();
		const goneSession = crypto.randomUUID();
		save(loadedSession, "mood");
		save(goneSession, "authored-gone");
		expect((await listed(request)).map(({ session, installed }) => [session, installed])).toEqual([
			[loadedSession, true],
			[goneSession, false],
		]);
	}));

// @approved
//  The panel's tool event cuts an input past 64 KiB short, so a log that
// kept only that would lose the scenario; the log keeps the whole input.
test("a scenario's whole input is logged, though the tool event the panel sees is cut short", () =>
	withAuthoring(async ({ request, start, prompt }) => {
		const session = await start();
		await prompt(session, "Run a long scenario.");
		const lines: { readonly type: string; readonly truncated?: boolean; readonly input?: unknown }[] = (
			await (await request("GET", `/api/authoring/sessions/${session}/log`)).text()
		)
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line));
		expect([lines.find(({ type }) => type === "tool")?.truncated, lines.find(({ type }) => type === "scenario-input")?.input]).toEqual([
			true,
			longScenario,
		]);
	}));

// @approved
//  A scenario the running turn has not logged yet would be missing from the
// saved scenarios Install replays, and a new id would move the folder under
// the turn's writes, so both wait for the turn to end.
test("Install and Install as a new Box are refused while a turn runs, and leave the candidate's id alone", () =>
	withAuthoring(async ({ root, request, start, release }) => {
		const session = await start();
		const ids = () => readdirSync(join(root, session)).filter((name) => name.startsWith("authored-"));
		const before = ids();
		const turn = await request("POST", `/api/authoring/sessions/${session}/prompts`, { text: "Hold." });
		for (const route of ["install", "new-box"])
			expect(await (await request("POST", `/api/authoring/sessions/${session}/${route}`)).json()).toEqual({
				outcome: "refused",
				reason: "Wait for the message to finish.",
				diagnostics: [],
			});
		expect(ids()).toEqual(before);
		release();
		await turn.text();
	}));

// @approved
//  Install as a new Box renews the candidate's id and replays the session's
// saved scenarios; a message that started meanwhile could log a scenario the
// replay misses, or write under the id being moved.
test("a message sent while Install as a new Box runs is refused", () =>
	withAuthoring(async ({ request, start, prompt }) => {
		const session = await start();
		await prompt(session, "First.");
		const renewing = request("POST", `/api/authoring/sessions/${session}/new-box`);
		const sent = await request("POST", `/api/authoring/sessions/${session}/prompts`, { text: "Second." });
		await renewing;
		expect(sent.status).toBe(409);
	}));

// @approved
//  Closing the panel releases the session; if that didn't wait for an
// Install as a new Box still renewing the id, a reopen would start from the
// old id while the folder moved to the new one.
// @approved
//  Closing removes the session from the open ones before its release ends,
// so a reopen after a close must find and wait for that release, not start
// from the old Box id while Install as a new Box is still moving the folder.
test.each([
	["reopening", false],
	["closing then reopening", true],
] as const)("%s a session waits for its Install as a new Box, and reopens on the id it gave the candidate", (_, closeFirst) =>
	withAuthoring(async ({ root, request, start, prompt, profileId }) => {
		const session = await start();
		await prompt(session, "First.");
		const gate = Promise.withResolvers<void>();
		const move = fs.rename;
		// Only the candidate folder's own move waits; the atomic writes' renames of their temporary files go through.
		const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (basename(String(to)).startsWith("authored-")) await gate.promise;
			return await move(from, to);
		});
		let reopened: { readonly candidate: string };
		try {
			const renewing = request("POST", `/api/authoring/sessions/${session}/new-box`);
			await Bun.sleep(20);
			const closing = closeFirst ? request("POST", `/api/authoring/sessions/${session}/close`) : undefined;
			if (closeFirst) await Bun.sleep(20);
			const reopening = open(request, session, profileId);
			await Bun.sleep(20);
			gate.resolve();
			const [, , answer] = await Promise.all([renewing, closing, reopening]);
			reopened = await answer.json();
		} finally {
			gate.resolve();
			spy.mockRestore();
		}
		const meta: { readonly box: string } = await Bun.file(join(root, session, "meta.json")).json();
		expect([reopened.candidate, existsSync(join(root, session, reopened.candidate))]).toEqual([meta.box, true]);
	}),
);
