import { describe, expect, test } from "bun:test";
import type { MacroValue } from "./contract/macro-variable-write";
import { expandMacroText as expandMacroTextWithState, validateMacroText, type AttemptEnvironmentInput } from "./prompt-macro-engine";
import { testMacroAttempt } from "./test-fixtures/prompt-macros";

const expandMacroText = (source: string, overrides: Partial<AttemptEnvironmentInput>, blockLabel: string) => {
	const { environment, state } = testMacroAttempt(overrides);
	return expandMacroTextWithState(source, environment, state, blockLabel);
};

describe("Prompt macro engine", () => {
	test("resolves case-insensitive names, nested arguments, and text utilities", () => {
		const result = expandMacroText(
			"{{SELF}} {{random::left::{{other}}}} {{space::2}}{{newline}}x{{reverse::abc}}",
			{ random: () => 0.99 },
			"instruction",
		);
		expect(result.text).toBe("Writer Maren   \nxcba");
		expect(result.warnings).toEqual([]);
	});

	test("trims and dedents scoped content unless the hash flag preserves it", () => {
		const result = expandMacroText(
			"{{trim}}\nA\n{{if::yes}}\n    one\n    two\n{{/if}}\n{{#if::yes}}\n    three\n{{/if}}",
			{},
			"instruction",
		);
		expect(result.text).toBe("A\none\ntwo\n\n    three\n");
	});

	test("trims without consuming authored sentinel-like text", () => {
		const authored = "__DITZY_TRIM_SENTINEL__";
		const result = expandMacroText(`{{trim}}\n${authored}`, {}, "instruction");
		expect(result.text).toBe(authored);
	});

	test("does not execute comments and treats split braces as escaped text", () => {
		const result = expandMacroText("before {{// {{setvar::hidden::value}} }}after \\{\\{self\\}\\} {{/if}}", {}, "instruction");
		expect(result.text).toBe("before after {{self}} {{/if}}");
		expect(result.writes).toEqual([]);
	});

	test("keeps escaped nested delimiters from closing their parent macro", () => {
		const result = expandMacroText("{{if::\\{{self}}::yes}}", {}, "instruction");
		expect(result.text).toBe("yes");
	});

	test("does not pair an escaped scope opener with a later close", () => {
		const result = expandMacroText("\\{{if::yes}}body{{/if}}", {}, "instruction");
		expect(result.text).toBe("\\body{{/if}}");
	});

	test("threads variable writes and applies shorthand arithmetic", () => {
		const result = expandMacroText(
			"{{setvar::count::2}}{{.count++}}{{.count+=3}}{{getvar::count}}",
			{ variables: new Map() },
			"instruction",
		);
		expect(result.text).toBe("36");
		expect(result.writes.at(-1)).toEqual({ name: "count", value: 6, operation: "set" });
	});

	test.each([
		{ source: "{{.name = Bob}}[{{getvar::name}}]", text: "[Bob]" },
		{ source: "{{setvar::name::Bob}}{{.name == Bob}}", text: "true" },
		{ source: "{{setvar::count::2}}{{ .count += 3 }}{{getvar::count}}", text: "5" },
		{ source: "{{setvar::count::2}}{{.count::++}}", text: "3" },
	])("ignores spaces around a shorthand operator: $source", ({ source, text }) => {
		expect(expandMacroText(source, {}, "instruction").text).toBe(text);
	});

	test("treats an oversized whitespace count as an invalid one", () => {
		expect(expandMacroText("a{{space::9999999999}}b{{newline::9999999999}}c", {}, "instruction").text).toBe("abc");
	});

	test("rolls up to 1000 dice and none for an oversized count", () => {
		let draws = 0;
		const random = () => {
			draws += 1;
			if (draws > 1000) throw new Error("The roll is unbounded.");
			return 0;
		};
		expect(expandMacroText("{{roll::1000d6}}/{{roll::9999999999999d6}}", { random }, "instruction").text).toBe("1000/");
	});

	test("keeps variable names case-sensitive and supports local aliases and array addition", () => {
		const variables = new Map<string, MacroValue>([
			["Count", 2],
			["items", ["one"]],
		]);
		const result = expandMacroText(
			"{{getvar::Count}}/{{getvar::count}}/{{addlocalvar::items::two}}{{getvar::items}}/{{.Count++}}",
			{ variables },
			"instruction",
		);
		expect(result.text).toBe('2//["one","two"]/3');
		expect(result.writes).toEqual([
			{ name: "items", value: ["one", "two"], operation: "set" },
			{ name: "Count", value: 3, operation: "set" },
		]);
		const coerced = expandMacroText(
			"{{incvar::text}}/{{addvar::text::!}}",
			{
				variables: new Map([["text", "raw"]]),
			},
			"instruction",
		);
		expect(coerced.text).toBe("raw1/");
		expect(coerced.writes).toEqual([
			{ name: "text", value: "raw1", operation: "set" },
			{ name: "text", value: "raw1!", operation: "set" },
		]);
	});

	test("appending to a variable that holds a changing value keeps one copy of what changes it", () => {
		const { environment, state } = testMacroAttempt();
		expandMacroTextWithState(`{{setvar::clock::{{time}}}}${"{{addvar::clock::x}}".repeat(12)}`, environment, state, "instruction");
		expect(state.changingVariables.get("clock")).toEqual(["{{time}}"]);
	});

	test("does not execute global shorthand operations", () => {
		const result = expandMacroText("{{$count=3}}", {}, "instruction");
		expect(result.text).toBe("{{$count=3}}");
		expect(result.writes).toEqual([]);
		expect(result.warnings).toEqual([{ block: "instruction", macro: "{{$count=3}}" }]);
		const conditional = expandMacroText("{{if::$count}}yes{{else}}no{{/if}}", {}, "instruction");
		expect(conditional.text).toBe("{{if::$count}}yes{{else}}no{{/if}}");
		expect(conditional.writes).toEqual([]);
	});

	test("keeps malformed variable names literal instead of persisting invalid state", () => {
		const result = expandMacroText("{{setvar::::x}}/{{getvar::bad.name}}", {}, "instruction");
		expect(result.text).toBe("{{setvar::::x}}/{{getvar::bad.name}}");
		expect(result.writes).toEqual([]);
		expect(result.warnings).toHaveLength(2);
	});

	test("keeps random fresh while pick stays stable for one source position", () => {
		let calls = 0;
		const input = "{{random::a::b}}/{{pick::a::b}}/{{pick::a::b}}";
		const first = expandMacroText(input, { random: () => (calls += 1) * 0.1 }, "instruction");
		const second = expandMacroText(input, { random: () => (calls += 1) * 0.1 }, "instruction");
		expect(first.text.slice(2)).toBe(second.text.slice(2));
		expect(calls).toBe(2);
	});

	test("uses the captured clock and client formatting context", () => {
		const result = expandMacroText("{{isodate}} {{isotime}} {{datetimeformat::YYYY/MM/DD HH:mm}} {{weekday}}", {}, "instruction");
		expect(result.text).toBe("2026-01-02 15:04 2026/01/02 15:04 Friday");
	});

	test("keeps a localized month name that contains a format token", () => {
		const result = expandMacroText("{{datetimeformat::DD MMMM YYYY HH:mm}}", { locale: "fi-FI" }, "instruction");
		expect(result.text).toBe("02 tammikuu 2026 15:04");
	});

	test("honors fractional explicit UTC offsets", () => {
		const result = expandMacroText(
			"{{isotime::UTC+05:30}} {{isotime::UTC-04:30}} {{isotime UTC+05:30}} {{isotime:UTC-04:30}} {{datetimeformat:YYYY-MM-DD HH:mm}}",
			{},
			"instruction",
		);
		expect(result.text).toBe("20:34 10:34 20:34 10:34 2026-01-02 15:04");
	});

	test("reports unknown macros without blocking expansion and keeps unmatched closes", () => {
		const result = expandMacroText("{{wat::{{other}}}} {{/wat}} {{self}}", {}, "instruction");
		expect(result.text).toBe("{{wat::Maren}} {{/wat}} Writer");
		expect(result.warnings).toEqual([{ block: "instruction", macro: "{{wat::{{other}}}} {{/wat}}" }]);
	});

	test("validates both conditional branches without sampling or writing", () => {
		const warnings = validateMacroText("{{if::yes}}{{random::a}}{{wat}}{{else}}{{roll::1d6}}{{/if}}", "draft");
		expect(warnings).toEqual([{ block: "draft", macro: "{{wat}}" }]);
	});

	test("evaluates nested arguments and scopes without executing the unchosen branch", () => {
		const { environment, state } = testMacroAttempt();
		const result = expandMacroTextWithState(
			"{{if::yes}}{{if::true}}{{setvar::chosen::{{self}}}}{{getvar::chosen}}{{/if}}{{else}}{{setvar::chosen::wrong}}{{/if}}",
			environment,
			state,
			"instruction",
		);
		expect(result.text).toBe("Writer");
		expect(result.writes).toEqual([{ name: "chosen", value: "Writer", operation: "set" }]);
	});
});
