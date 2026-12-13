import { defineRule } from "@oxlint/plugins";
import { isTestFile, layerOf, repositoryPath } from "../path.ts";

export const boxFileLayerRule = defineRule({
	meta: {
		type: "problem",
		messages: { layer: "Name a Box file by its layer: client*, server*, shared* or contract*, or logic*/ui* in a sandboxed Box. The layer decides what it may import and where it runs." },
	},
	create(context) {
		const path = repositoryPath(context.filename);
		const name = /^src\/boxes\/[^/]+\/([^/]+\.[cm]?[jt]sx?)$/.exec(path)?.[1];
		if (name === undefined || isTestFile(path) || layerOf(path) !== undefined || /^(logic|ui)\b/.test(name)) return {};
		return { Program(node) { context.report({ node, messageId: "layer" }); } };
	},
});
