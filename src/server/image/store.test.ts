import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createApp } from "../app";
import { openInitializedDatabase } from "../database/database";
import { pngFixture } from "./image-fixtures";
import { imageLookup, sweepOrphanedImages, uploadImage } from ".";

describe("Image store and orphan sweep", () => {
	let database: Database;

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
	});

	afterEach(() => {
		try { database.close(); } catch {}
	});

	const plan = (query: string) =>
		database.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${query}`).all().map(({ detail }) => detail).join(" | ");

	test("image metadata, dimension lookup, expiry delete, and capture reference scan avoid reading BLOB rows", () => {
		expect(plan("SELECT hash, orphaned_at FROM image")).toContain("COVERING INDEX image_metadata_index");
		expect(plan("SELECT width, height FROM image INDEXED BY image_metadata_index WHERE hash = 'a'")).toContain("COVERING INDEX image_metadata_index");
		expect(plan("DELETE FROM image WHERE orphaned_at < 100")).toContain("INDEX image_orphaned_at_index");
		expect(plan(`SELECT "image_references" FROM "generation_capture" WHERE "image_references" LIKE '%image:%' OR "image_references" GLOB '${"[0-9a-f]".repeat(64)}'`))
			.toContain("COVERING INDEX generation_capture_image_references_index");
	});

	test("imageLookup returns dimensions via the covering index", async () => {
		const { hash } = await uploadImage(database, pngFixture({ width: 7, height: 9 }));
		expect(imageLookup(database)(hash)).toEqual({ width: 7, height: 9 });
	});

	test("non-owning hash columns such as embedding_cache.text_hash do not keep orphaned Images alive", async () => {
		const { hash } = await uploadImage(database, pngFixture({ width: 4 }));
		database.query("INSERT INTO embedding_cache (space_key, text_hash, vector) VALUES ('space', ?, ?)").run(hash, new Uint8Array([1, 2, 3, 4]));
		const expiredAt = Date.now() + 24 * 60 * 60 * 1000 + 1;
		sweepOrphanedImages(database, expiredAt);
		expect(database.query("SELECT hash FROM image").all()).toEqual([]);
	});

	test("multi-column table scan retains Images referenced alongside non-hash 64-char text and exits early when empty", async () => {
		expect(sweepOrphanedImages(database).changes).toBe(0);
		const { hash } = await uploadImage(database, pngFixture({ width: 5 }));
		database.query("INSERT INTO lorebook (id, name, description) VALUES (1, ?, ?)").run("x".repeat(64), `Keep ![art](image:${hash})`);
		sweepOrphanedImages(database, Date.now() + 48 * 60 * 60 * 1000);
		expect(database.query("SELECT hash, orphaned_at FROM image").all()).toEqual([{ hash, orphaned_at: null }]);
	});

	test("createApp defers the startup orphan sweep past return and close cancels it cleanly", async () => {
		const { hash } = await uploadImage(database, pngFixture({ width: 6 }));
		database.query("UPDATE image SET orphaned_at = 0 WHERE hash = ?").run(hash);
		const { close } = await createApp({ database });
		expect(database.query("SELECT hash FROM image").all()).toEqual([{ hash }]);
		await close();
	});
});
