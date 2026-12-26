import { participantSeed } from "../test-fixtures/conversation";
import { describe, expect, test } from "bun:test";
import {
	ARCHIVE_KEY,
	ARCHIVE_NAMESPACE,
	IMPORT_KEYS,
	IMPORT_NAMESPACE,
	IMPORTER_VERSION,
	VARIANT_KEYS,
	decodeSillyTavernImportReport,
	decodeSillyTavernImportSource,
} from "./adapter";
import { UNKNOWN_IMPORTED_AUTHOR_NAME, emptyImportedDefinition, projectImport } from "./import-projection";
import type { SillyTavernImportMeta } from "./adapter";
import { SillyTavernImportError } from "./errors";
import {
	blankNameFixture as blankName,
	emptyContentFixture as emptyContent,
	headerFixture as header,
	jsonl,
	provenancedPayloadFixture as provenancedPayload,
	rulershipFixture as second,
	swipeRecordFixture as swiped,
	writerFixture as first,
} from "./fixtures";

const meta: SillyTavernImportMeta = {
	filename: "lantern-house.jsonl",
	sha256: "0f5c3e0a9d0c8f5b3a9e4d6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6",
};

const project = (sourceText: string, ...participantNamePerMessage: string[]) => {
	const decoded = decodeSillyTavernImportSource(sourceText, meta);
	return projectImport(
		decoded,
		{
			participants: participantNamePerMessage.map((name) => ({ definition: emptyImportedDefinition(name) })),
			messageOwners: new Map(participantNamePerMessage.map((_, index) => [index + 1, index])),
		},
		{ exact: [], related: [] },
	);
};

// Imported Participants start with an empty typed Prompt and no openings:
// the resolved identity carries only a native nonblank name.
const importedSeed = (name: string) => participantSeed(name);

describe("SillyTavern Author's Note mapping", () => {
	const decodeNote = (metadata: Partial<typeof header.chat_metadata>) => {
		const { authorNote, report } = decodeSillyTavernImportSource(jsonl([{ ...header, chat_metadata: metadata }, first]), meta);
		return { authorNote, warnings: report.warnings };
	};

	test("maps imported participant macros regardless of case", () => {
		expect(decodeNote({ ...header.chat_metadata, note_prompt: "{{User}} guides {{CHAR}}; {{USER}} listens to {{Char}}." }).authorNote).toBe(
			"{{self}} guides {{other}}; {{self}} listens to {{other}}.",
		);
	});

	test("maps spaced participant macros in an imported note while preserving Prompt Comments", () => {
		const { authorNote } = decodeNote({ note_prompt: "{{ user }} guides {{ char }}. {{// Keep {{char}} as a reminder. }}" });
		expect(authorNote).toBe("{{self}} guides {{other}}. {{// Keep {{char}} as a reminder. }}");
	});

	test.each([
		{ note_prompt: "Keep quiet." },
		{ ...header.chat_metadata, note_position: undefined },
		{ ...header.chat_metadata, note_depth: undefined },
		{ ...header.chat_metadata, note_role: undefined },
		{ ...header.chat_metadata, note_interval: undefined },
	])("imports a note with absent settings without false warnings (%#)", (metadata) => {
		const { authorNote, warnings } = decodeNote(metadata);
		expect(authorNote).not.toBe("");
		expect(warnings).toEqual([]);
	});

	test.each([
		{ metadata: { note_prompt: "Keep quiet.", note_position: 2 }, setting: "position 2" },
		{ metadata: { note_prompt: "Keep quiet.", note_depth: 4 }, setting: "depth 4" },
	])("warns about supplied placement settings without inventing missing values (%#)", ({ metadata, setting }) => {
		const { warnings } = decodeNote(metadata);
		expect(warnings).toEqual([`Author's Note placement (${setting}) was not kept; the default Author Note slot is after history.`]);
	});

	test.each([
		{
			position: 0,
			depth: 0,
			warning: "Author's Note placement (position 0, depth 0) was not kept; the default Author Note slot is after history.",
		},
		{
			position: 2,
			depth: 4,
			warning: "Author's Note placement (position 2, depth 4) was not kept; the default Author Note slot is after history.",
		},
		{
			position: 1,
			depth: 4,
			warning: "Author's Note placement (position 1, depth 4) was not kept; the default Author Note slot is after history.",
		},
	])("warns once for Author's Note placement at position $position and depth $depth", ({ position, depth, warning }) => {
		const { warnings } = decodeNote({ ...header.chat_metadata, note_position: position, note_depth: depth });
		expect(warnings).toEqual([warning]);
	});

	test.each([
		{ role: 1, warning: "Author's Note role (1) was not kept; the default Author Note slot uses the system role." },
		{ role: 2, warning: "Author's Note role (2) was not kept; the default Author Note slot uses the system role." },
	])("warns for Author's Note role $role", ({ role, warning }) => {
		const { warnings } = decodeNote({ ...header.chat_metadata, note_role: role });
		expect(warnings).toEqual([warning]);
	});

	test.each([
		{ interval: 0, warning: "Author's Note interval (0) was not kept; the Author Note applies to every Generation." },
		{ interval: 3, warning: "Author's Note interval (3) was not kept; the Author Note applies to every Generation." },
	])("warns for Author's Note interval $interval", ({ interval, warning }) => {
		const { warnings } = decodeNote({ ...header.chat_metadata, note_interval: interval });
		expect(warnings).toEqual([warning]);
	});

	test.each([
		{ description: "empty", note: "" },
		{ description: "whitespace-only", note: " \n\t " },
		{ description: "missing", note: undefined },
	])("imports an $description Author's Note as blank without note warnings", ({ note }) => {
		expect(decodeNote({ note_prompt: note, note_position: 2, note_depth: 4, note_role: 2, note_interval: 3 })).toEqual({
			authorNote: "",
			warnings: [],
		});
	});

	test("imports supported Author's Note settings without warnings", () => {
		const { warnings } = decodeNote(header.chat_metadata);
		expect(warnings).toEqual([]);
	});
});

