import type { Database } from "bun:sqlite";
import { eq, sql } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { imageTable, type PortraitColumnRow } from "../database/schema";
import type { ImageLookup } from "../prompt-compiler";
import type { Portrait } from "../../shared/contract/image";
import { ingestImage } from "./ingest";
import { InvalidImageError } from "./errors";

type ImageDatabase = BunSQLiteDatabase<Record<string, never>>;

export const uploadImage = async (database: Database, bytes: Uint8Array) => storeImage(database, await ingestImage(bytes));

/** @approved Stores an ingested Image synchronously, so a caller can do it inside its own transaction. */
export const storeImage = (database: Database, image: Awaited<ReturnType<typeof ingestImage>>) => {
	drizzle(database)
		.insert(imageTable)
		.values({
			hash: image.hash,
			bytes: image.bytes,
			media_type: image.mediaType,
			byte_size: image.bytes.byteLength,
			width: image.width,
			height: image.height,
			orphaned_at: Date.now(),
		})
		.onConflictDoUpdate({
			target: imageTable.hash,
			set: { orphaned_at: sql`CASE WHEN ${imageTable.orphaned_at} IS NULL THEN NULL ELSE ${Date.now()} END` },
		})
		.run();
	return { hash: image.hash };
};

// @approved
//  Tables that store internal metadata, encrypted secrets, model catalogs, or
// caches rather than user-authored content or Portraits. Skipping them avoids
// scanning large non-owning tables and prevents SHA-256 columns (such as
// embedding_cache.text_hash or artifact.sha256) from matching bare image hashes.
const NON_OWNER_TABLES = [
	"image",
	"box_image_grant",
	"embedding_cache",
	"connection_secret",
	"connection_provider",
	"connection_profile",
	"connection_profile_pinned_model",
	"connection_profile_discovery_model",
	"connection_profile_text_only_model",
	"box_schema",
	"artifact",
	"__drizzle_migrations",
];

export const sweepOrphanedImages = (database: Database, now = Date.now()) =>
	database
		.transaction(() => {
			const images = database.query<{ hash: string; orphaned_at: number | null }, []>("SELECT hash, orphaned_at FROM image").all();
			if (images.length === 0) return { changes: 0, lastInsertRowid: 0 };
			// @approved
			// Every persisted TEXT value in an owning table is a potential owner:
			// References are found by their `image:` scheme, and bare hash columns such
			// as Portraits by holding exactly one hash. Over-matching only keeps an Image
			// longer. Each table is scanned once across all its TEXT columns, and the
			// scan stops as soon as every stored Image is accounted for.
			const imageHashes = new Set(images.map(({ hash }) => hash));
			const referenced = new Set<string>();
			const reference = /image:([0-9a-f]{64})/g;
			const exactHash = /^[0-9a-f]{64}$/;
			const bareHash = `GLOB '${"[0-9a-f]".repeat(64)}'`;
			const excluded = NON_OWNER_TABLES.map((name) => `'${name}'`).join(", ");
			const textColumns = database
				.query<{ table: string; column: string }, []>(
					`
		SELECT m.name AS "table", c.name AS "column" FROM sqlite_schema m, pragma_table_info(m.name) c
		WHERE m.type = 'table' AND m.name NOT IN (${excluded}) AND m.name NOT LIKE 'sqlite_%' AND upper(c.type) = 'TEXT'`,
				)
				.all();
			for (const [table, entries] of Map.groupBy(textColumns, ({ table }) => table)) {
				const columns = entries.map(({ column }) => `"${column}"`);
				const predicate = columns.map((column) => `${column} LIKE '%image:%' OR ${column} ${bareHash}`).join(" OR ");
				for (const row of database
					.query<Record<string, string | null>, []>(`SELECT ${columns.join(", ")} FROM "${table}" WHERE ${predicate}`)
					.iterate()) {
					for (const value of Object.values(row)) {
						if (value === null) continue;
						if (value.length === 64 && exactHash.test(value)) {
							if (imageHashes.has(value)) referenced.add(value);
						} else {
							for (const match of value.matchAll(reference)) {
								if (imageHashes.has(match[1]!)) referenced.add(match[1]!); // @approved `reference` always captures the hash.
							}
						}
					}
					if (referenced.size === imageHashes.size) break;
				}
				if (referenced.size === imageHashes.size) break;
			}
			const update = database.query("UPDATE image SET orphaned_at = ? WHERE hash = ?");
			for (const image of images) {
				if (referenced.has(image.hash)) {
					if (image.orphaned_at !== null) update.run(null, image.hash);
				} else if (image.orphaned_at === null) update.run(now, image.hash);
			}
			return database.query("DELETE FROM image WHERE orphaned_at < ?").run(now - 24 * 60 * 60 * 1000);
		})
		.immediate();

export const imageExists = (db: ImageDatabase, hash: string) =>
	db.select({ hash: imageTable.hash }).from(imageTable).where(eq(imageTable.hash, hash)).get() !== undefined;

export const readImage = (db: ImageDatabase, hash: string) => db.select().from(imageTable).where(eq(imageTable.hash, hash)).get();

const THUMBNAIL_SHORT_SIDE = 160;
export const readThumbnail = async (db: ImageDatabase, hash: string) => {
	const image = readImage(db, hash);
	if (image === undefined) return undefined;
	const scale = THUMBNAIL_SHORT_SIDE / Math.min(image.width, image.height);
	const animated = image.media_type === "image/gif" || image.bytes.includes("acTL") || image.bytes.includes("ANMF");
	if (scale >= 1 || animated) return image;
	const longSide = Math.round(Math.max(image.width, image.height) * scale);
	const resized = new Bun.Image(image.bytes).resize(longSide, longSide, { fit: "inside" }).webp().bytes();
	return resized.then(
		(bytes) => ({ bytes, media_type: "image/webp" }),
		() => image,
	);
};
export const portraitRow = (db: ImageDatabase, portrait: Portrait | undefined): PortraitColumnRow => {
	if (portrait !== undefined && !imageExists(db, portrait.hash)) throw new InvalidImageError("The Portrait image is missing.");
	return {
		portrait_hash: portrait?.hash ?? null,
		portrait_focal_x: portrait?.focalX ?? null,
		portrait_focal_y: portrait?.focalY ?? null,
	};
};
export const imageLookup =
	(database: Database): ImageLookup =>
	(hash) =>
		database
			.query<{ width: number; height: number }, [string]>("SELECT width, height FROM image INDEXED BY image_metadata_index WHERE hash = ?")
			.get(hash) ?? undefined;
export const imageLoader = (database: Database) => (hash: string) => {
	const row = readImage(drizzle(database), hash);
	return row === undefined ? undefined : { bytes: row.bytes, mediaType: row.media_type };
};
