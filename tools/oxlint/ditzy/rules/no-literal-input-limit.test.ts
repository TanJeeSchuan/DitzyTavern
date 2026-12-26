import { RuleTester } from "../../rule-tester.ts";
import { noLiteralInputLimitRule } from "./no-literal-input-limit.ts";

new RuleTester({ languageOptions: { parserOptions: { lang: "tsx" } } }).run("no-literal-input-limit", noLiteralInputLimitRule, {
	valid: [
		{ filename: "src/boxes/phone/client.tsx", code: "const input = <Input maxLength={phoneMove.properties.text.maxLength} />;" },
		{ filename: "src/client/Panel.tsx", code: "const input = <Input max={10} rows={2} />;" },
	],
	invalid: [
		{ filename: "src/boxes/thought/client.tsx", code: "const input = <Input maxLength={80} />;", errors: [{ messageId: "literal" }] },
		{ filename: "src/client/Panel.tsx", code: 'const input = <input minLength="2" />;', errors: [{ messageId: "literal" }] },
	],
});
