import { defineRule } from "@oxlint/plugins";
import { importTarget, isTestFile, repositoryPath } from "../path.ts";

const packages = new Set(["tokenx"]);

export const purePromptCompilerRule = defineRule({
	meta: {
		type: "problem",
		messages: {
			impure:
				"The Prompt Compiler stays pure: at runtime it imports only its own folder, src/shared and pure packages, never SQLite, HTTP, SSE or credentials (ADR-0014, ADR-0032). A type-only import is fine.",
		},
	},
	create(context) {
		const path = repositoryPath(context.filename);
		if (!path.startsWith("src/server/prompt-compiler/") || isTestFile(path)) return {};
		return {
			ImportDeclaration(node) {
				if (
					node.importKind === "type" ||
					(node.specifiers.length > 0 &&
						node.specifiers.every((specifier) => specifier.type === "ImportSpecifier" && specifier.importKind === "type"))
				)
					return;
				const source = String(node.source.value);
				const target = importTarget(path, source);
				const allowed =
					target === undefined
						? packages.has(source)
						: target.startsWith("src/server/prompt-compiler/") || target.startsWith("src/shared/");
				if (!allowed) context.report({ node, messageId: "impure" });
			},
		};
	},
});
