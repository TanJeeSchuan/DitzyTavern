import { and, eq, inArray, or } from "drizzle-orm";
import { messageVariantDataTable } from "../database/schema";
import { variantDataCodecs } from "../../shared/variant-data-codecs";
import type { GenerationProvenance } from "../../shared/contract/generation-provenance";
import type { ConversationDatabase } from "./internal";
import { loadVariantDataRows } from "./message-rows";

export interface VariantDataRecords {
	reasoning?: string;
	provenance?: GenerationProvenance | null;
}

export function readVariantData(
	db: ConversationDatabase,
	variantIds: readonly number[],
	names: readonly (keyof VariantDataRecords)[],
): Map<number, VariantDataRecords> {
	if (names.length === 0) return new Map();
	const conditions = names.map((name) => {
		const codec = variantDataCodecs[name];
		return and(eq(messageVariantDataTable.namespace, codec.namespace), inArray(messageVariantDataTable.key, [...codec.keys]));
	});
	const rows = loadVariantDataRows(db, variantIds, or(...conditions));
	const records = new Map<number, VariantDataRecords>();
	for (const [id, entries] of rows) {
		const record: VariantDataRecords = {};
		const find = (name: keyof VariantDataRecords) => {
			const codec = variantDataCodecs[name];
			return entries.find((entry) => entry.namespace === codec.namespace && entry.key === codec.key);
		};
		if (names.includes("reasoning")) {
			const entry = find("reasoning");
			if (entry) record.reasoning = variantDataCodecs.reasoning.decode(entry.value);
		}
		if (names.includes("provenance")) record.provenance = variantDataCodecs.provenance.read(entries, `Variant ${id}`);
		records.set(id, record);
	}
	return records;
}
