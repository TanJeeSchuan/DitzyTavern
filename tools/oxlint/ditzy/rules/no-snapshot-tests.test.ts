import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import { noSnapshotTestsRule } from "./no-snapshot-tests.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } }).run(
	"no-snapshot-tests",
	noSnapshotTestsRule,
	{
		valid: [
			{ filename: "src/client/panel.test.tsx", code: 'expect(screen.getByRole("button").textContent).toBe("Send");' },
			{ filename: "e2e/chat.spec.ts", code: 'await expect(page.getByText("Saved")).toBeVisible();' },
		],
		invalid: [
			{ filename: "src/client/panel.test.tsx", code: "expect(view).toMatchSnapshot();", errors: [{ messageId: "snapshot" }] },
			{ filename: "src/client/panel.test.tsx", code: "expect(html).toMatchInlineSnapshot(`<div/>`);", errors: [{ messageId: "snapshot" }] },
			{ filename: "e2e/chat.spec.ts", code: "await expect(page).toHaveScreenshot();", errors: [{ messageId: "snapshot" }] },
		],
	},
);
