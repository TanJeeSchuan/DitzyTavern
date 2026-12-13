import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { boxDescriptor, boxDescriptors } from "../../shared/contract/box";
import type { GenerationBody, GenerationPreviewBody } from "../../shared/contract/conversation-schema";
import type { BoxValue } from "../../shared/contract/box-value";
import { sha256 } from "../hash";
import { readBoxFolds, writeAutomaticRecord } from "./records";
import { boxSdkVersion } from "../../shared/contract/box-descriptor";
import { createBoxRoutes } from "../contract/boxes";
import { createConversationRoutes } from "../contract/conversation";
import { initializeConnectionSecretKey } from "../connection-secrets";
import { configureDecisionModels } from "../contract/decision-model-test-fixtures";
import {
	captureModelFetch,
	completeGeneration,
	createChat,
	duplicateBlock,
	key,
	readConversation,
	readInspection,
	readPreset,
	startGeneration,
	withProfile,
} from "../contract/prompt-preset-test-fixtures";
import { InvalidConversationCommandError, observeConversationWrites } from "../conversation";
import { openInitializedDatabase } from "../database/database";
import {
	applyCommand,
	createConversationWithHistory,
	insertBox,
	openObservedDatabase,
	setBoxState,
	checkpointFromStart,
	acceptTestGeneration,
} from "../test-fixtures/conversation";
import { addPromptPresetBlock, setPromptPresetBlockEnabled } from "../prompt-preset/blocks";
import { readConversationPromptPresetRecipeFromConnection } from "../prompt-preset";
import { recoverActiveGenerations } from "../workflows/generation-recovery";
import { prepareGenerationInputsSnapshot } from "../workflows/generate-capture";
import { readBoxCatchUp, startBoxCatchUp, startBoxDigests } from "./digest";
import { applyBoxDecisionSettings, readBoxDecisionSettings } from "./decision-settings";
import {
	advanceBoxes,
	builtInBoxes,
	captureBoxes,
	discoverBoxes,
	fingerprintBoxes,
	loadBoxes,
	participatingBoxes,
	serverBoxes,
} from "./registry";
import { boxExports } from "./exports";

test("the Character Drafter starts enabled without a preset block and cannot participate in a Generation", () => {
	const database = openObservedDatabase();
	try {
		const chat = createConversationWithHistory(database, { name: "Box test" });
		const recipe = () => readConversationPromptPresetRecipeFromConnection(drizzle(database), chat.id)!;
		const box = "character-drafter";
		const reference = "box:character-drafter";
		expect(chat.boxes[box]).toBe("enabled");
		expect(recipe().slots.some((slot) => slot.reference === reference)).toBe(false);
		setBoxState(database, chat.id, box, "disabled");
		setBoxState(database, chat.id, box, "enabled");
		expect(recipe().slots.some((slot) => slot.reference === reference)).toBe(false);
		expect(() => addPromptPresetBlock(database, recipe().id, reference)).toThrow("has no Prompt Preset block");
		const slots = [...recipe().slots, { reference, enabled: true, role: "system", content: "" }] satisfies Parameters<
			typeof participatingBoxes
		>[1];
		const boxes = participatingBoxes(serverBoxes(), slots, { [box]: { state: "enabled", instance: "instance" } });
		expect(boxes.has(box)).toBe(false);
	} finally {
		database.close();
	}
});

test("a Box's Decision Model selection is part of its preview fingerprint, and its credential is not", () => {
	const database = openObservedDatabase();
	try {
		initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.from(key).toString("base64") } });
		const selection = configureDecisionModels(database, key, "model-a");
		const human = { id: 1, name: "Ann" };
		const capture = () =>
			fingerprintBoxes(
				captureBoxes(
					participatingBoxes(serverBoxes(), [{ reference: "box:mood", enabled: true, role: "system", content: "" }], {
						mood: { state: "enabled", instance: "instance" },
					}),
					{},
					{},
					{},
					{ database, conversationId: 1, seed: "seed", intent: "respond", human, cast: [human], messages: [], pending: undefined },
				),
			);
		const before = capture();
		applyBoxDecisionSettings(database, "mood", {
			type: "apply",
			expectedRevision: readBoxDecisionSettings(database, "mood").revision,
			...selection,
			decisionModel: "model-b",
		});
		expect(capture()).not.toBe(before);
		expect(before).not.toContain("decision-secret");
	} finally {
		database.close();
	}
});

