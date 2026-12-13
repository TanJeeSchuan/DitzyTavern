import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import { noInterpolatedSqlRule } from "./no-interpolated-sql.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } }).run("no-interpolated-sql", noInterpolatedSqlRule, {
	valid: [
		{ filename: "src/server/image/sweep.ts", code: 'database.query("UPDATE image SET orphaned_at = ? WHERE hash = ?").run(null, hash);' },
		{ filename: "src/server/image/sweep.ts", code: "database.query(`SELECT id\n FROM image`).all();" },
		{ filename: "src/server/image/sweep.ts", code: "db.select().from(imageTable).where(sql`${imageTable.hash} = ${hash}`).all();" },
		{ filename: "src/server/database/teardown.test.ts", code: "database.query(`SELECT * FROM ${name}`).all();" },
		{ filename: "src/server/image/store.ts", code: 'database.query(`SELECT "${column}" FROM "${table}"`).all();' },
	],
	invalid: [
		{
			filename: "src/server/image/sweep.ts",
			code: "database.query(`SELECT * FROM image WHERE hash = '${hash}'`).all();",
			errors: [{ messageId: "interpolated" }],
		},
		{
			filename: "src/server/conversation/read.ts",
			code: "db.run(sql.raw(`DELETE FROM messages WHERE id = ${id}`));",
			errors: [{ messageId: "interpolated" }],
		},
		{
			filename: "src/boxes/mood/server.ts",
			code: "database.exec(`DELETE FROM x WHERE y = ${y}`);",
			errors: [{ messageId: "interpolated" }],
		},
	],
});
