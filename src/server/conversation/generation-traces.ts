import { eq } from "drizzle-orm";
import { boxIdOf } from "../../shared/contract/box";
import type { BoxTraces } from "../../shared/contract/box-generation";
import type { LoreActivationRecord } from "../../shared/contract/lore-activation";
import { parseBoxTraces, parseLoreActivationRecord } from "../../shared/variant-data-codecs";
import { boxAt } from "../box/registry";
import { readBoxVersions } from "../box/version-pin";
import { generationTraceTable } from "../database/schema";
import { settleBoxValue } from "./box-values";
import type { ConversationDatabase } from "./internal";

const LORE = "lore";

export const writeGenerationTraces = (
	db: ConversationDatabase,
	variantId: number,
	{ loreActivation, boxTraces }: { readonly loreActivation: LoreActivationRecord | null; readonly boxTraces: BoxTraces },
): void => {
	const traces = Object.entries({ ...(loreActivation !== null && { [LORE]: loreActivation }), ...boxTraces });
	if (traces.length === 0) return;
	db.insert(generationTraceTable)
		.values(traces.map(([source, value]) => ({ message_variant_id: variantId, source, value: JSON.stringify(value) })))
		.run();
};

export const readGenerationTraces = (db: ConversationDatabase, conversationId: number, variantId: number) => {
	const rows = db.select().from(generationTraceTable).where(eq(generationTraceTable.message_variant_id, variantId)).all();
	const lore = rows.find(({ source }) => source === LORE);
	const boxes = rows.filter(({ source }) => source !== LORE).map(({ source, value }) => `${JSON.stringify(source)}:${value}`);
	return {
		loreActivation: lore === undefined ? null : parseLoreActivationRecord(lore.value),
		boxTraces: currentBoxTraces(db, conversationId, parseBoxTraces(`{${boxes.join()}}`)),
	};
};

// A Box's trace schema may have changed since the trace was written. Traces are
// checked here, when one is opened, because there are too many to check at each
// load. One that neither passes nor upgrades is left out, and the budget
// evidence beside it stays. A Box that is not loaded cannot be checked.
export const currentBoxTraces = (db: ConversationDatabase, conversationId: number, traces: BoxTraces): BoxTraces => {
	const pins = readBoxVersions(db, conversationId);
	return Object.fromEntries(
		Object.entries(traces).map(([reference, entry]) => {
			const { trace, ...evidence } = entry;
			const id = boxIdOf(reference);
			const loaded = id === undefined ? undefined : boxAt(id, pins[id]);
			if (trace === undefined || id === undefined || loaded === undefined) return [reference, entry];
			const schema = loaded.box.advance?.trace;
			const settled = schema === undefined ? undefined : settleBoxValue(loaded.box, schema, { kind: "trace", value: trace });
			return [reference, settled === undefined ? evidence : { ...evidence, trace: settled }];
		}),
	);
};
