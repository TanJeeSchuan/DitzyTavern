import type { Database } from "bun:sqlite";
import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { and, eq, getTableColumns, inArray, like, sql } from "drizzle-orm";
import { boxReference } from "../../shared/contract/box";
import { boxValue } from "../../shared/contract/box-value";
import type { GenerationJsonValue } from "../../shared/contract/json-value";
import type { CheckedBox, StoredBoxValue } from "../box/contract";
import { isHostChatKey } from "../box/setup";
import {
	activeGenerationTable,
	conversationDataTable,
	conversationTable,
	messageDataTable,
	messageTable,
	messageVariantDataTable,
	messageVariantTable,
	participantDataTable,
	participantTable,
} from "../database/schema";
import { runConversationTransaction } from "./commands/transaction";
import { connectConversationDatabase, type ConversationDatabase } from "./internal";

const parsed = (text: string): GenerationJsonValue | undefined => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};
const HELD = Symbol("held");
const isObject = (value: GenerationJsonValue | undefined): value is { [key: string]: GenerationJsonValue } =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// @approved
//  The value when it passes, else the Box's upgrade of it when that passes,
// else undefined. A Box declines a value by throwing or returning it as is.
// The upgrade gets a copy, so changing it in place cannot change what the
// row is compared with, and its result must be JSON as well as pass, as
// every hook output must. An async upgrade upgrades nothing, and its
// rejection is caught here so it cannot escape the hook boundary.
export const settleBoxValue = (box: CheckedBox["box"], schema: TSchema, stored: StoredBoxValue): GenerationJsonValue | undefined => {
	if (Value.Check(schema, stored.value)) return stored.value;
	if (box.upgrade === undefined) return undefined;
	try {
		const upgraded = box.upgrade({ ...stored, value: structuredClone(stored.value) });
		if (upgraded instanceof Promise) upgraded.catch(() => undefined);
		return Value.Check(boxValue, upgraded) && Value.Check(schema, upgraded) ? upgraded : undefined;
	} catch {
		return undefined;
	}
};

/** Every record slot one Box holds on the Variants of `messageIds`, whatever instance wrote it. */
export const readChatRecordRows = (db: Pick<ConversationDatabase, "select">, namespace: string, messageIds: readonly number[]) =>
	messageIds.length === 0
		? []
		: db
				.select({ ...getTableColumns(messageVariantDataTable) })
				.from(messageVariantDataTable)
				.innerJoin(messageVariantTable, eq(messageVariantTable.id, messageVariantDataTable.message_variant_id))
				.where(
					and(
						inArray(messageVariantTable.message_id, [...messageIds]),
						eq(messageVariantDataTable.namespace, namespace),
						like(messageVariantDataTable.key, "record:%"),
					),
				)
				.all();

