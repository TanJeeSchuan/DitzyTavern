import { loreEntryFixture } from "./fixtures";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openInitializedDatabase } from "../database/database";
import type { Lorebook, LoreEntryFields } from "../../shared/contract/lorebook";
import { executeLorebookCommand, importNativeLorebook, importSillyTavernLorebook, listLorebooks, readNativeLorebook } from "./library";
import { matchLoreEntry } from "./matching";

describe("SillyTavern Lorebook import", () => {
	let database: Database;

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
	});
	afterEach(() => database.close());

	test.each(["/roll", "/name/invalid", "/abc/ii", "/abc/d", "/usr/local/", "//", "/[open/"])("keeps %s as a plain Keyword", (keyword) => {
		const { book } = importSillyTavernLorebook(database, { entries: [{ key: [keyword] }] });
		const entry = book.entries[0]!;
		expect(matchLoreEntry(entry, [{ content: keyword }]).active).toBe(true);
		expect(matchLoreEntry(entry, [{ content: keyword.slice(1) }]).active).toBe(false);
	});

	test("mixed Keywords keep their spelling, flags and word boundaries through native export and import", () => {
		const key = ["/dragons?/i", "Al", "A+B", "小明", "/roll", "/path\\/to/i"];
		const { book } = importSillyTavernLorebook(database, { entries: [{ key }] });
		const copy = importNativeLorebook(database, readNativeLorebook(database, book.id)!);
		const entry = copy.entries[0]!;
		const matches = (content: string) => matchLoreEntry(entry, [{ content }]).primary.matchedExpressions;
		expect(matches("DRAGON meets al and A+B. 小明来了 /roll at PATH/TO")).toEqual(key);
		expect(matches("Alice AAB 𐐀Al /roller")).toEqual([]);
	});

	test("applies literal word boundaries even beside a secondary regex", () => {
		const { book } = importSillyTavernLorebook(database, { entries: [{ key: ["Al"], keysecondary: ["/rain/i", "sea"] }] });
		const active = (content: string) => matchLoreEntry(book.entries[0]!, [{ content }]).active;
		expect(active("Alice in RAIN")).toBe(false);
		expect(active("Al at the seashore")).toBe(false);
		expect(active("Al in RAIN")).toBe(true);
	});

	test("only a regex's own flags determine case sensitivity", () => {
		const { book } = importSillyTavernLorebook(database, {
			entries: [
				{ key: ["/AI/", "/moon/i"], caseSensitive: false },
				{ key: ["/AI/", "Al"], caseSensitive: false },
			],
		});
		const matched = book.entries.map((entry) => matchLoreEntry(entry, [{ content: "al said MOON" }]).primary.matchedExpressions);
		expect(matched).toEqual([["/moon/i"], ["Al"]]);
		expect(matchLoreEntry(book.entries[0]!, [{ content: "AI" }]).active).toBe(true);
	});

	test("rejects regex features unsupported by the matcher even among literal Keywords", () => {
		expect(() => importSillyTavernLorebook(database, { entries: [{ key: ["port", "/(ab)\\1/"] }] })).toThrow(
			"Lorebook regular-expression syntax or flags are invalid.",
		);
	});

	test("warns only about active settings in a World Info export with default fields", () => {
		const defaults = {
			excludeRecursion: false,
			preventRecursion: false,
			sticky: null,
			delay: null,
			cooldown: null,
			probability: 100,
			useProbability: true,
			group: "",
			position: 0,
			depth: 4,
			scanDepth: null,
		};
		const { warnings } = importSillyTavernLorebook(database, {
			entries: [defaults, { ...defaults, useProbability: false, probability: 50 }, { ...defaults, probability: 0 }],
		});
		expect(warnings).toEqual(["Entry 3 uses unsupported probability behavior; probability settings were not imported."]);
	});

	test("warns about macros in explicit secondary fields and preserves them literally", () => {
		const result = importSillyTavernLorebook(database, {
			data: {
				name: "Imported",
				entries: [
					{
						comment: "Entry",
						content: "Content",
						key: ["keyword"],
						requireAny: ["{{user}}"],
						requireAll: ["{{char}}"],
						excludeAny: ["{{random}}"],
						excludeAll: ["{{scenario}}"],
					},
				],
			},
		});

		expect(result.warnings).toContain("Entry 1 contains unsupported macros; they remain literal.");
		expect(result.book.entries[0]).toMatchObject({
			requireAny: ["{{user}}"],
			requireAll: ["{{char}}"],
			excludeAny: ["{{random}}"],
			excludeAll: ["{{scenario}}"],
		});
	});

	test.each([
		{ rule: "AND ANY", selectiveLogic: 0, none: false, one: true, both: true },
		{ rule: "NOT ALL", selectiveLogic: 1, none: true, one: true, both: false },
		{ rule: "NOT ANY", selectiveLogic: 2, none: true, one: false, both: false },
		{ rule: "AND ALL", selectiveLogic: 3, none: false, one: false, both: true },
	])("activates a $rule entry by its secondary keys", ({ selectiveLogic, none, one, both }) => {
		const { book } = importSillyTavernLorebook(database, {
			entries: [{ content: "Fact", key: ["harbor"], keysecondary: ["moon", "rain"], selective: true, selectiveLogic }],
		});
		const active = (content: string) => matchLoreEntry(book.entries[0]!, [{ content }]).active;

		expect({ none: active("harbor"), one: active("harbor moon"), both: active("harbor moon rain") }).toEqual({ none, one, both });
	});
});

describe("Lorebook entry resequencing", () => {
	let database: Database;

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
	});
	afterEach(() => database.close());

	const fields = (title: string): LoreEntryFields => loreEntryFixture({ title, content: `${title} content` });

	const asBook = (applied: Lorebook | { deleted: number }): Lorebook => {
		if (!("entries" in applied)) throw new Error("The Lorebook entry command deleted the book.");
		return applied;
	};

	test("reorders into an occupied position and compacts after a delete", () => {
		const book = importNativeLorebook(database, {
			name: "World",
			description: "",
			entries: ["Alpha", "Beta", "Gamma"].map(fields),
		});
		expect(listLorebooks(database)).toEqual([{ id: book.id, name: "World", description: "", revision: 0, entryCount: 3 }]);

		// The last entry's target position is still held by an unmoved row, so
		// the renumber must move the scope aside before assigning final slots.
		const reordered = asBook(
			executeLorebookCommand(database, {
				type: "reorder-entry",
				bookId: book.id,
				entryId: book.entries[2]!.id,
				expectedRevision: 0,
				toPosition: 1,
			}),
		);
		expect(reordered.entries.map(({ title, position }) => [title, position])).toEqual([
			["Gamma", 1],
			["Alpha", 2],
			["Beta", 3],
		]);

		const compacted = asBook(
			executeLorebookCommand(database, {
				type: "delete-entry",
				bookId: book.id,
				entryId: reordered.entries[1]!.id,
				expectedRevision: reordered.revision,
			}),
		);
		expect(compacted.entries.map(({ title, position }) => [title, position])).toEqual([
			["Gamma", 1],
			["Beta", 2],
		]);
		expect(listLorebooks(database)).toEqual([{ id: book.id, name: "World", description: "", revision: 2, entryCount: 2 }]);
	});
});
