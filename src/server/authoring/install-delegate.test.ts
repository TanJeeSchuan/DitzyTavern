import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ScenarioInput } from "../../shared/contract/authoring";
import type { BoxValue } from "../../shared/contract/box-value";
import { builtInBoxes, loadBoxes, serverBoxes } from "../box/registry";
import { authoringServer, testCandidate } from "../test-fixtures/authoring";
import { createCandidate, SESSION_LOG, SESSION_META } from "./candidate";
import { installCandidate } from "./install";
import { checkScenario } from "./tools";

afterEach(async () => {
	await loadBoxes([builtInBoxes]);
});

const scene = join(import.meta.dir, "../../../e2e/fixtures/boxes/scene");
const file = (name: string) => readFileSync(join(scene, name), "utf8");
/** @approved The Scene fixture's descriptor.json, as far as these tests rewrite it. */
type Delegate = {
	readonly tag: string;
	readonly summary: string;
	readonly description: string;
	readonly off: string;
	readonly operations: { readonly [key: string]: BoxValue | undefined };
};
type Json = { readonly [key: string]: BoxValue | Delegate | undefined };
const descriptor: Json & { readonly delegate: Delegate } = JSON.parse(file("descriptor.json"));
const { delegate } = descriptor;
const quiet: ScenarioInput = { cast: ["Ann", "Bard"], seed: "s", turns: [{ prose: "The hall is quiet." }] };

/** @approved The Scene as a candidate, written through its tools with `fields` over its descriptor, checked, and offered for Install. */
const candidateOf = async (shared?: { readonly plugins: string; readonly id: string }) => {
	const { candidate, plugins, write } = await testCandidate({ shared });
	const install = async (fields: Json, logic = file("logic.js")) => {
		await write({ descriptor: { ...descriptor, ...fields }, logic, ui: file("ui.js") });
		expect((await candidate.check(() => checkScenario(candidate, plugins, quiet, new AbortController().signal))).ok).toBe(true);
		return await installCandidate(candidate, plugins, [quiet]);
	};
	return { install, id: candidate.id, plugins };
};

test("once a version delegates, Install refuses a later one that renames its tag or drops its delegate", async () => {
	const { install } = await candidateOf();
	expect(await install({})).toMatchObject({ outcome: "installed" });
	const renamed = await install({ delegate: { ...delegate, tag: "stage" } });
	expect(renamed).toMatchObject({ outcome: "incompatible", reason: expect.stringContaining("must keep its delegate and that tag") });
	const dropped = await install({ delegate: undefined, alwaysRender: undefined }, file("logic.js").replace(/\tdelegate: .*\n/, ""));
	expect(dropped).toMatchObject({ outcome: "incompatible", reason: expect.stringContaining("must keep its delegate and that tag") });
	expect(await install({ summary: "Keeps the props on stage." })).toMatchObject({ outcome: "installed" });
});

test("Install refuses a delegate tag another loaded Box takes", async () => {
	const { install } = await candidateOf();
	expect(await install({ delegate: { ...delegate, tag: "sms" } })).toEqual({
		outcome: "refused",
		reason: "The Box did not pass the loader's check.",
		diagnostics: ["Its tag sms is already the phone Box's."],
	});
});

test("Install as a new Box tries past a failed scenario and keeps the installed id on refusal", async () => {
	const server = authoringServer(async () => new Response(null, { status: 500 }));
	try {
		const session = await server.start();
		const directory = join(server.root, session);
		const meta = async (): Promise<{ box: string; installed: boolean }> => Bun.file(join(directory, SESSION_META)).json();
		const original = (await meta()).box;
		const candidate = await createCandidate(server.root, { session, id: original });
		const run = async (input: ScenarioInput) => {
			const result = await checkScenario(candidate, join(server.root, "..", "boxes"), input, new AbortController().signal);
			appendFileSync(join(directory, SESSION_LOG), JSON.stringify({ type: "scenario-input", id: crypto.randomUUID(), input }) + "\n");
			return result.ok;
		};
		const install = async (action: "install" | "new-box") =>
			(await server.request("POST", `/api/authoring/sessions/${session}/${action}`)).json();
		await candidate.write("descriptor.json", JSON.stringify(descriptor));
		await candidate.write("logic.js", file("logic.js"));
		await candidate.write("ui.js", file("ui.js"));
		expect(await run(quiet)).toBe(true);
		expect(await install("install")).toMatchObject({ outcome: "installed", id: original });
		await candidate.write("descriptor.json", JSON.stringify({ ...descriptor, delegate: { ...delegate, tag: "stage" } }));
		expect(await run(quiet)).toBe(true);
		expect(await run({ ...quiet, turns: [{ prose: "<stage>place a lamp</stage>" }] })).toBe(false);
		expect(await install("install")).toMatchObject({ outcome: "incompatible" });
		const installed = await install("new-box");
		expect(installed).toMatchObject({ outcome: "installed", id: expect.not.stringMatching(original) });
		expect(await install("new-box")).toMatchObject({ outcome: "refused" });
		const saved = await meta();
		expect(saved.installed).toBe(true);
		expect(installed).toMatchObject({ id: saved.box });
		expect(await install("install")).toMatchObject({ outcome: "installed", id: saved.box });
	} finally {
		await server.close();
	}
});

test("of two Boxes installing at once with one delegate tag, only one installs", async () => {
	const [first, second] = await Promise.all([candidateOf(), candidateOf()]);
	const outcomes = await Promise.all([first.install({}), second.install({})]);
	expect(outcomes.map(({ outcome }) => outcome).sort()).toEqual(["installed", "refused"]);
});

test("two sessions installing one Box at once each check the latest the other published, so the delegate stays", async () => {
	for (let round = 0; round < 4; round += 1) {
		const first = await candidateOf();
		const second = await candidateOf({ plugins: first.plugins, id: first.id });
		const [delegating] = await Promise.all([
			first.install({}),
			second.install({ delegate: undefined, alwaysRender: undefined }, file("logic.js").replace(/\tdelegate: .*\n/, "")),
		]);
		expect(delegating).toMatchObject({ outcome: "installed" });
		expect(serverBoxes().get(first.id)?.descriptor.delegate?.tag).toBe("scene");
		await loadBoxes([builtInBoxes]);
	}
});
