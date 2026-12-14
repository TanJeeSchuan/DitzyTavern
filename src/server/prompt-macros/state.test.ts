import { describe, expect, test } from "bun:test";
import { deriveMacroState, macroInitialValueKey, macroWritesToData, readMacroWrites } from "./state";
import { MACRO_DATA_NAMESPACE, variantDataCodecs } from "../../shared/variant-data-codecs";

const decodedRecords = (entry: { key: string; value: string } | null) =>
	entry === null ? [] : [{ key: entry.key, writes: variantDataCodecs.macroWrites.decodeOptional(entry.value) ?? [] }];

describe("Macro state persistence", () => {
	test("applies selected Variant writes in order while ignoring unselected siblings", () => {
		const initialData = [
			{ namespace: MACRO_DATA_NAMESPACE, key: macroInitialValueKey(4, "turn"), value: "5" },
			{ namespace: MACRO_DATA_NAMESPACE, key: macroInitialValueKey(4, "old"), value: '"discarded"' },
			{ namespace: MACRO_DATA_NAMESPACE, key: macroInitialValueKey(4, "enabled"), value: "true" },
		];
		const selected = macroWritesToData(4, [
			{ name: "turn", operation: "set", value: 6 },
			{ name: "old", operation: "delete", value: undefined },
		]);
		const unselected = macroWritesToData(4, [{ name: "turn", operation: "set", value: 99 }]);
		const state = deriveMacroState({
			initialData,
			presetId: 4,
			selectedVariants: [
				{ selected: true, macroWrites: decodedRecords(selected) },
				{ selected: false, macroWrites: decodedRecords(unselected) },
			],
		});
		expect(state).toEqual(
			new Map<string, number | boolean>([
				["turn", 6],
				["enabled", true],
			]),
		);
	});

	test("compacts durable writes to each variable's final assignment or deletion", () => {
		expect(
			readMacroWrites(
				decodedRecords(
					macroWritesToData(4, [
						{ name: "long", operation: "set", value: "obsolete" },
						{ name: "other", operation: "set", value: true },
						{ name: "long", operation: "delete", value: undefined },
					]),
				),
				4,
			),
		).toEqual([
			{ name: "long", operation: "delete", value: undefined },
			{ name: "other", operation: "set", value: true },
		]);
	});
});
