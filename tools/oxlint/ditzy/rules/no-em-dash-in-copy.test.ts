import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import { noEmDashInCopyRule } from "./no-em-dash-in-copy.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester({ languageOptions: { parserOptions: { lang: "tsx" } } }).run(
	"no-em-dash-in-copy",
	noEmDashInCopyRule,
	{
		valid: [
			{ filename: "src/client/Panel.tsx", code: "// A comment — not copy.\nconst view = <p>Saved, then closed.</p>;" },
			{ filename: "src/boxes/race/logic-engine.ts", code: "const line = `${name} — leader`;" },
		],
		invalid: [
			{ filename: "src/client/Panel.tsx", code: "const view = <p>Saved — closed.</p>;", errors: [{ messageId: "emDash" }] },
			{ filename: "src/client/Panel.tsx", code: 'const label = suggested ? " — Suggested" : "";', errors: [{ messageId: "emDash" }] },
			{ filename: "src/client/Panel.tsx", code: "const label = `${name} — Suggested`;", errors: [{ messageId: "emDash" }] },
		],
	},
);
