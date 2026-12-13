import { defineConfig } from "oxlint";

export default defineConfig({
	ignorePatterns: [
		".agent/**",
		".agents/**",
		".claude/**",
		".codex/**",
		".continue/**",
		".cursor/**",
		".gemini/**",
		".opencode/**",
		".pi/**",
		".roo/**",
		".windsurf/**",
		"tools/oxlint/anti-slop/**",
		"tools/oxlint/ditzy/**",
		"**/boxes/*/deps/**",
	],
	jsPlugins: [
		{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
		{ name: "ditzy", specifier: "./tools/oxlint/ditzy/index.ts" },
	],
	rules: {
		"anti-slop/no-chained-type-assertions": "error",
		"anti-slop/no-conditional-empty-object-spread": "error",
		"anti-slop/no-known-value-widening": "error",
		"anti-slop/no-object-parameters": "error",
		"anti-slop/no-reflect-apply": "error",
		"anti-slop/no-reflect-get": "error",
		"anti-slop/no-runtime-typeof": "error",
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/no-unknown-returns": "error",
		"anti-slop/no-unknown-type-aliases": "error",
		"anti-slop/no-unsafe-dictionary-type": "error",
		"anti-slop/no-unapproved-comments": [
			"warn",
			{
				// @approved
				// Repo policy: opt out file classes where comments are the deliverable.
				ignoreFilePatterns: [
					"\\.(test|spec)\\.[cm]?[jt]sx?$", // @approved test files
					"^src/shared/contract/", // @approved wire contract modules
					"^src/boxes/[^/]+/contract\\.ts$", // @approved Box wire contract modules
					"(^|/)types\\.ts$", // @approved type-definition modules
					"^scripts/", // @approved tooling scripts
				],
			},
		],
		"anti-slop/no-widen-then-assert": "error",
		"anti-slop/require-safety-comment-for-type-assertion": "error",
		"ditzy/box-file-layer": "error",
		"ditzy/no-box-tables": "error",
		"ditzy/no-interpolated-sql": "error",
		"ditzy/no-confidence-decision": "error",
		"ditzy/pure-prompt-compiler": "error",
		"ditzy/no-box-boundary-imports": "error",
		"ditzy/no-contract-definition-outside-contract": "error",
		"ditzy/no-em-dash-in-copy": "error",
		"ditzy/no-layer-dependencies-in-shared": "error",
		"ditzy/no-literal-input-limit": "error",
		"ditzy/no-manual-conversation-transaction": "error",
		"ditzy/no-conversation-internal-imports": "error",
		"ditzy/no-server-runtime-imports-in-client": "error",
		"ditzy/no-snapshot-tests": "error",
		"ditzy/no-type-alias-rename": "error",
		"ditzy/no-reexport-module": "error",
		"ditzy/no-raw-server-fetch": "error",
		"ditzy/no-unguarded-box-hook": "error",
		"ditzy/no-conversation-table-writes": "error",
	},
});
