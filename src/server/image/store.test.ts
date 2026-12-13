import { expect, test } from "bun:test";
import { openInitializedDatabase } from "../database/database";

test("every column the orphan sweep cannot read is a known non-text column", () => {
	// The sweep finds live Image References by scanning TEXT columns. A new BLOB or otherwise typed column
	// that stores References would hide them, and the sweep would delete those Images after a day.
	const database = openInitializedDatabase({ path: ":memory:" });
	try {
		const unscanned = database.query<{ column: string }, []>(`SELECT m.name || '.' || c.name AS "column" FROM sqlite_schema m, pragma_table_info(m.name) c
			WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND m.name <> '__drizzle_migrations' AND upper(c.type) NOT IN ('TEXT', 'INTEGER', 'REAL')`).all().map(({ column }) => column);
		expect(unscanned.sort()).toEqual(["embedding_cache.vector", "generation_capture.capture", "image.bytes"]);
	} finally { database.close(); }
});
