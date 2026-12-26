import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInitializedDatabase } from "./database";

/** Everything the database occupies on disk, database file and write-ahead log together. */
const diskBytes = async (path: string): Promise<number> =>
	(await stat(path).catch(() => ({ size: 0 }))).size + (await stat(`${path}-wal`).catch(() => ({ size: 0 }))).size;

const pragma = (database: ReturnType<typeof openInitializedDatabase>, name: "page_size" | "page_count" | "freelist_count"): number =>
	database.query<Record<string, number>, []>(`PRAGMA ${name}`).get()?.[name] ?? 0;

test("reclaims the dead pages a previous open left behind, and only those", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ditzy-reclaim-"));
	const path = join(directory, "app.sqlite");
	try {
		const seeded = openInitializedDatabase({ path });
		seeded.exec("CREATE TABLE churn (payload BLOB)");
		seeded.exec("INSERT INTO churn (payload) VALUES (zeroblob(34000000))");
		seeded.exec("DELETE FROM churn");
		const deadPages = pragma(seeded, "freelist_count");
		const pagesBefore = pragma(seeded, "page_count");
		expect(deadPages * pragma(seeded, "page_size")).toBeGreaterThanOrEqual(32 * 1024 * 1024);
		// close(true) finalizes the statements Drizzle prepared, so Windows releases the file before the folder is removed.
		seeded.close(true);
		const bytesBefore = await diskBytes(path);

		const reclaimed = openInitializedDatabase({ path });
		expect(pragma(reclaimed, "freelist_count")).toBe(0);
		expect(pragma(reclaimed, "page_count")).toBeLessThan(pagesBefore);
		expect(pragma(reclaimed, "page_count")).toBeGreaterThan(0);
		expect(await diskBytes(path)).toBeLessThan(bytesBefore * 0.6);
		reclaimed.exec("INSERT INTO churn (payload) VALUES (zeroblob(4096))");
		reclaimed.exec("DELETE FROM churn");
		const pagesWithSmallDebt = pragma(reclaimed, "page_count");
		reclaimed.close(true);

		const reopened = openInitializedDatabase({ path });
		expect(pragma(reopened, "freelist_count")).toBeGreaterThan(0);
		expect(pragma(reopened, "page_count")).toBe(pagesWithSmallDebt);
		reopened.close(true);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
