import { emptyPromptChannels } from "../../shared/definition";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { openInitializedDatabase } from "../database/database";
import { sweepOrphanedImages } from "../image";
import { gifFixture, pngFixture } from "../image/image-fixtures";
import { createContract } from ".";

const prompt = emptyPromptChannels();

describe("Image routes", () => {
	let database: Database;
	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
	});
	afterEach(() => {
		database.close();
	});

	const upload = (bytes: Uint8Array) =>
		createContract(database).handle(
			new Request("http://localhost/api/images", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ data: Buffer.from(bytes).toString("base64") }),
			}),
		);
	const createPortrait = (hash: string) =>
		createContract(database).handle(
			new Request("http://localhost/api/characters/commands", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "create",
					definition: { name: "Maren", prompt, sendAppearanceImages: true, openings: [], portrait: { hash, focalX: 0.5, focalY: 0.5 } },
				}),
			}),
		);

	test("uploads metadata-stripped bytes once and serves them by hash with permanent caching", async () => {
		const original = pngFixture({ card: "chara-card" });
		const response = await upload(original);
		expect(response.status).toBe(200);
		const hash = createHash("sha256").update(pngFixture()).digest("hex");
		expect(await response.json()).toEqual({ hash });
		expect(await (await upload(original)).json()).toEqual({ hash });
		expect(database.query("SELECT hash, orphaned_at FROM image").all()).toEqual([{ hash, orphaned_at: expect.any(Number) }]);
		database.query("UPDATE image SET orphaned_at = 0 WHERE hash = ?").run(hash);
		const reuploadedAt = Date.now();
		expect((await upload(original)).status).toBe(200);
		expect(database.query<{ orphaned_at: number }, []>("SELECT orphaned_at FROM image").get()?.orphaned_at).toBeGreaterThanOrEqual(
			reuploadedAt,
		);
		const created = await createPortrait(hash);
		expect(created.status).toBe(200);
		sweepOrphanedImages(database);
		expect((await upload(original)).status).toBe(200);
		expect(database.query("SELECT orphaned_at FROM image").get()).toEqual({ orphaned_at: null });

		const served = await createContract(database).handle(new Request(`http://localhost/api/images/${hash}`));
		expect(served.status).toBe(200);
		expect(served.headers.get("content-type")).toBe("image/png");
		expect(served.headers.get("cache-control")).toContain("immutable");
		expect(Buffer.compare(Buffer.from(await served.arrayBuffer()), pngFixture())).toBe(0);
	});

	test("serves a large Image's thumbnail small, upright and with permanent caching", async () => {
		const { hash } = await (await upload(pngFixture({ width: 512, height: 768 }))).json();
		const served = await createContract(database).handle(new Request(`http://localhost/api/images/${hash}/thumbnail`));
		expect(served.headers.get("content-type")).toBe("image/webp");
		expect(served.headers.get("cache-control")).toContain("immutable");
		expect(await new Bun.Image(await served.arrayBuffer()).metadata()).toMatchObject({ width: 160, height: 240 });
	});

	test("serves an animated or already small Image as stored in place of a thumbnail", async () => {
		const animated = gifFixture();
		animated.writeUInt16LE(512, 6);
		animated.writeUInt16LE(768, 8);
		for (const stored of [animated, pngFixture()]) {
			const { hash } = await (await upload(stored)).json();
			const served = await createContract(database).handle(new Request(`http://localhost/api/images/${hash}/thumbnail`));
			expect(Buffer.compare(Buffer.from(await served.arrayBuffer()), stored)).toBe(0);
		}
	});

	test("rejects unsupported uploads with the ingest reason and no stored Image", async () => {
		const response = await upload(Buffer.from("not an image"));
		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({ outcome: "invalid", reason: "Only PNG, JPEG, WebP, and GIF images are accepted." });
		expect(database.query("SELECT hash FROM image").all()).toEqual([]);
	});

	test("rejects oversized uploads without storing them", async () => {
		const response = await upload(new Uint8Array(20 * 1024 * 1024 + 1));
		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({ outcome: "invalid", reason: "Images may be at most 20 MB." });
		expect(database.query("SELECT hash FROM image").all()).toEqual([]);
	});

	test("rejects an unknown Portrait hash with the shared image error", async () => {
		const response = await createPortrait("a".repeat(64));
		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({ outcome: "invalid", reason: "The Portrait image is missing." });
		expect(database.query("SELECT id FROM character").all()).toEqual([]);
	});

	test("answers an unknown hash with not-found", async () => {
		const response = await createContract(database).handle(new Request(`http://localhost/api/images/${"a".repeat(64)}`));
		expect(response.status).toBe(404);
	});
});
