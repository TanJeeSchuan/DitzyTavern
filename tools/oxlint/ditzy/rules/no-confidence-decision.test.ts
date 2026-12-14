import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import { noConfidenceDecisionRule } from "./no-confidence-decision.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } }).run("no-confidence-decision", noConfidenceDecisionRule, {
	valid: [
		{ filename: "src/boxes/memory/client-source.tsx", code: "const label = `${Math.round(answer.confidence * 100)}%`;" },
		{ filename: "src/boxes/memory/server-extraction.ts", code: "const claim = { text, confidence: answer.confidence };" },
		{
			filename: "src/boxes/memory/server-extraction.ts",
			code: "if (support.confidence !== undefined) confidence.support = support.confidence;",
		},
		{ filename: "src/server/decision-model/index.test.ts", code: "expect(answer.confidence > 0.5).toBe(true);" },
	],
	invalid: [
		{
			filename: "src/server/lorebook/semantic.ts",
			code: "if (answer.confidence > 0.8) include(entry);",
			errors: [{ messageId: "decision" }],
		},
		{
			filename: "src/boxes/memory/server-recall.ts",
			code: "const kept = answer.confidence ? claim : null;",
			errors: [{ messageId: "decision" }],
		},
	],
});