const lantern = {
	sdk: boxSdkVersion,
	label: "Lantern",
	summary: "Hangs a lit lantern in the scene.",
	role: "system",
	startsEnabled: false,
	instructions: "",
};
const pluginFolders: string[] = [];
afterEach(() => {
	for (const folder of pluginFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
// @approved
//  Each plugin's descriptor is the Lantern's under its folder's name, with
// `fields`, as source, written over it. A plugin outside the checkout reaches
// the host's Elysia by its resolved path, as an installed one does by name.
const elysia = `import { Elysia } from ${JSON.stringify(Bun.resolveSync("elysia", import.meta.dir))};`;
const installPlugins = (plugins: Record<string, { readonly fields?: string; readonly server?: string }>) => {
	const root = mkdtempSync(join(tmpdir(), "ditzy-boxes-"));
	pluginFolders.push(root);
	for (const [name, { fields = "", server = "export default {};" }] of Object.entries(plugins)) {
		mkdirSync(join(root, name));
		writeFileSync(
			join(root, name, "shared-descriptor.ts"),
			`export default { ...${JSON.stringify({ id: name, ...lantern })}, ${fields} };`,
		);
		writeFileSync(join(root, name, "server.ts"), server);
	}
	return root;
};

test("a plugin Box that cannot load is refused with its reason, and the rest still load", async () => {
	const plugins = installPlugins({
		lantern: {},
		constructor: {},
		"exports-mismatched": {
			fields:
				'exports: { greet: { description: "Greets.", input: { [Symbol.for("TypeBox.Kind")]: "String", type: "string" }, output: { [Symbol.for("TypeBox.Kind")]: "String", type: "string" } } }',
			server: "export default { exports: { farewell: (name) => name } };",
		},
		unlabelled: { fields: "label: 3" },
		"bad-value-schema": { fields: "values: { chat: { settings: {} } }" },
		unschemed: { fields: "setup: { schema: {}, initial: null }" },
		"bad-initial": { fields: 'setup: { schema: { [Symbol.for("TypeBox.Kind")]: "String", type: "string" }, initial: 3 }' },
		"old-sdk": { fields: `sdk: ${boxSdkVersion - 1}` },
		"promptless-moves": { fields: `prompt: false, ${movesField}`, server: 'export default { moves: { render: () => "A Move." } };' },
		mood: {},
		renamed: { fields: 'id: "lantern"' },
		broken: { server: 'throw new Error("The wick is wet.");' },
		unhooked: { fields: 'decision: { summary: "", description: "", off: "", context: "" }' },
		unrouted: { server: 'export default { routes: () => { throw new Error("The hook is bent."); } };' },
		unmounted: {
			server: `${elysia} export default { routes: () => Object.defineProperty(new Elysia(), "router", { get() { throw new Error("The hook will not hang."); } }) };`,
		},
		"hollow-moves": { server: "export default { moves: {} };" },
		"hollow-records": {
			fields: 'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: {} }',
			server: "export default { records: { initial: 0 } };",
		},
		"hollow-advance": { server: 'export default { advance: { run: "soon" } };' },
		"hollow-exports": { server: "export default { exports: { greet: 3 } };" },
		"hollow-routes": { server: "export default { routes: () => ({}) };" },
		"map-initial": {
			fields: 'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: {} }',
			server: "export default { records: { initial: new Map(), fold: (state) => state } };",
		},
	});
	const database = openObservedDatabase();
	const { boxes, refused } = await discoverBoxes([builtInBoxes, plugins], database).finally(() => database.close());
	expect(boxes.map(({ descriptor }) => descriptor.id)).toEqual([...boxDescriptors().keys(), "lantern"]);
	expect(refused.map(({ folder, reason }) => [basename(folder), reason])).toEqual([
		["bad-initial", "Its initial setup does not match its setup schema."],
		["bad-value-schema", "Its descriptor is invalid at /values/chat/settings: Expected kind 'BoxSchema'."],
		["broken", "The wick is wet."],
		["constructor", "Its id, constructor, names an Object.prototype property."],
		["exports-mismatched", "The exports-mismatched Box must declare the same Exports its descriptor declares."],
		["hollow-advance", "Its server module is invalid at /advance/run: Expected function."],
		["hollow-exports", "Its server module is invalid at /exports/greet: Expected function."],
		["hollow-moves", "Its server module is invalid at /moves/render: Expected required property."],
		["hollow-records", "The hollow-records Box must declare a fold exactly when it declares an initial state."],
		["hollow-routes", "The hollow-routes Box's routes must return an Elysia app."],
		["map-initial", "The map-initial Box's records.initial is invalid at /: Expected union value."],
		["mood", "A Box with the id mood is already loaded."],
		["old-sdk", `It was built for Box SDK ${boxSdkVersion - 1}; this host runs ${boxSdkVersion}.`],
		["promptless-moves", "The promptless-moves Box must declare no Moves, since it declares prompt: false."],
		["renamed", "Its folder must be named for its id, lantern."],
		["unhooked", "The unhooked Box must declare a digest exactly when it declares a decision."],
		["unlabelled", "Its descriptor is invalid at /label: Expected string."],
		["unmounted", "The hook will not hang."],
		["unrouted", "The hook is bent."],
		["unschemed", "Its descriptor is invalid at /setup/schema: Expected kind 'BoxSchema'."],
	]);
});

test("a sandboxed Box loads from its descriptor.json, logic.js and ui.js, and a folder that breaks the sandboxed rules is refused", async () => {
	const root = mkdtempSync(join(tmpdir(), "ditzy-boxes-"));
	pluginFolders.push(root);
	const tip = { type: "object", properties: { coins: { type: "integer", minimum: 1 } }, required: ["coins"] };
	const descriptor = (id: string, fields: { readonly [key: string]: BoxValue } = {}) =>
		JSON.stringify({
			id,
			...lantern,
			moves: { schema: tip, max: 1, label: "Tip {coins}" },
			window: { icon: "coins", size: { width: 18, height: 12 } },
			...fields,
		});
	const logic = "export default { moves: { render: ({ coins }, author) => `${author} tips ${coins}.` } };";
	const sandboxed = (id: string, files: Record<string, string> = {}) => {
		mkdirSync(join(root, id));
		for (const [name, text] of Object.entries({
			"descriptor.json": descriptor(id),
			"logic.js": logic,
			"ui.js": "host.render('');",
			...files,
		}))
			writeFileSync(join(root, id, name), text);
	};
	sandboxed("jar");
	sandboxed("both", { "server.ts": "export default {};" });
	sandboxed("emailed", {
		"descriptor.json": descriptor("emailed", { setup: { schema: { type: "string", format: "email" }, initial: "" } }),
	});
	sandboxed("exporting", {
		"descriptor.json": descriptor("exporting", {
			exports: { people: { description: "Lists people.", input: { type: "string" }, output: { type: "string" } } },
		}),
	});
	// @approved Twenty backtracking alternatives before a plain string, checked against an initial value that makes each backtrack, held startup for longer than five seconds.
	const backtracking = { anyOf: [...Array.from({ length: 20 }, () => ({ type: "string", pattern: "^(a+)+$" })), { type: "string" }] };
	sandboxed("backtracking", {
		"descriptor.json": descriptor("backtracking", { setup: { schema: backtracking, initial: `${"a".repeat(34)}!` } }),
	});
	sandboxed("keyed", {
		"descriptor.json": descriptor("keyed", { record: { type: "object", patternProperties: { "^(a+)+$": { type: "number" } } } }),
	});
	sandboxed("labelled", {
		"descriptor.json": descriptor("labelled", { moves: { schema: tip, max: 1, label: "Tip {coins}", render: "x" } }),
	});
	sandboxed("importing", { "logic.js": `import { tip } from "./tip.js"; ${logic}` });
	sandboxed("fetching", { "ui.js": "import('https://example.com/tip.js').then(({ tip }) => host.render(tip));" });
	sandboxed("unhooked", { "logic.js": "export default { read: () => 1 };" });
	const { boxes, refused } = await discoverBoxes([root]);
	const [jar] = boxes;
	expect(boxes.map(({ descriptor: { id } }) => id)).toEqual(["jar"]);
	// SAFETY: the jar's Move schema accepts `{ coins: 2 }`, which its label takes.
	const label = jar?.descriptor.moves?.label as ((move: BoxValue) => string) | undefined;
	expect(label?.({ coins: 2 })).toBe("Tip 2");
	expect(jar?.box.moves?.render({ coins: 2 }, "Ann")).toBe("Ann tips 2.");
	jar?.dispose?.();
	expect(refused.map(({ folder, reason }) => [basename(folder), reason])).toEqual([
		["backtracking", "Its string at /setup/schema/anyOf/0 has a pattern; a sandboxed Box may only use ParticipantKey's."],
		["both", "It holds both server.ts and sandboxed logic; a Box folder is trusted or sandboxed, not both."],
		["emailed", "Its schema at /setup/schema uses format, which a sandboxed Box cannot."],
		["exporting", "Its descriptor.json is invalid at /exports: Never."],
		[
			"fetching",
			"The fetching Box's ui.js did not build: ui.js imports https://example.com/tip.js; a sandboxed Box imports its own files by relative path and the packages its descriptor.json declares.",
		],
		[
			"importing",
			"The importing Box's logic.js did not build: logic.js imports ./tip.js, which is not a .js or .mjs file of the Box's own.",
		],
		["keyed", "Its record at /record keys by ^(a+)+$; a sandboxed Box keys a record by any string or by ParticipantKey."],
		["labelled", "Its descriptor.json is invalid at /moves/render: Unexpected property."],
		["unhooked", "The unhooked Box must declare a Move render exactly when it declares Moves."],
	]);
});

test("a Box's Exports answer through boxExports only while the Box is enabled in the Chat", async () => {
	const plugins = installPlugins({
		greeter: {
			fields: exportsField.replace("greet: {", 'greet: { name: "Greeting metadata",'),
			server: "export default { exports: { greet: ({ name }) => ({ greeting: `Hello, ${name}.` }) } };",
		},
	});
	const database = openObservedDatabase();
	try {
		await loadBoxes([builtInBoxes, plugins]);
		const chat = createConversationWithHistory(database, { name: "Box test" });
		expect(boxExports(database, chat.id).greeter).toBeUndefined();
		insertBox(database, chat.id, "greeter");
		const exports = boxExports(database, chat.id);
		expect(exports.greeter).toBeDefined();
		expect(exports["author-note"]).toBeUndefined();
		expect(exports.toString).toBeUndefined();
		expect(exports.greeter?.toString).toBeUndefined();
		const greet = exports.greeter?.greet;
		if (greet === undefined) throw new Error("The greeter Box's Export is missing.");
		expect(greet({ name: "Ann" })).toEqual({ greeting: "Hello, Ann." });
		setBoxState(database, chat.id, "greeter", "disabled");
		expect(boxExports(database, chat.id).greeter).toBeUndefined();
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

test("an Export's input and output are checked against its declared schemas, failing naming the Box, the Export and the path", async () => {
	const plugins = installPlugins({
		crooked: { fields: exportsField, server: "export default { exports: { greet: ({ name }) => ({ greeting: name.length }) } };" },
	});
	const database = openObservedDatabase();
	try {
		await loadBoxes([builtInBoxes, plugins]);
		const chat = createConversationWithHistory(database, { name: "Box test" });
		insertBox(database, chat.id, "crooked");
		const greet = boxExports(database, chat.id).crooked?.greet;
		if (greet === undefined) throw new Error("The crooked Box's Export is missing.");
		expect(() => greet(undefined)).toThrow("The crooked Box's greet Export input is invalid at /: Expected object.");
		expect(() => greet({ name: 3 })).toThrow("The crooked Box's greet Export input is invalid at /name: Expected string.");
		expect(() => greet({ name: "Ann" })).toThrow("The crooked Box's greet Export output is invalid at /greeting: Expected string.");
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

test("an Export with a loose schema still refuses non-JSON answers and names the failing path", async () => {
	const unrestricted = `{ [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: {} }`;
	const looseExports = `exports: { greet: {
		description: "Greets.",
		input: ${objectField(`name: ${stringField}`, "name")},
		output: ${unrestricted},
	} }`;
	const plugins = installPlugins({
		eager: { fields: looseExports, server: "export default { exports: { greet: async ({ name }) => ({ greeting: name }) } };" },
		dated: {
			fields: looseExports,
			server: "export default { exports: { greet: ({ name }) => ({ greeting: name, at: [new Date(0)] }) } };",
		},
		cyclic: {
			fields: looseExports,
			server: `export default { exports: { greet: () => {
			const answer = {};
			answer["a/b~c"] = answer;
			return answer;
		} } };`,
		},
		decorated: { fields: looseExports, server: `export default { exports: { greet: () => ({ at: Object.assign([1], { extra: 2 }) }) } };` },
		subclassed: {
			fields: looseExports,
			server: `
			class HiddenArray extends Array { toJSON() { return []; } }
			export default { exports: { greet: () => ({ at: new HiddenArray(1, 2) }) } };
		`,
		},
	});
	const database = openObservedDatabase();
	try {
		await loadBoxes([builtInBoxes, plugins]);
		const chat = createConversationWithHistory(database, { name: "Box test" });
		insertBox(database, chat.id, "eager");
		insertBox(database, chat.id, "dated");
		insertBox(database, chat.id, "cyclic");
		insertBox(database, chat.id, "decorated");
		insertBox(database, chat.id, "subclassed");
		const exports = boxExports(database, chat.id);
		expect(() => exports.eager?.greet?.({ name: "Ann" })).toThrow(
			"The eager Box's greet Export answered with a Promise; an Export answers synchronously.",
		);
		expect(() => exports.dated?.greet?.({ name: "Ann" })).toThrow("The dated Box's greet Export output is not JSON at /at/0.");
		expect(() => exports.cyclic?.greet?.({ name: "Ann" })).toThrow("The cyclic Box's greet Export output is not JSON at /a~1b~0c.");
		expect(() => exports.decorated?.greet?.({ name: "Ann" })).toThrow("The decorated Box's greet Export output is not JSON at /at/extra.");
		expect(() => exports.subclassed?.greet?.({ name: "Ann" })).toThrow("The subclassed Box's greet Export output is not JSON at /at.");
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

test("a Box's routes read another Box's Exports through the exportsOf the host hands them", async () => {
	const plugins = installPlugins({
		greeter: { fields: exportsField, server: "export default { exports: { greet: ({ name }) => ({ greeting: `Hello, ${name}.` }) } };" },
		reader: {
			server: `${elysia} export default {
			routes: (database, exportsOf) => new Elysia().get("/greetings/:id", ({ params }) => exportsOf(Number(params.id)).greeter?.greet?.({ name: "Ann" }))
		};`,
		},
	});
	const database = openObservedDatabase();
	try {
		await loadBoxes([builtInBoxes, plugins], database);
		const chat = createConversationWithHistory(database, { name: "Box test" });
		insertBox(database, chat.id, "greeter");
		const response = await serverBoxes()
			.get("reader")
			?.routes?.handle(new Request(`http://localhost/api/boxes/reader/greetings/${chat.id}`));
		expect(await response?.json()).toEqual({ greeting: "Hello, Ann." });
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

for (const disabledBy of ["chat", "preset"] as const)
	test(`a Box disabled by its ${disabledBy} neither folds nor decodes records during generation`, async () => {
		const database = openObservedDatabase();
		try {
			await loadBoxes([
				builtInBoxes,
				installPlugins({
					lantern: {
						fields: 'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: {} }',
						server:
							'export default { records: { initial: 0, fold: () => { throw new Error("The wick is wet."); } }, advance: { run: async () => ({ items: [], record: {} }) } };',
					},
				}),
			]);
			const conversation = createChat(database);
			insertBox(database, conversation.id, "lantern");
			withProfile(database);
			const app = createConversationRoutes(database, { masterKey: key, fetch: captureModelFetch().fetch });
			const send = async () =>
				app.handle(
					new Request(`http://localhost/api/conversations/${conversation.id}/generations`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							kind: "send",
							expectedRevision: (await readConversation(app, conversation.id)).revision,
							content: "Light it.",
						}),
					}),
				);
			await completeGeneration(app, conversation.id, (await (await send()).json()).generationId);
			expect((await send()).status).toBe(500);
			if (disabledBy === "chat") setBoxState(database, conversation.id, "lantern", "disabled");
			else {
				const preset = await readPreset(app, conversation.id);
				setPromptPresetBlockEnabled(database, preset.id, preset.slots.find(({ reference }) => reference === "box:lantern")!.id, false);
			}
			const accepted = await send();
			expect(accepted.status).toBe(200);
			await completeGeneration(app, conversation.id, (await accepted.json()).generationId);
			database.query("UPDATE message_variant_data SET value = 'invalid json' WHERE namespace = 'box:lantern'").run();
			expect((await send()).status).toBe(200);
		} finally {
			database.close();
			await loadBoxes([builtInBoxes]);
		}
	});

test("an unchanged preview of a Box block whose pinned items exceed its allowance sends, as Generation admits it", async () => {
	const database = openObservedDatabase();
	try {
		await loadBoxes([
			builtInBoxes,
			installPlugins({
				lantern: {
					server:
						'export default { advance: { run: async () => ({ items: [{ text: "The lantern is lit and swinging.", priority: 0, pinned: true }], allowance: 0 }) } };',
				},
			}),
		]);
		const conversation = createChat(database);
		insertBox(database, conversation.id, "lantern");
		withProfile(database);
		let sent = "";
		const app = createConversationRoutes(database, {
			masterKey: key,
			fetch: captureModelFetch({
				onCapture: (request) => {
					sent = JSON.stringify(request.messages);
				},
			}).fetch,
		});
		const post = async (path: string, body: GenerationBody | GenerationPreviewBody) =>
			app.handle(
				new Request(`http://localhost/api/conversations/${conversation.id}/generations${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
		const preview = await post("/preview", { target: { kind: "send", content: "Light it." } });
		expect(preview.status).toBe(200);
		const { previewId, promptPlan } = await preview.json();
		const accepted = await post("", {
			kind: "send",
			expectedRevision: (await readConversation(app, conversation.id)).revision,
			content: "Light it.",
			previewId,
			promptPlan,
		});
		expect(accepted.status).toBe(200);
		await completeGeneration(app, conversation.id, (await accepted.json()).generationId);
		expect(sent).toContain("The lantern is lit and swinging.");
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

test("a Generation holding a record of a Box no longer loaded still settles on recovery, keeping the record as captured", async () => {
	const database = openObservedDatabase();
	try {
		await loadBoxes([
			builtInBoxes,
			installPlugins({
				lantern: {
					fields: 'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: {} }',
					server: "export default { records: { initial: 0, fold: (state) => state } };",
				},
			}),
		]);
		const conversation = createChat(database);
		const instance = insertBox(database, conversation.id, "lantern");
		const accepted = acceptTestGeneration(
			database,
			conversation,
			{ kind: "send", expectedRevision: conversation.revision, content: "Light it." },
			{
				seed: "lantern-seed",
				timestamp: "2026-10-14T00:00:00.000Z",
				boxRecords: { lantern: { instance, record: { lit: true } } },
			},
		);
		checkpointFromStart(database, { conversationId: conversation.id, generationId: accepted.generationId, content: "The wick catches." });
		await loadBoxes([builtInBoxes]);
		expect(recoverActiveGenerations(database)).toMatchObject({ interrupted: 1, failed: 0 });
		const stored = database
			.query<{ value: string }, [number]>(
				"SELECT value FROM message_variant_data WHERE message_variant_id = ? AND namespace = 'box:lantern'",
			)
			.get(accepted.provisionalVariantId);
		expect(stored === null ? null : JSON.parse(stored.value)).toEqual({ automatic: { lit: true } });
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

test("a Chat keeps its preset and its Generations once a Box in it is no longer loaded", async () => {
	const database = openObservedDatabase();
	try {
		await loadBoxes([builtInBoxes, installPlugins({ lantern: { fields: 'instructions: "The lantern is lit.", alwaysRender: true' } })]);
		const conversation = createChat(database);
		insertBox(database, conversation.id, "lantern");
		await loadBoxes([builtInBoxes]);
		withProfile(database);
		const app = createConversationRoutes(database, { masterKey: key, fetch: captureModelFetch().fetch });
		const preset = await readPreset(app, conversation.id);
		const block = preset.slots.find(({ reference }) => reference === "box:lantern");
		if (block === undefined) throw new Error("The preset lost the Lantern's block.");
		expect((await duplicateBlock(database, preset.id, block.id)).status).toBe(422);
		const generationId = await startGeneration(app, conversation.id, (await readConversation(app, conversation.id)).revision);
		expect((await readInspection(app, conversation.id, generationId)).promptPlan.blocks.map(({ content }) => content)).not.toContain(
			"The lantern is lit.",
		);
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

test("a non-JSON Box state is refused with the Box's id, and a changed JSON state marks a preview stale", async () => {
	const database = openObservedDatabase();
	try {
		await loadBoxes([
			builtInBoxes,
			installPlugins({
				lantern: {
					fields: 'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: {} }',
					server: 'export default { records: { initial: null, fold: () => new Map([["lit", true]]) } };',
				},
			}),
		]);
		const conversation = createChat(database);
		const instance = insertBox(database, conversation.id, "lantern");
		const boxes = participatingBoxes(serverBoxes(), [{ reference: "box:lantern", enabled: true, role: "system", content: "" }], {
			lantern: { state: "enabled", instance },
		});
		const message = database
			.query<{ id: number }, [number]>(
				"INSERT INTO messages (conversation_id, position, timestamp) VALUES (?, 0, '2026-01-01') RETURNING id",
			)
			.get(conversation.id)!;
		const variant = database
			.query<{ id: number }, [number]>(
				"INSERT INTO message_variant (message_id, position, content, timestamp, selected) VALUES (?, 0, 'Lit it.', '2026-01-01', 1) RETURNING id",
			)
			.get(message.id)!;
		writeAutomaticRecord(drizzle(database), boxDescriptor("lantern"), instance, variant.id, {}, sha256("Lit it."));
		expect(() => readBoxFolds(drizzle(database), [variant.id], {}, boxes)).toThrow(
			"The lantern Box's records.fold result is invalid at /: Expected union value.",
		);
		const read = {
			database,
			conversationId: conversation.id,
			seed: "seed",
			intent: "respond" as const,
			human: { id: 1, name: "Ann" },
			cast: [],
			messages: [],
			pending: undefined,
		};
		expect(fingerprintBoxes(captureBoxes(boxes, {}, { lantern: { slots: new Map(), state: { lit: 1 } } }, {}, read))).not.toBe(
			fingerprintBoxes(captureBoxes(boxes, {}, { lantern: { slots: new Map(), state: { lit: 2 } } }, {}, read)),
		);
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

test("reinserting a participating Box makes its inspected Prompt Plan stale", async () => {
	const database = openObservedDatabase();
	try {
		await loadBoxes([
			builtInBoxes,
			installPlugins({
				lantern: {
					fields: 'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: {} }',
					server:
						"export default { records: { initial: null, fold: (state) => state }, advance: { run: async () => ({ items: [], record: {} }) } };",
				},
			}),
		]);
		const conversation = createChat(database);
		insertBox(database, conversation.id, "lantern");
		withProfile(database);
		const app = createConversationRoutes(database, { masterKey: key, fetch: captureModelFetch().fetch });
		const post = async (path: string, body: GenerationBody | GenerationPreviewBody) =>
			app.handle(
				new Request(`http://localhost/api/conversations/${conversation.id}/generations${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
		const preview = await post("/preview", { target: { kind: "send", content: "Light it." } });
		expect(preview.status).toBe(200);
		const { previewId, promptPlan } = await preview.json();
		setBoxState(database, conversation.id, "lantern", "absent");
		insertBox(database, conversation.id, "lantern");
		const response = await post("", {
			kind: "send",
			expectedRevision: (await readConversation(app, conversation.id)).revision,
			content: "Light it.",
			previewId,
			promptPlan,
		});
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({ reason: "The Prompt Plan is stale. Refresh it before sending." });
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

test("a capture reads in one transaction while another connection commits", async () => {
	const folder = mkdtempSync(join(tmpdir(), "ditzy-capture-"));
	pluginFolders.push(folder);
	const path = join(folder, "capture.sqlite");
	const database = openInitializedDatabase({ path });
	try {
		observeConversationWrites(database, () => () => {});
		const conversation = createChat(database);
		await loadBoxes([
			builtInBoxes,
			installPlugins({
				lantern: {
					server: `import { Database } from "bun:sqlite"; export default { dependencies: () => { const other = new Database(${JSON.stringify(path)}); other.run("UPDATE conversation SET name = 'Lantern Chat' WHERE id = ${conversation.id}"); other.close(); } };`,
				},
			}),
		]);
		insertBox(database, conversation.id, "lantern");
		database.run("UPDATE prompt_preset_block SET enabled = 0 WHERE reference = 'lore'");
		const capture = () =>
			prepareGenerationInputsSnapshot({
				database,
				conversationId: conversation.id,
				connection: null,
				target: { kind: "send", content: "Light it." },
			});
		expect(capture().conversationId).toBe(conversation.id);
	} finally {
		// close(true) finalizes the statements Drizzle prepared, so Windows releases the file before the folder is removed.
		database.close(true);
		await loadBoxes([builtInBoxes]);
	}
});

test("a plugin's routes are served as the loader built them, its client module and stylesheet from its dist folder, and nothing else in it", async () => {
	const plugins = installPlugins({
		lantern: {
			server: `${elysia} let built = false; export default { routes: () => { if (built) throw new Error("Built twice."); built = true; return new Elysia().get("/lit", () => "The lantern is lit."); } };`,
		},
	});
	mkdirSync(join(plugins, "lantern", "dist"));
	writeFileSync(join(plugins, "lantern", "dist", "client.js"), "export default {};");
	const database = openObservedDatabase();
	try {
		await loadBoxes([builtInBoxes, plugins], database);
		const app = createBoxRoutes(database);
		const served = async (path: string) => {
			const response = await app.handle(new Request(`http://localhost${path}`));
			return [response.status, response.status === 200 ? await response.text() : ""];
		};
		expect(await served("/api/boxes/lantern/lit")).toEqual([200, "The lantern is lit."]);
		expect(await served("/boxes/lantern/client.js")).toEqual([200, "export default {};"]);
		expect(await served("/boxes/lantern/client.css")).toEqual([404, ""]);
		expect(await served("/boxes/lantern/server.ts")).toEqual([404, ""]);
		expect(await served("/boxes/unloaded/client.js")).toEqual([404, ""]);
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});

const valueObject =
	'{ [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: { value: { [Symbol.for("TypeBox.Kind")]: "Any" } }, required: ["value"] }';
for (const field of ["record", "trace"] as const)
	for (const value of ["new Date()", "new Map()", "() => 1", "Infinity", '{ nested: [null, true, 3, "lit", { wick: false }] }'])
		test(`advance checks ${field} is JSON: ${value}`, async () => {
			const database = openObservedDatabase();
			try {
				await loadBoxes([
					builtInBoxes,
					installPlugins({
						lantern: {
							fields:
								'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: { value: { [Symbol.for("TypeBox.Kind")]: "Any" } }, required: ["value"] }',
							server: `export default { records: { initial: 0, fold: (state) => state }, advance: { ${field === "trace" ? `trace: ${valueObject}, ` : ""}run: async () => ({ items: [], ${field}: { value: ${value} } }) } };`,
						},
					}),
				]);
				const inputs = captureBoxes(
					participatingBoxes(serverBoxes(), [{ reference: "box:lantern", enabled: true, role: "system", content: "" }], {
						lantern: { state: "enabled", instance: "instance" },
					}),
					{},
					{},
					{},
					{
						database,
						conversationId: 1,
						seed: "seed",
						intent: "respond",
						human: { id: 1, name: "Ann" },
						cast: [],
						messages: [],
						pending: undefined,
					},
				);
				const result = advanceBoxes(inputs, () => ({
					signal: new AbortController().signal,
					llm: () => undefined,
					decide: async () => {
						throw new Error("No decisions expected.");
					},
					embed: async () => [],
				}));
				if (value.startsWith("{"))
					expect((await result)["box:lantern"]?.[field]).toEqual({ value: { nested: [null, true, 3, "lit", { wick: false }] } });
				else
					await expect(result).rejects.toThrow(
						`The lantern Box's advance.run result is invalid at /${field}: Expected kind 'GenerationJsonValue'.`,
					);
			} finally {
				database.close();
				await loadBoxes([builtInBoxes]);
			}
		});

for (const value of ["new Date()", "new Map()", "() => 1", "Infinity", '{ nested: [null, true, 3, "lit", { wick: false }] }'])
	test(`digest checks records are JSON: ${value}`, async () => {
		const database = openObservedDatabase();
		let stop: (() => Promise<void>) | undefined;
		try {
			await loadBoxes([
				builtInBoxes,
				installPlugins({
					lantern: {
						fields:
							'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: { value: { [Symbol.for("TypeBox.Kind")]: "Any" } }, required: ["value"] }, decision: { summary: "", description: "", off: "", context: "" }',
						server: `export default { records: { initial: 0, fold: (state) => state, digest: { window: 0, run: async () => ({ value: ${value} }) } } };`,
					},
				}),
			]);
			const chat = createChat(database);
			insertBox(database, chat.id, "lantern");
			initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.from(key).toString("base64") } });
			configureDecisionModels(database, key);
			const message = database
				.query<{ id: number }, [number]>(
					"INSERT INTO messages (conversation_id, position, timestamp) VALUES (?, 0, '2026-01-01') RETURNING id",
				)
				.get(chat.id)!;
			const variant = database
				.query<{ id: number }, [number]>(
					"INSERT INTO message_variant (message_id, position, content, timestamp, selected) VALUES (?, 0, 'Light it.', '2026-01-01', 1) RETURNING id",
				)
				.get(message.id)!;
			stop = startBoxDigests(database);
			startBoxCatchUp(database, chat.id, "lantern");
			for (let attempt = 0; attempt < 400 && readBoxCatchUp(database, chat.id, "lantern") !== null; attempt += 1) await Bun.sleep(1);
			expect(readBoxCatchUp(database, chat.id, "lantern")).toBeNull();
			const stored = database
				.query<{ value: string }, [number]>(
					"SELECT value FROM message_variant_data WHERE message_variant_id = ? AND namespace = 'box:lantern'",
				)
				.get(variant.id)!;
			if (value.startsWith("{"))
				expect(JSON.parse(stored.value).automatic).toEqual({ value: { nested: [null, true, 3, "lit", { wick: false }] } });
			else {
				expect(JSON.parse(stored.value).automatic).toBeUndefined();
				expect(JSON.parse(stored.value).error.message).toBe(
					"The lantern Box's records.digest.run result is invalid at /: Expected kind 'GenerationJsonValue'.",
				);
			}
		} finally {
			await stop?.();
			database.close();
			await loadBoxes([builtInBoxes]);
		}
	});

const recordField = 'record: { [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: {} }';
const decisionField = 'decision: { summary: "", description: "", off: "", context: "" }';
const movesField = 'moves: { schema: { [Symbol.for("TypeBox.Kind")]: "Any" }, max: 1, label: () => "" }';
// @approved
//  The one Export the Export tests declare: an input `name`, an output
// `greeting`, each schema written as the JSON a TypeBox schema serializes to.
const stringField = '{ [Symbol.for("TypeBox.Kind")]: "String", type: "string" }';
const objectField = (fields: string, required: string) =>
	`{ [Symbol.for("TypeBox.Kind")]: "Object", type: "object", properties: { ${fields} }, required: ["${required}"] }`;
const exportsField = `exports: { greet: { description: "Greets one person.", input: ${objectField(`name: ${stringField}`, "name")}, output: ${objectField(`greeting: ${stringField}`, "greeting")} } }`;
// @approved
//  A receiver row's hook throws naming the object it ran on, which must be
// the one that declares it, as the module calls it.
const ranOn = (hook: string, owner: string) =>
	`{ throw new Error("The lantern Box's ${hook} ran on " + (this === ${owner} ? "its own object." : "another object.")); }`;
for (const [hook, outcome, server, fields = ""] of [
	[
		"advance.run",
		"result is invalid at /items/0/text: Expected string.",
		"advance: { run: async () => ({ items: [{ text: 1, priority: 0 }] }) }",
	],
	[
		"advance.run",
		"result is invalid at /items/0/priority: Expected number.",
		'advance: { run: async () => ({ items: [{ text: "lit", priority: NaN }] }) }',
	],
	["moves.render", "result is invalid at /: Expected string.", "moves: { render: () => 1 }", movesField],
	["setupError", "result is invalid at /: Expected union value.", "setupError: () => 1"],
	["dependencies", "result is invalid at /: Expected union value.", "dependencies: () => new Map()"],
	["setupError", "ran on its own object.", `setupError() ${ranOn("setupError", "box")}`],
	["dependencies", "ran on its own object.", `dependencies() ${ranOn("dependencies", "box")}`],
	[
		"dependencies",
		"ran on its own object.",
		`dependencies() ${ranOn("dependencies", "box")}, advance: { run: async () => ({ items: [] }), fingerprint: () => "" }`,
	],
	["importSillyTavernNote", "ran on its own object.", `importSillyTavernNote() ${ranOn("importSillyTavernNote", "box")}`],
	[
		"status",
		"ran on its own object.",
		`status() ${ranOn("status", "box")}, records: { digest: { window: 0, run: async () => ({}) } }`,
		`${recordField}, ${decisionField}`,
	],
	["read", "ran on its own object.", `read() ${ranOn("read", "box")}`],
	["routes", "ran on its own object.", `routes() ${ranOn("routes", "box")}`],
	["moves.render", "ran on its own object.", `moves: { render() ${ranOn("moves.render", "box.moves")} }`, movesField],
	["records.fold", "ran on its own object.", `records: { initial: 0, fold() ${ranOn("records.fold", "box.records")} }`, recordField],
	[
		"records.digest.run",
		"ran on its own object.",
		`records: { digest: { window: 0, async run() ${ranOn("records.digest.run", "box.records.digest")} } }`,
		`${recordField}, ${decisionField}`,
	],
	["advance.run", "ran on its own object.", `advance: { async run() ${ranOn("advance.run", "box.advance")} }`],
	[
		"advance.fingerprint",
		"ran on its own object.",
		`advance: { run: async () => ({ items: [] }), fingerprint() ${ranOn("advance.fingerprint", "box.advance")} }`,
	],
	["exports.greet", "ran on its own object.", `exports: { greet() ${ranOn("exports.greet", "box.exports")} }`, exportsField],
] as const)
	test(`${hook} runs on its own object and its output is checked: ${server}`, async () => {
		const {
			boxes: [lantern],
		} = await discoverBoxes([installPlugins({ lantern: { fields, server: `const box = { ${server} }; export default box;` } })]);
		// SAFETY: each plugin's hook ignores its arguments.
		const none = undefined as never;
		// SAFETY: the host reads only an async hook's signal from its context.
		const context = { signal: new AbortController().signal } as never;
		const call = async () => {
			const box = lantern?.box;
			await box?.advance?.run(none, context);
			box?.advance?.fingerprint?.(none);
			box?.moves?.render(none, "Ann");
			box?.setupError?.(none, none);
			box?.dependencies?.(none, none);
			box?.importSillyTavernNote?.("");
			box?.status?.(none, none);
			box?.read?.(none);
			box?.routes?.(none, none);
			box?.exports?.greet?.({ name: "Ann" }, none);
			box?.records?.fold?.(none, none, none);
			await box?.records?.digest?.run(none, context);
		};
		await expect(call()).rejects.toThrow(`The lantern Box's ${hook} ${outcome}`);
	});

test("the host stops waiting for a trusted Box's async hook that ignores its signal once that signal aborts", async () => {
	const {
		boxes: [lantern],
	} = await discoverBoxes([
		installPlugins({
			lantern: {
				fields: `${recordField}, ${decisionField}`,
				server:
					"const never = () => new Promise(() => {}); export default { advance: { run: never }, records: { digest: { window: 0, run: never } } };",
			},
		}),
	]);
	for (const run of [lantern?.box.advance?.run, lantern?.box.records?.digest?.run]) {
		const controller = new AbortController();
		// SAFETY: the hook ignores its input and reads nothing from its context.
		const pending = run?.(undefined as never, { signal: controller.signal } as never);
		controller.abort();
		await expect(pending).rejects.toThrow("did not settle");
	}
});

test("set-box-setup reports a throwing plugin hook as an invalid command without writing", async () => {
	const plugins = installPlugins({
		"throwing-setup": {
			fields: 'setup: { schema: { [Symbol.for("TypeBox.Kind")]: "String", type: "string" }, initial: "initial" }',
			server: 'export default { setupError: () => { throw new Error("The setup hook broke."); } };',
		},
	});
	const database = openObservedDatabase();
	try {
		await loadBoxes([builtInBoxes, plugins], database);
		const chat = createConversationWithHistory(database, { name: "Throwing setup", participants: [] });
		insertBox(database, chat.id, "throwing-setup");
		let thrown: unknown;
		try {
			applyCommand(database, {
				conversationId: chat.id,
				expectedRevision: chat.revision,
				action: { type: "set-box-setup", box: "throwing-setup", setup: "changed" },
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(InvalidConversationCommandError);
		expect(thrown).toMatchObject({ message: "The setup hook broke." });
		expect(
			database
				.query("SELECT value FROM conversation_data WHERE conversation_id = ? AND namespace = 'box:throwing-setup' AND key = 'setup'")
				.get(chat.id),
		).toBeNull();
		database
			.query(
				"INSERT INTO conversation_data (conversation_id, namespace, key, value) VALUES (?, 'box:throwing-setup', 'setup', 'malformed')",
			)
			.run(chat.id);
		thrown = undefined;
		try {
			applyCommand(database, {
				conversationId: chat.id,
				expectedRevision: chat.revision,
				action: { type: "set-box-setup", box: "throwing-setup", setup: "changed" },
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).not.toBeInstanceOf(InvalidConversationCommandError);
		expect(thrown).toMatchObject({ message: `Stored Box JSON at Chat ${chat.id} box:throwing-setup setup is malformed.` });
	} finally {
		database.close();
		await loadBoxes([builtInBoxes]);
	}
});
