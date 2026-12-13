import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import { noBoxTablesRule } from "./no-box-tables.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } }).run("no-box-tables", noBoxTablesRule, {
	valid: [
		{
			filename: "src/boxes/mood/server.ts",
			code: 'import type { Database } from "bun:sqlite"; const note = "Create a table of moods for the writer.";',
		},
		{ filename: "src/server/database/schema.ts", code: 'import { sqliteTable } from "drizzle-orm/sqlite-core";' },
		{ filename: "src/boxes/mood/server.test.ts", code: 'db.run("CREATE TABLE scratch (id)");' },
	],
	invalid: [
		{
			filename: "src/boxes/mood/server.ts",
			code: 'import { sqliteTable } from "drizzle-orm/sqlite-core";',
			errors: [{ messageId: "table" }],
		},
		{ filename: "src/boxes/mood/server.ts", code: 'db.run("CREATE TABLE mood_log (id INTEGER)");', errors: [{ messageId: "table" }] },
		{ filename: "src/boxes/mood/server.ts", code: "db.run(`alter table mood_log add column ${name}`);", errors: [{ messageId: "table" }] },
	],
});