describe("SillyTavern JSONL adapter", () => {
	test("decodes a valid persisted report without trusting JSON prototypes", () => {
		const report = decodeSillyTavernImportReport(
			JSON.stringify({
				importerVersion: IMPORTER_VERSION,
				constructor: "spoofed prototype field",
				source: {
					filename: "lantern-house.jsonl",
					sha256: meta.sha256,
					integrity: "integrity",
					constructor: "spoofed prototype field",
				},
				counts: { messages: 2, variants: 3 },
				warnings: [],
			}),
		);

		expect(report).toEqual({
			importerVersion: IMPORTER_VERSION,
			source: {
				filename: "lantern-house.jsonl",
				sha256: meta.sha256,
				integrity: "integrity",
			},
			counts: { messages: 2, variants: 3 },
			warnings: [],
		});
	});

	test.each([
		["malformed JSON", "{"],
		["missing source", JSON.stringify({ importerVersion: IMPORTER_VERSION, counts: { messages: 1, variants: 1 }, warnings: [] })],
		["missing counts", JSON.stringify({ importerVersion: IMPORTER_VERSION, source: { filename: "x", sha256: "y" }, warnings: [] })],
	])("returns null for %s reports", (_name, value) => {
		expect(decodeSillyTavernImportReport(value)).toBeNull();
	});

	test("maps a header and payload-only records into a generic creation input", () => {
		const { input } = project(jsonl([header, first, second, blankName]), "Writer", "Rulership", UNKNOWN_IMPORTED_AUTHOR_NAME);

		expect(input.participants).toEqual([importedSeed("Writer"), importedSeed("Rulership"), importedSeed(UNKNOWN_IMPORTED_AUTHOR_NAME)]);
		// Deterministic seating by first resolved appearance: Writer human,
		// Rulership model, the blank-resolved Participant unseated. Role
		// hints (is_user etc.) had no effect on either identity or Control.
		expect(input.control).toEqual({ human: 0, model: 1 });
		expect(input.messages).toEqual([
			{
				timestamp: "2026-08-08T12:53:02.008Z",
				authorParticipantIndex: 0,
				data: [
					{
						namespace: IMPORT_NAMESPACE,
						key: IMPORT_KEYS.authorName,
						value: "Writer",
					},
				],
				variants: [
					{
						content: "tanjs is a kinda new junior trainer",
						timestamp: "2026-08-08T12:53:02.008Z",
						selected: true,
					},
				],
			},
			{
				timestamp: "2026-08-08T13:04:55.256Z",
				authorParticipantIndex: 1,
				data: [
					{
						namespace: IMPORT_NAMESPACE,
						key: IMPORT_KEYS.authorName,
						value: "Rulership",
					},
				],
				variants: [
					{
						content: "Rulership watches the track in silence.",
						timestamp: "2026-08-08T13:04:55.256Z",
						selected: true,
					},
				],
			},
			{
				timestamp: "2026-08-08T13:10:00.000Z",
				authorParticipantIndex: 2,
				data: [
					{
						namespace: IMPORT_NAMESPACE,
						key: IMPORT_KEYS.authorName,
						value: "",
					},
				],
				variants: [
					{
						content: "🔥 Wait, truly?",
						timestamp: "2026-08-08T13:10:00.000Z",
						selected: true,
					},
				],
			},
		]);
	});

	test("keeps the first nonempty record as the source header", () => {
		const source = `\n\n${JSON.stringify(header)}\n${JSON.stringify(first)}\n\n`;
		const { report } = decodeSillyTavernImportSource(source, meta);
		expect(report.counts).toEqual({ messages: 1, variants: 1 });
	});

	test("stores the canonical archive and import identity as separate conversation entries", () => {
		const { input, report } = project(jsonl([header, first, second]), "Writer", "Rulership");

		const archive = input.data?.find((entry) => entry.namespace === ARCHIVE_NAMESPACE && entry.key === ARCHIVE_KEY);
		expect(archive).toBeDefined();
		expect(JSON.parse(archive?.value ?? "")).toEqual({
			header,
			messages: [first, second],
		});

		const importEntries = input.data?.filter(
			(entry) => entry.namespace === IMPORT_NAMESPACE && entry.key !== IMPORT_KEYS.warnings && entry.key !== IMPORT_KEYS.reportJson,
		);
		expect(importEntries).toEqual([
			{
				namespace: IMPORT_NAMESPACE,
				key: IMPORT_KEYS.integrity,
				value: "9543f21f-8aab-42c8-92a4-1f6453d4b63c",
			},
			{
				namespace: IMPORT_NAMESPACE,
				key: IMPORT_KEYS.sha256,
				value: meta.sha256,
			},
			{
				namespace: IMPORT_NAMESPACE,
				key: IMPORT_KEYS.filename,
				value: "lantern-house.jsonl",
			},
			{
				namespace: IMPORT_NAMESPACE,
				key: IMPORT_KEYS.importerVersion,
				value: IMPORTER_VERSION,
			},
			{
				namespace: IMPORT_NAMESPACE,
				key: IMPORT_KEYS.countsMessages,
				value: "2",
			},
			{
				namespace: IMPORT_NAMESPACE,
				key: IMPORT_KEYS.countsVariants,
				value: "2",
			},
		]);
		expect(report).toEqual({
			importerVersion: IMPORTER_VERSION,
			source: {
				filename: "lantern-house.jsonl",
				sha256: meta.sha256,
				integrity: "9543f21f-8aab-42c8-92a4-1f6453d4b63c",
			},
			counts: { messages: 2, variants: 2 },
			warnings: [],
		});
		// The Import Projection appends the composed warnings and the JSON
		// report as the final import entries.
		expect(input.data?.at(-2)).toEqual({
			namespace: IMPORT_NAMESPACE,
			key: IMPORT_KEYS.warnings,
			value: "[]",
		});
		expect(JSON.parse(input.data?.at(-1)?.value ?? "")).toEqual(report);
	});

	test("keeps unknown and source-only fields value-lossless in the archive only", () => {
		const { input } = project(jsonl([header, first, second]), "Writer", "Rulership");

		const archive = input.data?.find((entry) => entry.namespace === ARCHIVE_NAMESPACE && entry.key === ARCHIVE_KEY);
		// SAFETY: archive.value was produced by JSON.stringify over the same fixture objects.
		const messages = JSON.parse(archive?.value ?? "").messages as unknown[];
		expect(messages[0]).toEqual(first);
		expect(messages[1]).toEqual(second);

		// The projection derives no role: the native Messages carry only the
		// captured author name, while role flags stay inside the raw archive.
		const projection = JSON.stringify(input.messages);
		expect(projection).not.toContain("is_user");
		expect(projection).not.toContain("is_system");
		expect(projection).not.toContain("future_field");
		expect(projection).not.toContain("title");
	});

	test("preserves empty payload content as an empty Variant", () => {
		const { input, report } = project(jsonl([header, emptyContent]), "Writer");
		expect(input.messages?.[0]?.variants[0]?.content).toBe("");
		expect(input.messages?.[0]?.variants[0]?.timestamp).toBe("2026-08-08T13:20:00.000Z");
		expect(report.warnings).toEqual([]);
	});

	test("aborts on invalid JSON with the offending line number", () => {
		const source = `${JSON.stringify(header)}\n${JSON.stringify(first)}\n{"broken"`;
		expect(() => decodeSillyTavernImportSource(source, meta)).toThrow(new SillyTavernImportError("Line 3 is not valid JSON."));
	});

	test("aborts on an empty source", () => {
		expect(() => decodeSillyTavernImportSource("\n\n", meta)).toThrow(new SillyTavernImportError("The source contains no records."));
	});

	test("aborts when the first record is not an object", () => {
		const source = `[1, 2]\n${JSON.stringify(first)}`;
		expect(() => decodeSillyTavernImportSource(source, meta)).toThrow(/the first record is not an object/i);
	});

	test("aborts when a later record is not an object", () => {
		const source = `${JSON.stringify(header)}\n"just a string"`;
		expect(() => decodeSillyTavernImportSource(source, meta)).toThrow(/Record at position 1 is not an object/);
	});

	test("aborts on a message without string content", () => {
		const broken = { name: "Writer", send_date: "2026-08-08T12:53:02.008Z" };
		expect(() => decodeSillyTavernImportSource(jsonl([header, broken]), meta)).toThrow(/Message at position 1 has no string content/);
	});

	test("aborts on an invalid send_date", () => {
		const broken = { name: "Writer", send_date: "yesterday", mes: "hi" };
		expect(() => decodeSillyTavernImportSource(jsonl([header, broken]), meta)).toThrow(/Message at position 1 has an invalid send_date/);
	});

	test("stores readable dates that are not ISO as ISO", () => {
		const plain = { name: "Writer", send_date: "June 19, 2023 2:20 PM UTC", mes: "hi" };
		const swipes = {
			name: "TANJS",
			send_date: "June 19, 2023 2:25 PM UTC",
			swipe_id: 0,
			swipes: ["one", "two"],
			swipe_info: [{ send_date: "June 19, 2023 2:30 PM UTC" }, {}],
		};
		const { input } = project(jsonl([header, plain, swipes]), "TANJS");
		expect(input.messages?.map(({ timestamp, variants }) => [timestamp, variants.map((variant) => variant.timestamp)])).toEqual([
			["2023-06-19T14:20:00.000Z", ["2023-06-19T14:20:00.000Z"]],
			["2023-06-19T14:25:00.000Z", ["2023-06-19T14:30:00.000Z", "2023-06-19T14:25:00.000Z"]],
		]);
	});

	test("aborts when the captured author name is missing or not a string", () => {
		const missingName = { send_date: "2026-08-08T12:53:02.008Z", mes: "hi" };
		expect(() => decodeSillyTavernImportSource(jsonl([header, missingName]), meta)).toThrow(
			/Message at position 1 has no captured author name/,
		);

		const numericName = {
			name: 42,
			send_date: "2026-08-08T12:53:02.008Z",
			mes: "hi",
		};
		expect(() => decodeSillyTavernImportSource(jsonl([header, numericName]), meta)).toThrow(
			/Message at position 1 has no captured author name/,
		);
	});

	test("derives one Variant per Swipe in source order and selects exactly swipe_id", () => {
		const { input, report } = project(jsonl([header, swiped]), "TANJS");

		const message = input.messages?.[0];
		expect(message).toEqual({
			// Message time is the earliest timestamp among its own Variants,
			// not the row send_date (13:04:55.256Z).
			timestamp: "2026-08-08T13:04:50.000Z",
			authorParticipantIndex: 0,
			data: [
				{
					namespace: IMPORT_NAMESPACE,
					key: IMPORT_KEYS.authorName,
					value: "TANJS",
				},
			],
			variants: [
				{
					content: "First alternative text",
					timestamp: "2026-08-08T13:04:50.000Z",
					selected: false,
					data: [
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.swipeIndex, value: "0" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.api, value: "custom" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.model, value: "deepseek-v4-flash" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationId, value: "1786194665138" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationStarted, value: "2026-08-08T13:04:48.000Z" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationFinished, value: "2026-08-08T13:04:49.500Z" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationDuration, value: "1500" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.timeToFirstToken, value: "1235" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.finishReason, value: "stop" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningDuration, value: "25407" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningType, value: "model" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningText, value: "reasoning for the first alternative" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningSignature, value: "signature-abc" },
					],
				},
				{
					content: "Second alternative, still saved",
					timestamp: "2026-08-08T13:04:55.256Z",
					selected: true,
					data: [
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.swipeIndex, value: "1" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.api, value: "custom" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.model, value: "deepseek-v4-flash" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationId, value: "1786194665138" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationStarted, value: "2026-08-08T13:04:52.000Z" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationFinished, value: "2026-08-08T13:04:54.000Z" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.timeToFirstToken, value: "1256" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningDuration, value: "76921" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningType, value: "model" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningText, value: "reasoning for the saved alternative" },
						// reasoning_signature is null in the source: not promoted.
					],
				},
				{
					content: "Second alternative, still saved",
					timestamp: "2026-08-08T13:04:57.000Z",
					selected: false,
					data: [
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.swipeIndex, value: "2" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.api, value: "custom" },
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.model, value: "deepseek-v4-flash" },
						// Empty reasoning and null signature are not promoted.
					],
				},
				{
					content: "",
					timestamp: "2026-08-08T13:05:00.000Z",
					selected: false,
					data: [
						{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.swipeIndex, value: "3" },
						// No swipe_info extra: nothing else to promote.
					],
				},
			],
		});

		// Duplicate-text and empty Swipes stay distinct in the count.
		expect(report.counts).toEqual({ messages: 1, variants: 4 });
	});

	test("never promotes the duplicated top-level assistant payload when Swipes exist", () => {
		const { input, report } = project(jsonl([header, swiped]), "TANJS");

		// Row-level values duplicated from the saved alternative (mes,
		// extra.api/model/gen_id, reasoning, gen_started/gen_finished) must
		// not appear anywhere in the native Message/Variant projection.
		const projection = JSON.stringify(input.messages);
		expect(projection).not.toContain("duplicate-api");
		expect(projection).not.toContain("duplicate-model");
		expect(projection).not.toContain("999999");
		expect(projection).not.toContain("duplicate reasoning");

		// The duplicated payload remains value-lossless in the raw archive.
		const archive = input.data?.find((entry) => entry.namespace === ARCHIVE_NAMESPACE && entry.key === ARCHIVE_KEY);
		// SAFETY: archive.value was produced by JSON.stringify over the same fixture object.
		const archived = JSON.parse(archive?.value ?? "") as {
			messages: unknown[];
		};
		expect(archived.messages[0]).toEqual(swiped);

		// No duplicate-import warnings are emitted for valid Swipe state.
		expect(report.warnings).toEqual([]);
	});

	test("selects an empty Swipe when the source saved it", () => {
		const emptySelected = {
			name: "TANJS",
			is_user: false,
			send_date: "2026-08-08T13:40:00.000Z",
			mes: "",
			swipes: ["", "A nonempty alternative"],
			swipe_id: 0,
			swipe_info: [{ send_date: "2026-08-08T13:40:00.000Z" }, { send_date: "2026-08-08T13:40:05.000Z" }],
		};
		const { input, report } = project(jsonl([header, emptySelected]), "TANJS");

		const variants = input.messages?.[0]?.variants ?? [];
		expect(variants).toHaveLength(2);
		expect(variants[0]?.content).toBe("");
		expect(variants[0]?.selected).toBe(true);
		expect(variants[1]?.selected).toBe(false);
		expect(input.messages?.[0]?.timestamp).toBe("2026-08-08T13:40:00.000Z");
		expect(report.warnings).toEqual([]);
	});

	test("attaches row-level provenance to a payload-only Variant", () => {
		const { input } = project(jsonl([header, provenancedPayload]), "Writer");

		expect(input.messages).toEqual([
			{
				timestamp: "2026-08-08T13:30:00.000Z",
				authorParticipantIndex: 0,
				data: [
					{
						namespace: IMPORT_NAMESPACE,
						key: IMPORT_KEYS.authorName,
						value: "Writer",
					},
				],
				variants: [
					{
						content: "A payload-only message with row provenance",
						timestamp: "2026-08-08T13:30:00.000Z",
						selected: true,
						data: [
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.api, value: "custom" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.model, value: "deepseek-v4-flash" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationId, value: "1786194665138" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationStarted, value: "2026-08-08T13:29:58.000Z" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationFinished, value: "2026-08-08T13:30:00.000Z" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.generationDuration, value: "2000" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.timeToFirstToken, value: "100" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.finishReason, value: "length" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningDuration, value: "500" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningType, value: "model" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningText, value: "row-level reasoning text" },
							{ namespace: IMPORT_NAMESPACE, key: VARIANT_KEYS.reasoningSignature, value: "signature-row" },
							// No swipe index: this Variant is not a Swipe.
						],
					},
				],
			},
		]);
	});

	test("aborts when swipe_info does not match the swipes array", () => {
		const mismatched = {
			name: "TANJS",
			send_date: "2026-08-08T13:04:55.256Z",
			mes: "x",
			swipes: ["a", "b"],
			swipe_id: 0,
			swipe_info: [{ send_date: "2026-08-08T13:04:55.256Z" }],
		};
		expect(() => decodeSillyTavernImportSource(jsonl([header, mismatched]), meta)).toThrow(
			/swipe_info that does not match its swipes array/,
		);

		const missing = {
			name: "TANJS",
			send_date: "2026-08-08T13:04:55.256Z",
			mes: "x",
			swipes: ["a", "b"],
			swipe_id: 0,
		};
		expect(() => decodeSillyTavernImportSource(jsonl([header, missing]), meta)).toThrow(/swipe_info that does not match its swipes array/);
	});

	test("aborts on an out-of-range swipe_id", () => {
		const tooHigh = {
			name: "TANJS",
			send_date: "2026-08-08T13:04:55.256Z",
			mes: "x",
			swipes: ["a", "b"],
			swipe_id: 2,
			swipe_info: [{ send_date: "2026-08-08T13:04:55.256Z" }, { send_date: "2026-08-08T13:04:55.256Z" }],
		};
		expect(() => decodeSillyTavernImportSource(jsonl([header, tooHigh]), meta)).toThrow(/out-of-range swipe_id/);

		const negative = { ...tooHigh, swipe_id: -1 };
		expect(() => decodeSillyTavernImportSource(jsonl([header, negative]), meta)).toThrow(/out-of-range swipe_id/);

		const fractional = { ...tooHigh, swipe_id: 1.5 };
		expect(() => decodeSillyTavernImportSource(jsonl([header, fractional]), meta)).toThrow(/out-of-range swipe_id/);

		const missingId = { ...tooHigh, swipe_id: undefined };
		expect(() => decodeSillyTavernImportSource(jsonl([header, missingId]), meta)).toThrow(/out-of-range swipe_id/);
	});

	test("aborts on a non-string Swipe and on a non-array swipes value", () => {
		const nonStringSwipe = {
			name: "TANJS",
			send_date: "2026-08-08T13:04:55.256Z",
			mes: "x",
			swipes: ["a", 42],
			swipe_id: 0,
			swipe_info: [{ send_date: "2026-08-08T13:04:55.256Z" }, { send_date: "2026-08-08T13:04:55.256Z" }],
		};
		expect(() => decodeSillyTavernImportSource(jsonl([header, nonStringSwipe]), meta)).toThrow(/swipe 1 is not a string/);

		const nonArray = {
			name: "TANJS",
			send_date: "2026-08-08T13:04:55.256Z",
			mes: "x",
			swipes: "nope",
			swipe_id: 0,
		};
		expect(() => decodeSillyTavernImportSource(jsonl([header, nonArray]), meta)).toThrow(/swipes value that is not an array/);
	});

	test("aborts on invalid Swipe timestamps", () => {
		const badSendDate = {
			name: "TANJS",
			send_date: "2026-08-08T13:04:55.256Z",
			mes: "x",
			swipes: ["a"],
			swipe_id: 0,
			swipe_info: [{ send_date: "yesterday" }],
		};
		expect(() => decodeSillyTavernImportSource(jsonl([header, badSendDate]), meta)).toThrow(/swipe 0 send_date has an invalid timestamp/);

		const badGenStarted = {
			name: "TANJS",
			send_date: "2026-08-08T13:04:55.256Z",
			mes: "x",
			swipes: ["a"],
			swipe_id: 0,
			swipe_info: [{ send_date: "2026-08-08T13:04:55.256Z", gen_started: "soon" }],
		};
		expect(() => decodeSillyTavernImportSource(jsonl([header, badGenStarted]), meta)).toThrow(
			/swipe 0 gen_started has an invalid timestamp/,
		);
	});
});
