import { defineRule } from "@oxlint/plugins";
import { isTestFile, repositoryPath } from "../path.ts";

const existingInterpolation = new Set([
	"src/server/image/store.ts", // The orphan sweep names every TEXT column it reads from sqlite_schema.
	"src/server/conversation/chat-summaries.ts", // Interpolates constant ORDER BY and live-content fragments.
	"src/server/conversation/generation-checkpoint.ts", // Builds constant SQL fragments with sql.raw.
]);
const statements = new Set(["query", "prepare", "run", "exec"]);

export const noInterpolatedSqlRule = defineRule({
	meta: {
		type: "problem",
		messages: {
			interpolated:
				"Bind values as parameters (`?` or Drizzle's sql`${value}`) instead of building SQL text: strict parameter binding is the rule (ADR-0005, ADR-0024).",
		},
	},
	create(context) {
		const path = repositoryPath(context.filename);
		if (!path.startsWith("src/") || isTestFile(path) || existingInterpolation.has(path)) return {};
		return {
			CallExpression(node) {
				const callee = node.callee;
				if (callee.type !== "MemberExpression" || callee.property.type !== "Identifier") return;
				const name = callee.property.name;
				const raw = name === "raw" && callee.object.type === "Identifier" && callee.object.name === "sql";
				const built = statements.has(name) && node.arguments[0]?.type === "TemplateLiteral" && node.arguments[0].expressions.length > 0;
				if (raw || built) context.report({ node, messageId: "interpolated" });
			},
		};
	},
});
