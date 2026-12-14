import { defineRule } from "@oxlint/plugins";

export const noEmDashInCopyRule = defineRule({
	meta: {
		type: "problem",
		messages: { emDash: "Visible copy uses no em dashes. Use a comma, a colon, parentheses, or two sentences." },
	},
	create(context) {
		if (!context.filename.endsWith(".tsx")) return {};
		return {
			JSXText(node) {
				if (node.value.includes("—")) context.report({ node, messageId: "emDash" });
			},
			Literal(node) {
				if (typeof node.value === "string" && node.value.includes("—")) context.report({ node, messageId: "emDash" });
			},
			TemplateElement(node) {
				if (node.value.raw.includes("—")) context.report({ node, messageId: "emDash" });
			},
		};
	},
});