// @approved
//  Checks one Box's stored values in one Chat against its current schemas.
// A failing value the Box upgrades is rewritten. A failing automatic record is
// derived, so it is deleted: a catch-up digests the passage again. A trace is
// checked when it is read, not here.
// Anything else a person wrote, so it is held, its place returned, unless
// `clear` deletes it. A Chat whose values changed advances its revision.
const checkChat = (db: ConversationDatabase, conversationId: number, checked: CheckedBox, clear: boolean) => {
	const { descriptor, box } = checked;
	const namespace = boxReference(checked.id);
	const held: string[] = [];
	let changed = false;
	let setupCleared = false;
	const authored = (next: GenerationJsonValue | undefined, place: string): GenerationJsonValue | undefined | typeof HELD => {
		if (next !== undefined || clear) return next;
		held.push(place);
		return HELD;
	};
	const store = (
		current: GenerationJsonValue | undefined,
		next: GenerationJsonValue | undefined | typeof HELD,
		write: (value: string | undefined) => void,
	) => {
		if (next === HELD || (next !== undefined && JSON.stringify(next) === JSON.stringify(current))) return;
		write(next === undefined ? undefined : JSON.stringify(next));
		changed = true;
	};

	for (const row of db
		.select()
		.from(conversationDataTable)
		.where(and(eq(conversationDataTable.conversation_id, conversationId), eq(conversationDataTable.namespace, namespace)))
		.all()) {
		const setup = row.key === "setup";
		const schema = setup ? descriptor.setup?.schema : isHostChatKey(row.key) ? undefined : descriptor.values?.chat?.[row.key];
		if (schema === undefined) continue;
		const value = parsed(row.value);
		const place = setup ? `Chat ${conversationId} setup` : `Chat ${conversationId} value ${row.key}`;
		const stored: StoredBoxValue | undefined =
			value === undefined ? undefined : setup ? { kind: "setup", value } : { kind: "chat", key: row.key, value };
		const next = authored(stored && settleBoxValue(box, schema, stored), place);
		if (setup && next === undefined) setupCleared = true;
		store(value, next, (written) =>
			written === undefined
				? db.delete(conversationDataTable).where(eq(conversationDataTable.id, row.id)).run()
				: db
						.update(conversationDataTable)
						.set({ value: written, revision: sql`${conversationDataTable.revision} + 1` })
						.where(eq(conversationDataTable.id, row.id))
						.run(),
		);
	}

	const participants = db
		.select({ id: participantTable.id })
		.from(participantTable)
		.where(eq(participantTable.conversation_id, conversationId))
		.all()
		.map(({ id }) => id);
	const participantRows =
		participants.length === 0
			? []
			: db
					.select()
					.from(participantDataTable)
					.where(and(inArray(participantDataTable.participant_id, participants), eq(participantDataTable.namespace, namespace)))
					.all();
	for (const row of participantRows) {
		const schema = descriptor.values?.participant?.[row.key];
		if (schema === undefined) continue;
		const value = parsed(row.value);
		const place = `Participant ${row.participant_id} value ${row.key}`;
		store(
			value,
			authored(value === undefined ? undefined : settleBoxValue(box, schema, { kind: "participant", key: row.key, value }), place),
			(next) =>
				next === undefined
					? db.delete(participantDataTable).where(eq(participantDataTable.id, row.id)).run()
					: db.update(participantDataTable).set({ value: next }).where(eq(participantDataTable.id, row.id)).run(),
		);
	}

	const messages = db
		.select({ id: messageTable.id })
		.from(messageTable)
		.where(eq(messageTable.conversation_id, conversationId))
		.all()
		.map(({ id }) => id);
	const { moves, record } = descriptor;
	if (moves !== undefined && messages.length > 0) {
		const list = Type.Array(moves.schema, { minItems: 1, maxItems: moves.max });
		for (const row of db
			.select()
			.from(messageDataTable)
			.where(
				and(inArray(messageDataTable.message_id, messages), eq(messageDataTable.namespace, namespace), eq(messageDataTable.key, "moves")),
			)
			.all()) {
			const value = parsed(row.value);
			const place = `Message ${row.message_id} Moves`;
			const write = (written: string | undefined) =>
				written === undefined
					? db.delete(messageDataTable).where(eq(messageDataTable.id, row.id)).run()
					: db.update(messageDataTable).set({ value: written }).where(eq(messageDataTable.id, row.id)).run();
			if (!Array.isArray(value)) {
				store(value, authored(undefined, place), write);
				continue;
			}
			// @approved
			//  Each Move stands alone: passing and upgraded Moves are written, and
			// only the rejected ones are held, or dropped by a clear.
			const settled = value.map((move) => settleBoxValue(box, moves.schema, { kind: "move", value: move }));
			const kept: GenerationJsonValue[] = value.flatMap((move, index) => {
				const next = settled[index];
				return next === undefined ? (clear ? [] : [move]) : [next];
			});
			if (!clear && settled.includes(undefined)) {
				held.push(place);
				store(value, kept, write);
				continue;
			}
			store(value, kept.length === 0 ? undefined : authored(Value.Check(list, kept) ? kept : undefined, place), write);
		}
	}

	const variantRows = readChatRecordRows(db, namespace, messages);
	const writeVariantRow = (row: (typeof variantRows)[number]) => (next: string | undefined) => {
		if (next === undefined) db.delete(messageVariantDataTable).where(eq(messageVariantDataTable.id, row.id)).run();
		else db.update(messageVariantDataTable).set({ value: next }).where(eq(messageVariantDataTable.id, row.id)).run();
	};
	if (record !== undefined)
		for (const row of variantRows) {
			const slot = parsed(row.value);
			const place = `Variant ${row.message_variant_id} record`;
			const part = (key: "automatic" | "writer") =>
				isObject(slot) && slot[key] !== undefined ? settleBoxValue(box, record, { kind: "record", value: slot[key] }) : undefined;
			if (!isObject(slot)) {
				store(slot, authored(undefined, place), writeVariantRow(row));
				continue;
			}
			const automatic = part("automatic");
			const writer = slot.writer === undefined ? undefined : authored(part("writer"), `${place} writer`);
			const parts = {
				...slot,
				automatic,
				source: slot.automatic !== undefined && automatic === undefined ? undefined : slot.source,
				writer: writer === HELD ? slot.writer : writer,
			};
			const next = Object.fromEntries(
				Object.entries(parts).filter((entry): entry is [string, GenerationJsonValue] => entry[1] !== undefined),
			);
			store(
				slot,
				next.automatic === undefined && next.writer === undefined && next.error === undefined ? undefined : next,
				writeVariantRow(row),
			);
		}

	// @approved
	//  An interrupted Generation's pending record is an automatic record that
	// recovery writes to its Variant after the load, so it is upgraded or
	// dropped here too.
	const pending =
		record === undefined
			? []
			: db
					.select({ id: activeGenerationTable.id, records: activeGenerationTable.box_records_json })
					.from(activeGenerationTable)
					.where(
						and(
							eq(activeGenerationTable.conversation_id, conversationId),
							sql`instr(${activeGenerationTable.box_records_json}, ${JSON.stringify(checked.id)}) > 0`,
						),
					)
					.all();
	for (const row of pending) {
		const records = parsed(row.records);
		const entry = isObject(records) ? records[checked.id] : undefined;
		if (!isObject(records) || !isObject(entry) || entry.record === undefined || record === undefined) continue;
		const settled = settleBoxValue(box, record, { kind: "record", value: entry.record });
		const next = JSON.stringify(
			Object.fromEntries(
				Object.entries({ ...records, [checked.id]: settled === undefined ? undefined : { ...entry, record: settled } }).filter(
					(pair): pair is [string, GenerationJsonValue] => pair[1] !== undefined,
				),
			),
		);
		if (next !== JSON.stringify(records)) {
			db.update(activeGenerationTable).set({ box_records_json: next }).where(eq(activeGenerationTable.id, row.id)).run();
			changed = true;
		}
	}

	if (changed)
		db.update(conversationTable)
			.set({ revision: sql`${conversationTable.revision} + 1` })
			.where(eq(conversationTable.id, conversationId))
			.run();
	return { held, setupCleared };
};

// @approved
//  Checks a Box's stored values in every Chat, one Chat write each, and
// returns the places it held and the Chats whose setup it deleted. It reports
// no change: the digest queue would read every digesting Box's records on the
// Variants, and another Box's held record there would fail the write. A
// catch-up digests dropped records.
export const checkBoxValuesInChats = (database: Database, checked: CheckedBox, clear: boolean) => {
	const chats = connectConversationDatabase(database)
		.select({ id: conversationTable.id })
		.from(conversationTable)
		.all()
		.map(({ id: conversationId }) => ({
			conversationId,
			...runConversationTransaction(database, (db) => checkChat(db, conversationId, checked, clear)),
		}));
	return {
		held: chats.flatMap(({ held }) => held),
		setupsCleared: chats.flatMap(({ conversationId, setupCleared }) => (setupCleared ? [conversationId] : [])),
	};
};
