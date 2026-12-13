import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import { boxFileLayerRule } from "./box-file-layer.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } }).run(
	"box-file-layer",
	boxFileLayerRule,
	{
		valid: [
			{ filename: "src/boxes/mood/server-routes.ts", code: "export {};" },
			{ filename: "src/boxes/mood/shared-descriptor.ts", code: "export {};" },
			{ filename: "src/boxes/race/logic-engine.ts", code: "export {};" },
			{ filename: "src/boxes/phone/ui-markup.ts", code: "export {};" },
			{ filename: "src/boxes/mood/helpers.test.ts", code: "export {};" },
			{ filename: "src/server/box/helpers.ts", code: "export {};" },
		],
		invalid: [
			{ filename: "src/boxes/mood/helpers.ts", code: "export {};", errors: [{ messageId: "layer" }] },
			{ filename: "src/boxes/mood/utils.tsx", code: "export {};", errors: [{ messageId: "layer" }] },
			{ filename: "src/boxes/phone/helpers/format.ts", code: "export {};", errors: [{ messageId: "nested" }] },
			{ filename: "src/boxes/phone/client/view.tsx", code: "export {};", errors: [{ messageId: "nested" }] },
			{ filename: "src/boxes/phone/server/routes.test.ts", code: "export {};", errors: [{ messageId: "nested" }] },
		],
	},
);
