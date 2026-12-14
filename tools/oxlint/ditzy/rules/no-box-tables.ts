import { defineRule } from "@oxlint/plugins";
import { isTestFile, repositoryPath } from "../path.ts";

const ddl = /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|TRIGGER|VIEW)\b/i;

export const noBoxTablesRule = defineRule({
	meta: {
		type: "problem",
		messages: {
			table:
				"A Box cannot add tables: keep its data in the host's Box storage scopes, which the host stores, removes and checks against the Box's schemas (ADR-0050).",
		},
	},
	create(context) {
		const path = repositoryPath(context.filename);
		if (!path.startsWith("src/boxes/") || isTestFile(path)) return {};
		return {
			ImportDeclaration(node) {
				if (node.source.value === "drizzle-orm/sqlite-core") context.report({ node, messageId: "table" });
			},
			Literal(node) {
				if (typeof node.value === "string" && ddl.test(node.value)) context.report({ node, messageId: "table" });
			},
			TemplateElement(node) {
				if (ddl.test(node.value.raw)) context.report({ node, messageId: "table" });
			},
		};
	},
});
