import { defineRule } from "@oxlint/plugins";

const limits = new Set(["maxLength", "minLength"]);

export const noLiteralInputLimitRule = defineRule({
	meta: {
		type: "problem",
		messages: {
			literal:
				"Read the limit from the schema the server checks, such as maxLength={schema.properties.field.maxLength}, so the input and the schema keep one value.",
		},
	},
	create(context) {
		return {
			JSXAttribute(node) {
				const value = node.value?.type === "JSXExpressionContainer" ? node.value.expression : node.value;
				if (node.name.type === "JSXIdentifier" && limits.has(node.name.name) && value?.type === "Literal")
					context.report({ node, messageId: "literal" });
			},
		};
	},
});
