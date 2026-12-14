import { defineRule } from "@oxlint/plugins";
import { isTestFile, repositoryPath } from "../path.ts";

const comparisons = new Set(["<", ">", "<=", ">=", "==", "===", "!=", "!=="]);

export const noConfidenceDecisionRule = defineRule({
	meta: {
		type: "problem",
		messages: { decision: "A Decision Model's confidence is shown, never acted on: decide with its probabilities and scores (ADR-0047)." },
	},
	create(context) {
		const path = repositoryPath(context.filename);
		if (!path.startsWith("src/") || isTestFile(path)) return {};
		return {
			MemberExpression(node) {
				if (node.property.type !== "Identifier" || node.property.name !== "confidence") return;
				const parent = node.parent;
				if (parent.type === "BinaryExpression" && comparisons.has(parent.operator)) {
					const other = parent.left === node ? parent.right : parent.left;
					const presence =
						(other.type === "Identifier" && other.name === "undefined") || (other.type === "Literal" && other.value === null);
					if (!presence) context.report({ node, messageId: "decision" });
				}
				if ((parent.type === "IfStatement" || parent.type === "ConditionalExpression") && parent.test === node)
					context.report({ node, messageId: "decision" });
			},
		};
	},
});
