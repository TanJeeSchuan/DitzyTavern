import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { authoringMeta, authoringSessions, type ScenarioInput } from "../../shared/contract/authoring";
import { builtInBoxes, loadBoxes } from "../box/registry";
import { openInitializedDatabase } from "../database/database";
import { AUTHORED_ID, createCandidate, loggedScenarios, newId, withId } from "./candidate";
import { createAuthoring } from "./index";
import { installCandidate } from "./install";
import { checkScenario } from "./tools";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	await loadBoxes([builtInBoxes]);
});

// @approved
//  An app folder, whose `data/` the scripts use as the server does, and
// beside it the folder an outside agent works in, holding a copy of the
// sandboxed Tip Jar fixture and scenario files.
const fixture = () => {
	mkdirSync(".scratch", { recursive: true });
	const root = resolve(mkdtempSync(join(".scratch", "box-round-trip-")));
	roots.push(root);
	const app = join(root, "app");
	mkdirSync(app);
	const box = join(root, "agent", "tip-jar-sandboxed");
	cpSync(join(import.meta.dir, "../../../e2e/fixtures/boxes/tip-jar-sandboxed"), box, { recursive: true });
	const scenario = (name: string, input: ScenarioInput) => {
		writeFileSync(join(root, "agent", name), JSON.stringify(input));
		return join(root, "agent", name);
	};
	return { root, app, box, scenario, authoring: join(app, "data", "authoring"), plugins: join(app, "data", "boxes") };
};
const saved = (authoring: string, box: string, ...inputs: ScenarioInput[]) => {
	const session = crypto.randomUUID();
	const id = newId();
	const folder = join(authoring, session);
	cpSync(box, join(folder, id), { recursive: true });
	writeFileSync(join(folder, id, "descriptor.json"), withId(readFileSync(join(box, "descriptor.json"), "utf8"), id));
	writeFileSync(join(folder, "meta.json"), JSON.stringify({ box: id, steps: 40, installed: false, updated: "2026-11-06T00:00:00.000Z" }));
	writeFileSync(
		join(folder, "log.ndjson"),
		inputs.map((input) => `${JSON.stringify({ type: "scenario-input", id: "saved", input })}\n`).join(""),
	);
	return { session, id };
};
const cli = async (cwd: string, script: string, ...args: string[]) => {
	const child = Bun.spawn(["bun", join(import.meta.dir, `../../../scripts/${script}.ts`), ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	return { stdout, stderr, code, session: stdout.split("\n")[0] ?? "" };
};
const CLI_HANG_MS = 30_000;
const cliTest = (name: string, run: () => Promise<void>) => test(name, run, CLI_HANG_MS);
const tips = (...coins: number[]): ScenarioInput => ({
	cast: ["Writer", "Mara"],
	seed: "cli",
	turns: coins.map((amount) => ({ moves: [{ coins: amount }] })),
});
const read = async (authoring: string, session: string) => {
	const meta: unknown = await Bun.file(join(authoring, session, "meta.json")).json();
	if (!Value.Check(authoringMeta, meta)) throw new Error("meta.json is not a session's meta");
	const log = await Bun.file(join(authoring, session, "log.ndjson")).text();
	return {
		meta,
		log,
		lines: log
			.trim()
			.split("\n")
			.map((line): { type: string; result?: { ok: boolean } } => JSON.parse(line)),
	};
};
/** @approved Installs a saved session's candidate as the panel's Install does, replaying its log's scenarios. */
const install = async (authoring: string, plugins: string, session: string) => {
	const { meta, log } = await read(authoring, session);
	return await installCandidate(await createCandidate(authoring, { session, id: meta.box }), plugins, loggedScenarios(log));
};
const savedAndInstalled = async (authoring: string, plugins: string, box: string, input: ScenarioInput) => {
	const first = saved(authoring, box, input);
	const candidate = await createCandidate(authoring, first);
	expect((await checkScenario(candidate, plugins, input, new AbortController().signal)).ok).toBe(true);
	expect((await install(authoring, plugins, first.session)).outcome).toBe("installed");
	return first;
};

cliTest(
	"submit makes a new session without a coding model that list shows, whose log holds each run as the panel streams it, and that Install takes",
	async () => {
		const { app, box, scenario, authoring, plugins } = fixture();
		const submitted = await cli(app, "box-submit", box, scenario("tips.json", tips(1, 2)));
		expect([submitted.code, submitted.stdout.split("\n")[1]]).toEqual([0, "Open it in Create a Box to install."]);
		const { meta, lines } = await read(authoring, submitted.session);
		expect([AUTHORED_ID.test(meta.box), meta.profileId, meta.model, meta.installed]).toEqual([true, undefined, undefined, false]);
		expect((await Bun.file(join(authoring, submitted.session, meta.box, "descriptor.json")).json()).id).toBe(meta.box);
		expect(lines.map(({ type }) => type)).toEqual(["prompt", "tool", "scenario-input", "tool-end", "scenario"]);
		expect(lines[4]?.result?.ok).toBe(true);

		const listed = await createAuthoring(openInitializedDatabase({ path: ":memory:" }), { root: authoring, plugins }).routes.handle(
			new Request("http://localhost/api/authoring/sessions"),
		);
		const { sessions } = Value.Parse(authoringSessions, await listed.json());
		expect(sessions.map(({ session, label }) => [session, label])).toEqual([[submitted.session, "Tip Jar"]]);
		expect(await install(authoring, plugins, submitted.session)).toEqual({ outcome: "installed", id: meta.box, label: "Tip Jar" });
	},
);

// @approved
//  `--box` makes a second session on the installed Box's id, whose `from`
// scenario runs on the version the first installed.
cliTest("submit --box makes a second session on an installed Box, which Install takes", async () => {
	const { app, box, scenario, authoring, plugins } = fixture();
	const first = await savedAndInstalled(authoring, plugins, box, tips(1, 2));
	const next = await cli(
		app,
		"box-submit",
		box,
		"--box",
		first.id,
		scenario("from.json", { ...tips(1, 2), from: { version: "latest", turns: 1 } }),
	);
	expect(next.code).toBe(0);
	expect(next.session).not.toBe(first.session);
	expect((await read(authoring, next.session)).meta.box).toBe(first.id);
	expect((await install(authoring, plugins, next.session)).outcome).toBe("installed");
});

cliTest("export of an installed Box's session prints a submit command with --box", async () => {
	const { root, app, box, authoring, plugins } = fixture();
	const { session, id } = await savedAndInstalled(authoring, plugins, box, tips(1));
	const out = join(root, "out");
	expect((await cli(app, "box-export", session, out)).code).toBe(0);
	expect(await Bun.file(join(out, "AGENTS.md")).text()).toContain(
		`bun run box:submit '${join(out, id)}' --box ${id} '${join(out, "scenarios")}'`,
	);
});

cliTest("a failing scenario exits 1 and still writes the session, so the writer can open it", async () => {
	const { app, box, scenario, authoring } = fixture();
	writeFileSync(join(box, "logic.js"), "export default { records: { initial: 0 } };");
	const submitted = await cli(app, "box-submit", box, scenario("tips.json", tips(1)));
	expect(submitted.code).toBe(1);
	expect(submitted.stderr).toContain("did not load");
	expect((await read(authoring, submitted.session)).lines.at(-1)?.result?.ok).toBe(false);
});

cliTest(
	"submit exits 2 and writes no session for a folder holding a link, or a --box that isn't a Box installed from Creator Mode",
	async () => {
		const { root, app, box, scenario, authoring, plugins } = fixture();
		const tipsFile = scenario("tips.json", tips(1));
		mkdirSync(join(plugins, "authored-0000000a"), { recursive: true });
		mkdirSync(join(plugins, "authored-0000000b"), { recursive: true });
		writeFileSync(join(plugins, "authored-0000000b", "latest"), `${"a".repeat(64)}\n`);
		mkdirSync(join(plugins, "authored-0000000c", "versions"), { recursive: true });
		writeFileSync(join(plugins, "authored-0000000c", "latest"), `${"c".repeat(64)}\n`);
		writeFileSync(join(plugins, "authored-0000000c", "versions", "c".repeat(64)), "not a folder");
		const linked = join(root, "linked");
		cpSync(box, linked, { recursive: true });
		symlinkSync(join(root, "agent", "tips.json"), join(linked, "notes.json"));
		const refusals = await Promise.all([
			cli(app, "box-submit", linked, tipsFile),
			cli(app, "box-submit", box, "--box", "authored-0000000a", tipsFile),
			cli(app, "box-submit", box, "--box", "authored-0000000b", tipsFile),
			cli(app, "box-submit", box, "--box", "authored-0000000c", tipsFile),
			cli(app, "box-submit", box, "--box", "../boxes", tipsFile),
		]);
		expect(refusals.map(({ code }) => code)).toEqual([2, 2, 2, 2, 2]);
		expect(refusals[0]?.stderr).toContain("a link");
		expect(existsSync(authoring) ? readdirSync(authoring) : []).toEqual([]);
	},
);

cliTest("export writes the candidate named for its id, each saved scenario once, and AGENTS.md", async () => {
	const { root, app, box, authoring } = fixture();
	const { session, id } = saved(authoring, box, tips(1), tips(1), tips(1, 2));
	const out = join(root, "out");
	expect((await cli(app, "box-export", session, out)).code).toBe(0);
	expect(readdirSync(out).sort()).toEqual(["AGENTS.md", "scenarios", id].sort());
	expect(readdirSync(join(out, "scenarios")).sort()).toEqual(["1.json", "2.json"]);
	expect(await Bun.file(join(out, "scenarios", "2.json")).json()).toEqual(tips(1, 2));
	const agents = await Bun.file(join(out, "AGENTS.md")).text();
	expect(agents.startsWith(await Bun.file(join(import.meta.dir, "contract.md")).text())).toBe(true);
	expect(agents).toContain(`bun run box:submit '${join(out, id)}' '${join(out, "scenarios")}'`);
});

cliTest(
	"export exits 2 for a session id that isn't a UUID, a folder that isn't empty, or one inside the app's data folder, writing nothing",
	async () => {
		const { root, app, box, authoring } = fixture();
		const submitted = saved(authoring, box, tips(1));
		const out = join(root, "out");
		mkdirSync(out);
		writeFileSync(join(out, "notes.txt"), "mine");
		const inside = join(authoring, submitted.session, "export");
		const dotted = join(app, "data", "..draft");
		const refusals = await Promise.all([
			cli(app, "box-export", "../app", join(root, "fresh")),
			cli(app, "box-export", submitted.session, out),
			cli(app, "box-export", submitted.session, inside),
			cli(app, "box-export", submitted.session, dotted),
		]);
		expect(refusals.map(({ code }) => code)).toEqual([2, 2, 2, 2]);
		expect([existsSync(join(root, "fresh")), readdirSync(out), existsSync(inside), existsSync(dotted)]).toEqual([
			false,
			["notes.txt"],
			false,
			false,
		]);
	},
);

// @approved
//  The printed commands are copied into a shell; a folder named with `$`, a
// backtick or a space must reach the scripts as it is, not expand or split.
cliTest(
	"export prints commands with no glob that a shell passes the export folder to unchanged and box:scenario and box:submit take back, and refuses a folder holding an apostrophe",
	async () => {
		const { root, app, box, authoring } = fixture();
		const { session } = saved(authoring, box, tips(1));
		const apostrophe = join(root, "it's");
		const out = join(root, process.platform === "win32" ? "out $HOME `x`" : "out $HOME `x` *");
		const exports = await Promise.all([apostrophe, out].map((folder) => cli(app, "box-export", session, folder)));
		expect([exports.map(({ code }) => code), existsSync(apostrophe)]).toEqual([[2, 0], false]);
		// The command spans to ". It runs each scenario", since the folder name itself holds a backtick.
		const check = (await Bun.file(join(out, "AGENTS.md")).text()).match(/`(bun run box:scenario .+?)`\. It runs/)?.[1] ?? "";
		const [shell, echo] =
			process.platform === "win32" ? [["powershell", "-NoProfile", "-Command"], "Write-Output"] : [["sh", "-c"], "printf '%s\\n'"];
		const echoed = Bun.spawnSync([...shell, check.replace("bun run box:scenario", echo)], { cwd: app })
			.stdout.toString()
			.trim()
			.split(/\r?\n/);
		const exported = readdirSync(out)
			.filter((name) => name.startsWith("authored-"))
			.map((name) => join(out, name));
		expect(echoed).toEqual([...exported, join(out, "scenarios")]);
		const takenBack = await Promise.all(["box-scenario", "box-submit"].map((script) => cli(app, script, ...echoed)));
		expect(takenBack.map(({ code }) => code)).toEqual([0, 0]);
	},
);

cliTest("a passing scenario prints the run as Creator Mode's run_scenario returns it, and exits 0", async () => {
	const { root, box, scenario } = fixture();
	const { stdout, code } = await cli(root, "box-scenario", box, scenario("scenario.json", tips(1, 2)));
	const [result]: { ok: boolean; turns: { items: { text: string }[] }[]; state: unknown }[] = JSON.parse(stdout);
	expect([code, result?.ok, result?.turns.map(({ items }) => items.map(({ text }) => text)), result?.state]).toEqual([
		0,
		true,
		[["The tip jar holds 1 coins."], ["The tip jar holds 3 coins."]],
		3,
	]);
});

cliTest("a Box that fails its scenario exits 1 with the loader's diagnostic", async () => {
	const { root, box, scenario } = fixture();
	writeFileSync(join(box, "logic.js"), "export default { records: { initial: 0 } };");
	const { stdout, code } = await cli(root, "box-scenario", box, scenario("scenario.json", tips(1, 2)));
	const [result]: { ok: boolean; diagnostics: string[] }[] = JSON.parse(stdout);
	expect([code, result?.ok]).toEqual([1, false]);
	expect(result?.diagnostics.join(" ")).toContain("did not load");
});

cliTest("a scenario file that isn't a scenario exits 2 naming the bad field, and runs nothing", async () => {
	const { root, box, scenario } = fixture();
	const { stdout, stderr, code } = await cli(root, "box-scenario", box, scenario("scenario.json", { cast: [], seed: "cli", turns: [] }));
	expect([code, stdout]).toEqual([2, ""]);
	expect(stderr).toContain("/cast");
});

cliTest("box:scenario takes a folder of scenarios as its .json files in natural order", async () => {
	const { root, box } = fixture();
	const folder = join(root, "agent", "scenarios");
	mkdirSync(folder);
	for (const [name, coins] of [
		["2.json", 2],
		["10.json", 10],
		["1.json", 1],
	] as const)
		writeFileSync(join(folder, name), JSON.stringify(tips(coins)));
	writeFileSync(join(folder, "notes.txt"), "not a scenario");
	const { stdout, code } = await cli(root, "box-scenario", box, folder);
	const ran: { readonly scenario: string }[] = JSON.parse(stdout);
	expect([code, ran.map(({ scenario }) => scenario)]).toEqual([0, ["1.json", "2.json", "10.json"].map((name) => join(folder, name))]);
});

// @approved
//  A session can hold the Box's files before its agent ran any scenario;
// the printed commands still name scenarios/, so it must exist, and AGENTS.md
// says to write one first.
cliTest("export of a session that never ran a scenario still makes scenarios/, and says to write one before checking", async () => {
	const { root, app, box, authoring } = fixture();
	const session = crypto.randomUUID();
	const id = "authored-0000000e";
	cpSync(box, join(authoring, session, id), { recursive: true });
	writeFileSync(
		join(authoring, session, "meta.json"),
		JSON.stringify({ box: id, steps: 40, installed: false, updated: "2026-11-06T00:00:00.000Z" }),
	);
	const out = join(root, "out");
	expect((await cli(app, "box-export", session, out)).code).toBe(0);
	expect(readdirSync(join(out, "scenarios"))).toEqual([]);
	expect(await Bun.file(join(out, "AGENTS.md")).text()).toContain(
		"it is empty, since this session never ran one, so write one before you check",
	);
});
