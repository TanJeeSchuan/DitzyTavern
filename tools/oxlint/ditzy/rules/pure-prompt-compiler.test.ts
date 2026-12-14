import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import { purePromptCompilerRule } from "./pure-prompt-compiler.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } }).run("pure-prompt-compiler", purePromptCompilerRule, {
	valid: [
		{
			filename: "src/server/prompt-compiler/compile.ts",
			code: 'import { resolve } from "./images"; import { parse } from "../../shared/image-reference"; import { estimateTokenCount } from "tokenx";',
		},
		{
			filename: "src/server/prompt-compiler/types.ts",
			code: 'import type { BoxItems } from "../box/registry"; import { type SystemPlacement } from "../connection-settings/types";',
		},
		{ filename: "src/server/workflows/generate.ts", code: 'import { Database } from "bun:sqlite";' },
	],
	invalid: [
		{
			filename: "src/server/prompt-compiler/compile.ts",
			code: 'import { chatBoxes } from "../box/registry";',
			errors: [{ messageId: "impure" }],
		},
		{
			filename: "src/server/prompt-compiler/compile.ts",
			code: 'import { Database } from "bun:sqlite";',
			errors: [{ messageId: "impure" }],
		},
		{
			filename: "src/server/prompt-compiler/compile.ts",
			code: 'import { drizzle } from "drizzle-orm/bun-sqlite";',
			errors: [{ messageId: "impure" }],
		},
	],
});
