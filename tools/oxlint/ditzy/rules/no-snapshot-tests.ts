import { defineRule } from "@oxlint/plugins";

const snapshotMatchers = new Set([
	"toMatchSnapshot",
	"toMatchInlineSnapshot",
	"toThrowErrorMatchingSnapshot",
	"toThrowErrorMatchingInlineSnapshot",
	"toHaveScreenshot",
]);

export const noSnapshotTestsRule = defineRule({
	meta: {
		type: "problem",
		messages: {
			snapshot:
				"Snapshot and screenshot assertions transcribe output and break on every UI tweak. Assert the behaviour a user observes; cover UI through an e2e user flow.",
		},
	},
	create(context) {
		return {
			MemberExpression(node) {
				if (node.property.type === "Identifier" && snapshotMatchers.has(node.property.name))
					context.report({ node: node.property, messageId: "snapshot" });
			},
		};
	},
});
