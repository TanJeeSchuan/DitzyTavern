import { describe, expect, test } from "bun:test";
import { deriveMacroState, macroInitialValueKey, macroWritesToData } from ".";
import { variantDataCodecs } from "../../shared/variant-data-codecs";
import type { MacroVariableWrite } from "../../shared/contract/macro-variable-write";

describe("Macro state persistence", () => {
	test("applies writes in Message order even when the earlier Message has a newer Variant", () => {
		const initialData = [
			{ key: macroInitialValueKey(4, "turn"), value: "5" },
			{ key: macroInitialValueKey(4, "old"), value: '"discarded"' },
			{ key: macroInitialValueKey(4, "enabled"), value: "true" },
		];
		const writes = new Map<number, MacroVariableWrite[]>([
			[2, [{ name: "turn", operation: "set", value: 7 }]],
			[
				3,
				[
					{ name: "turn", operation: "set", value: 6 },
					{ name: "old", operation: "delete", value: undefined },
				],
			],
		]);
		const state = deriveMacroState({ initialData, presetId: 4, variantIds: [3, 2], writes }, (_, value) => value);
		expect(state).toEqual(
			new Map<string, number | boolean>([
				["turn", 7],
				["enabled", true],
			]),
		);
	});

	test("compacts durable writes to each variable's final assignment or deletion", () => {
		const record = macroWritesToData(4, [
			{ name: "long", operation: "set", value: "obsolete" },
			{ name: "other", operation: "set", value: true },
			{ name: "long", operation: "delete", value: undefined },
		])!;
		expect(variantDataCodecs.macroWrites.decode(record.value)).toEqual([
			{ name: "long", operation: "delete", value: undefined },
			{ name: "other", operation: "set", value: true },
		]);
	});
});
