import { variantDataCodecs, MACRO_DATA_NAMESPACE, macroWritesKey } from "../../shared/variant-data-codecs";
import { isMacroValue, isMacroVariableName, type MacroValue, type MacroVariableWrite } from "../../shared/contract/macro-variable-write";
import type { ConversationDataEntry } from "../conversation";
import { parseGenerationJson } from "../../shared/generation-provenance";

// @approved
//  Macro records have a domain-owned namespace. Generic data commands must
// not be able to manufacture or overwrite a write because state is derived from
// selected Variants rather than from one mutable Conversation map.

const encodedName = (name: string): string => encodeURIComponent(name);

export const macroInitialValuePrefix = (presetId: number): string => `initial:${presetId}:`;

export const macroInitialValueKey = (presetId: number, name: string): string => `${macroInitialValuePrefix(presetId)}${encodedName(name)}`;

type InitialValue = Pick<ConversationDataEntry, "key" | "value">;

const parsedInitial = (entry: InitialValue, presetId: number): { name: string; value: MacroValue } | undefined => {
	const prefix = macroInitialValuePrefix(presetId);
	if (!entry.key.startsWith(prefix)) return undefined;
	let name: string;
	try {
		name = decodeURIComponent(entry.key.slice(prefix.length));
	} catch {
		return undefined;
	}
	if (!isMacroVariableName(name)) return undefined;
	const value = parseGenerationJson(entry.value, null);
	return isMacroValue(value) ? { name, value } : undefined;
};

/** @approved Convert one expansion journal into durable Variant records. */
export const macroWritesToData = (presetId: number, writes: readonly MacroVariableWrite[]): ConversationDataEntry | null => {
	if (writes.length === 0) return null;
	return { namespace: MACRO_DATA_NAMESPACE, key: macroWritesKey(presetId), value: variantDataCodecs.macroWrites.encode(writes) };
};

interface MacroHistory {
	presetId: number;
	initialData: readonly InitialValue[];
	variantIds: readonly number[];
	writes: ReadonlyMap<number, readonly MacroVariableWrite[]>;
}

export function deriveMacroState<T>(
	{ presetId, initialData, variantIds, writes }: MacroHistory,
	resolve: (name: string, value: MacroValue, variantId?: number) => T,
): Map<string, T> {
	const values = new Map<string, T>();
	for (const entry of initialData) {
		const initial = parsedInitial(entry, presetId);
		if (initial) values.set(initial.name, resolve(initial.name, initial.value));
	}
	for (const id of variantIds) {
		for (const write of writes.get(id) ?? []) {
			if (write.operation === "delete") values.delete(write.name);
			else values.set(write.name, resolve(write.name, write.value, id));
		}
	}
	return values;
}
