import { testDirectory } from "../test-fixtures/scratch";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createApp } from "../app";
import { openInitializedDatabase } from "../database/database";
import { createConversationWithHistory, openObservedDatabase, participantSeed } from "../test-fixtures/conversation";
import { emptyPromptChannels } from "../../shared/definition";
import { acceptGeneration } from "../conversation";
import { captureGeneration } from "../workflows/generate-capture";
import { capturedAcceptanceFields } from "../workflows/generate-capture-projections";
import { gifFixture, pngFixture } from "./image-fixtures";
import { imageLookup, portraitRow, readThumbnail, sweepOrphanedImages, uploadImage } from ".";

describe("Image store and orphan sweep", () => {
	let database: Database;
	const directories: string[] = [];

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
	});

	afterEach(() => {
		try {
			database.close();
		} catch {}
		if (directories.length) Bun.gc(true);
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	const plan = (query: string) =>
		database
			.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${query}`)
			.all()
			.map(({ detail }) => detail)
			.join(" | ");

	test("image metadata, dimension lookup, expiry delete, and capture reference scan avoid reading BLOB rows", () => {
		expect(plan("SELECT hash, orphaned_at FROM image")).toContain("COVERING INDEX image_metadata_index");
		expect(plan("SELECT width, height FROM image INDEXED BY image_metadata_index WHERE hash = 'a'")).toContain(
			"COVERING INDEX image_metadata_index",
		);
		expect(plan("DELETE FROM image WHERE orphaned_at < 100")).toContain("INDEX image_orphaned_at_index");
		expect(
			plan(
				`SELECT "image_references" FROM "generation_capture" WHERE "image_references" LIKE '%image:%' OR "image_references" GLOB '${"[0-9a-f]".repeat(64)}'`,
			),
		).toContain("COVERING INDEX generation_capture_image_references_index");
	});

	test("validating a Portrait uses a covering index without reading the Image bytes", async () => {
		const { hash } = await uploadImage(database, pngFixture());
		const queries: string[] = [];
		const db = drizzle(database, { logger: { logQuery: (query) => queries.push(query) } });
		portraitRow(db, { hash, focalX: 0.25, focalY: 0.75 });
		expect(queries.map(plan)).toEqual([expect.stringContaining("COVERING INDEX")]);
	});

	test("imageLookup returns dimensions via the covering index", async () => {
		const { hash } = await uploadImage(database, pngFixture({ width: 7, height: 9 }));
		expect(imageLookup(database)(hash)).toEqual({ width: 7, height: 9 });
	});

	const thumbnailOf = async (bytes: Uint8Array) => {
		const { hash } = await uploadImage(database, bytes);
		return (await readThumbnail(drizzle(database), hash))!.bytes;
	};

	test("a thumbnail keeps the Image's shape at 160 pixels on its short side", async () => {
		const thumbnail = await thumbnailOf(pngFixture({ width: 512, height: 768 }));
		expect(await new Bun.Image(thumbnail).metadata()).toEqual({ width: 160, height: 240, format: "webp" });
	});

	test("an Image that is small, animated, too wide for WebP or damaged is its own thumbnail", async () => {
		const gif = gifFixture();
		gif.writeUInt16LE(512, 6);
		gif.writeUInt16LE(768, 8);
		const still = pngFixture({ width: 512, height: 768 });
		const animationControl = Buffer.from("\0\0\0\x08acTL\0\0\0\x02\0\0\0\0\xf3\x8d\x93\x70", "latin1");
		const headerEnd = still.indexOf("IDAT") - 4;
		const apng = Buffer.concat([still.subarray(0, headerEnd), animationControl, still.subarray(headerEnd)]);
		const damaged = pngFixture({ width: 512, height: 768 });
		damaged.fill(0, damaged.indexOf("IDAT") + 4, damaged.indexOf("IEND") - 8);
		for (const stored of [pngFixture(), gif, apng, pngFixture({ width: 22_000, height: 200 }), damaged])
			expect(Buffer.compare(await thumbnailOf(stored), stored)).toBe(0);
	});

	test("non-owning hash columns such as embedding_cache.text_hash do not keep orphaned Images alive", async () => {
		const { hash } = await uploadImage(database, pngFixture({ width: 4 }));
		database
			.query("INSERT INTO embedding_cache (space_key, text_hash, vector) VALUES ('space', ?, ?)")
			.run(hash, new Uint8Array([1, 2, 3, 4]));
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

	test("createApp defers the startup orphan sweep past return and close cancels it before it fires", async () => {
		const directory = testDirectory("image-sweep");
		directories.push(directory);
		const path = join(directory, "test.sqlite");
		const fileDb = openInitializedDatabase({ path });
		const { hash } = await uploadImage(fileDb, pngFixture({ width: 6 }));
		fileDb.query("UPDATE image SET orphaned_at = 0 WHERE hash = ?").run(hash);
		const { close } = await createApp({ database: fileDb, imageSweepDelayMs: 25 });
		expect(fileDb.query("SELECT hash FROM image").all()).toEqual([{ hash }]);
		await close();
		await Bun.sleep(60);
		const reopened = openInitializedDatabase({ path });
		try {
			expect(reopened.query("SELECT hash FROM image").all()).toEqual([{ hash }]);
		} finally {
			reopened.close();
		}
	});

	test("createApp runs the deferred startup sweep after the delay when no Generation is active", async () => {
		const { hash } = await uploadImage(database, pngFixture({ width: 8 }));
		database.query("UPDATE image SET orphaned_at = 0 WHERE hash = ?").run(hash);
		const { close } = await createApp({ database, imageSweepDelayMs: 15 });
		expect(database.query("SELECT hash FROM image").all()).toEqual([{ hash }]);
		await Bun.sleep(60);
		expect(database.query("SELECT hash FROM image").all()).toEqual([]);
		await close();
	});

	test("createApp defers the startup sweep while a live Generation is active", async () => {
		const observed = openObservedDatabase();
		try {
			const { hash } = await uploadImage(observed, pngFixture({ width: 9 }));
			observed.query("UPDATE image SET orphaned_at = 0 WHERE hash = ?").run(hash);
			const { close } = await createApp({ database: observed, imageSweepDelayMs: 25 });
			const chat = createConversationWithHistory(observed, {
				name: "Chat",
				participants: [
					participantSeed("Writer", { prompt: emptyPromptChannels() }),
					participantSeed("Maren", { prompt: emptyPromptChannels() }),
				],
				control: { human: 0, model: 1 },
			});
			const captured = await captureGeneration(observed, { kind: "send", content: "Hello" }, { connection: null, conversationId: chat.id });
			acceptGeneration(observed, capturedAcceptanceFields(captured, "2026-10-04T00:00:00.000Z"), {
				kind: "send",
				expectedRevision: chat.revision,
				content: "Hello",
			});
			await Bun.sleep(60);
			expect(observed.query("SELECT hash FROM image").all()).toEqual([{ hash }]);
			await close();
		} finally {
			try {
				observed.close();
			} catch {}
		}
	});
});

test("every column the orphan sweep cannot read is a known non-text column", () => {
	// The sweep finds live Image References by scanning TEXT columns. A new BLOB or otherwise typed column
	// that stores References would hide them, and the sweep would delete those Images after a day.
	const database = openInitializedDatabase({ path: ":memory:" });
	try {
		const unscanned = database
			.query<{ column: string }, []>(
				`SELECT m.name || '.' || c.name AS "column" FROM sqlite_schema m, pragma_table_info(m.name) c
			WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND m.name <> '__drizzle_migrations' AND upper(c.type) NOT IN ('TEXT', 'INTEGER', 'REAL')`,
			)
			.all()
			.map(({ column }) => column);
		expect(unscanned.sort()).toEqual(["embedding_cache.vector", "generation_capture.capture", "image.bytes"]);
	} finally {
		database.close();
	}
});
