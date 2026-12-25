import { generationGate } from "../generation-gate";
import type { ForkConversationBody } from "../../../shared/contract/conversation-schema";
import type { Database } from "bun:sqlite";
import type { TSchema } from "@sinclair/typebox";
import { and, asc, eq, sql } from "drizzle-orm";
import { boxIdOf } from "../../../shared/contract/box";
import type { BoxMoves } from "../../../shared/contract/box-generation";
import { isImportOwnedDataNamespace } from "../../../shared/import-data";
import { variantDataCodecs } from "../../../shared/variant-data-codecs";
import type { GenerationJsonValue } from "../../../shared/contract/json-value";
import { boxValueSchema, rewriteRowReferences, type BoxValueScope, type RowIdMaps } from "../../box/row-references";
import { chatBoxes } from "../../box/registry";
import { checkStoredBoxValue, parseStoredBoxJson } from "../../box/stored-json";
import { authorRoleOf } from "../continuation";
import { InvalidConversationCommandError } from "../errors";
import { readControlAssignment, requireConversationRevision } from "../internal";
import { toHistoricalContext } from "../message-read-projection";
import { requireConversationSummary, runConversationTransaction } from "./transaction";
import {
	conversationTable,
	conversationControlTable,
	conversationDataTable,
	conversationGenerationSettingsTable,
	conversationLorebookAttachmentTable,
	conversationLoreSettingsTable,
	conversationPromptPresetTable,
	messageTable,
	messageVariantTable,
	messageDataTable,
	messageVariantDataTable,
	participantTable,
	participantPromptTable,
	participantOpeningTable,
	participantDataTable,
	participantLorebookAttachmentTable,
} from "../../database/schema";

export function forkConversation(database: Database, input: ForkConversationBody & { conversationId: number }) {
	return runConversationTransaction(database, (db, reportChange) => {
		requireConversationRevision(db, input.conversationId, input.expectedRevision, "conversation");
		const source = db.select().from(conversationTable).where(eq(conversationTable.id, input.conversationId)).get()!;
		generationGate(db, input.conversationId, { type: "fork-conversation" });
		if (!input.name.trim()) throw new InvalidConversationCommandError("A Chat name cannot be blank.");
		const pointId = "rewind" in input.at ? input.at.rewind : input.at.through;
		const point = db
			.select()
			.from(messageTable)
			.where(and(eq(messageTable.conversation_id, input.conversationId), eq(messageTable.id, pointId)))
			.get();
		if (!point) throw new InvalidConversationCommandError("The fork point is not a Message in this Chat.");
		const pointVariants = db.select().from(messageVariantTable).where(eq(messageVariantTable.message_id, point.id)).all();
		const variantId = "through" in input.at ? input.at.variantId : undefined;
		const selected = variantId !== undefined ? pointVariants.find((v) => v.id === variantId) : pointVariants.find((v) => v.selected);
		if (!selected) throw new InvalidConversationCommandError("The selected Variant is not on the fork point.");
		if (
			"rewind" in input.at &&
			authorRoleOf(
				{ author: { participantId: point.author_participant_id }, historicalContext: toHistoricalContext(point) },
				readControlAssignment(db, input.conversationId),
			) !== "human"
		)
			throw new InvalidConversationCommandError("Only a Human-authored Message can be rewound.");

		const messages = db
			.select()
			.from(messageTable)
			.where(eq(messageTable.conversation_id, input.conversationId))
			.orderBy(asc(messageTable.position))
			.all()
			.filter((m) => ("rewind" in input.at ? m.position < point.position : m.position <= point.position));
		const now = new Date().toISOString();
		const fork = db
			.insert(conversationTable)
			.values({
				name: input.name.trim(),
				creation_time: now,
				last_message_time: messages.at(-1)?.timestamp ?? now,
				background_hash: source.background_hash,
				forked_from_conversation_id: input.conversationId,
				forked_from_message_id: point.id,
			})
			.returning()
			.get();
		const participantMap = new Map<number, number>(),
			messageMap = new Map<number, number>(),
			variantMap = new Map<number, number>();
		const maps: RowIdMaps = { participant: participantMap, message: messageMap, variant: variantMap };
		const participants = db.select().from(participantTable).where(eq(participantTable.conversation_id, input.conversationId)).all();
		for (const { id, ...row } of participants)
			participantMap.set(
				id,
				db
					.insert(participantTable)
					.values({ ...row, conversation_id: fork.id })
					.returning({ id: participantTable.id })
					.get().id,
			);
		for (const participant of participants) {
			const id = participantMap.get(participant.id)!;
			const prompt = db.select().from(participantPromptTable).where(eq(participantPromptTable.participant_id, participant.id)).get();
			if (prompt)
				db.insert(participantPromptTable)
					.values({ ...prompt, participant_id: id })
					.run();
			for (const { id: _, ...row } of db
				.select()
				.from(participantOpeningTable)
				.where(eq(participantOpeningTable.participant_id, participant.id))
				.all())
				db.insert(participantOpeningTable)
					.values({ ...row, participant_id: id })
					.run();
			for (const { id: _, ...row } of db
				.select()
				.from(participantLorebookAttachmentTable)
				.where(eq(participantLorebookAttachmentTable.participant_id, participant.id))
				.all())
				db.insert(participantLorebookAttachmentTable)
					.values({ ...row, participant_id: id })
					.run();
		}
		for (const row of db
			.select()
			.from(conversationControlTable)
			.where(eq(conversationControlTable.conversation_id, input.conversationId))
			.all())
			db.insert(conversationControlTable)
				.values({ ...row, conversation_id: fork.id, participant_id: participantMap.get(row.participant_id)! })
				.run();
		const copies = JSON.stringify(Object.fromEntries(participantMap));
		const copyOf = (column: string) => sql`${copies} ->> CAST(${sql.identifier(column)} AS TEXT)`;
		const copiedAt = new Map(
			db
				.all<{ id: number; position: number }>(
					sql`
						INSERT INTO messages (conversation_id, position, timestamp, author_participant_id, author_name, context_human_participant_id, context_model_participant_id)
						SELECT ${fork.id}, position, timestamp, ${copyOf("author_participant_id")}, author_name, ${copyOf("context_human_participant_id")}, ${copyOf("context_model_participant_id")}
						FROM messages WHERE conversation_id = ${input.conversationId} AND position <= ${messages.at(-1)?.position ?? -1}
						ORDER BY position
						RETURNING id, position`,
				)
				.map(({ id, position }) => [position, id]),
		);
		for (const { id, position } of messages) messageMap.set(id, copiedAt.get(position)!);
		const isSelected = sql`CASE WHEN m.id = ${point.id} THEN v.id = ${selected.id} ELSE v.selected END`;
		const position = input.trimVariants ? sql`1` : sql`v.position`;
		const pairs = sql`messages m JOIN messages copy ON copy.conversation_id = ${fork.id} AND copy.position = m.position JOIN message_variant v ON v.message_id = m.id`;
		const copied = sql`m.conversation_id = ${input.conversationId} AND ${input.trimVariants ? isSelected : sql`TRUE`} ORDER BY m.position, v.position`;
		db.run(sql`
			INSERT INTO message_variant (message_id, position, content, timestamp, selected)
			SELECT copy.id, ${position}, v.content, v.timestamp, ${isSelected} FROM ${pairs} WHERE ${copied}`);
		for (const { id, copyId } of db.all<{ id: number; copyId: number }>(sql`
			SELECT v.id, c.id AS copyId FROM ${pairs} JOIN message_variant c ON c.message_id = copy.id AND c.position = ${position} WHERE ${copied}`))
			variantMap.set(id, copyId);
		const omitted = new Set<string>();
		// @approved
		//  Each Box value is rewritten with the schemas of the version the source
		// Chat runs, and the fork copies the pins with the rest of the Chat's
		// data, so it runs those same versions.
		const boxes = chatBoxes(db, input.conversationId);
		const descriptors = new Map([...boxes].map(([id, { descriptor }]) => [id, descriptor]));
		const inBox = <T>(id: string, schema: TSchema | undefined, place: string, run: (schema: TSchema) => T): T => {
			if (!schema) throw new InvalidConversationCommandError(`The ${id} Box has no schema for ${place}.`);
			try {
				return run(schema);
			} catch (error) {
				throw new InvalidConversationCommandError(`The ${id} Box at ${place}: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
		const rewrite = (id: string, schema: TSchema | undefined, value: string, place: string): string =>
			inBox(id, schema, place, (checked) =>
				JSON.stringify(rewriteRowReferences(checked, parseStoredBoxJson(value, checked, place), maps, { keepMissing: false })),
			);
		// @approved
		//  A trace is rewritten as the decoded value it already is, not
		// serialized and parsed again: Box traces run to megabytes per Chat.
		const rewriteTrace = (id: string, schema: TSchema | undefined, trace: GenerationJsonValue, place: string): GenerationJsonValue =>
			inBox(id, schema, place, (checked) => {
				// SAFETY: the value was checked against the schema, and the rewrite keeps its JSON shape, replacing ids with ids.
				return rewriteRowReferences(checked, checkStoredBoxValue(trace, checked, place), maps, {
					keepMissing: true,
				}) as GenerationJsonValue;
			});
		const boxValue = (namespace: string, key: string, value: string, scope: BoxValueScope): string | undefined => {
			const id = boxIdOf(namespace);
			if (id === undefined) return isImportOwnedDataNamespace(namespace) ? undefined : value;
			const descriptor = descriptors.get(id);
			if (!descriptor) {
				omitted.add(id);
				return undefined;
			}
			if (scope === "chat" && (key === "enabled" || key === "instance")) return value;
			return rewrite(id, boxValueSchema(descriptor, scope, key), value, `${scope}/${key}`);
		};
		for (const row of db
			.select()
			.from(conversationDataTable)
			.where(eq(conversationDataTable.conversation_id, input.conversationId))
			.all()) {
			const value = boxValue(row.namespace, row.key, row.value, "chat");
			if (value !== undefined)
				db.insert(conversationDataTable)
					.values({ ...row, id: undefined, conversation_id: fork.id, value })
					.run();
		}
		for (const participant of participants)
			for (const row of db.select().from(participantDataTable).where(eq(participantDataTable.participant_id, participant.id)).all()) {
				const value = boxValue(row.namespace, row.key, row.value, "participant");
				if (value !== undefined)
					db.insert(participantDataTable)
						.values({ ...row, id: undefined, participant_id: participantMap.get(participant.id)!, value })
						.run();
			}
		// @approved
		//  The per-row copies reuse one prepared statement each: building a
		// Drizzle query for every copied row cost more than SQLite running it.
		const messageDataOf = db
			.select()
			.from(messageDataTable)
			.where(eq(messageDataTable.message_id, sql.placeholder("owner")))
			.prepare();
		const insertMessageData = db
			.insert(messageDataTable)
			.values({
				message_id: sql.placeholder("owner"),
				namespace: sql.placeholder("namespace"),
				key: sql.placeholder("key"),
				value: sql.placeholder("value"),
			})
			.prepare();
		const variantDataOf = db
			.select()
			.from(messageVariantDataTable)
			.where(eq(messageVariantDataTable.message_variant_id, sql.placeholder("owner")))
			.prepare();
		const insertVariantData = db
			.insert(messageVariantDataTable)
			.values({
				message_variant_id: sql.placeholder("owner"),
				namespace: sql.placeholder("namespace"),
				key: sql.placeholder("key"),
				value: sql.placeholder("value"),
			})
			.prepare();
		const copyMessageDataAndReadMoves = (messageId: number): BoxMoves => {
			const result: BoxMoves = {};
			for (const row of messageDataOf.all({ owner: messageId })) {
				const value = boxValue(row.namespace, row.key, row.value, "message");
				if (value === undefined) continue;
				const id = boxIdOf(row.namespace);
				if (id !== undefined && row.key === "moves") result[id] = JSON.parse(value);
				const newId = messageMap.get(messageId);
				if (newId !== undefined) insertMessageData.run({ owner: newId, namespace: row.namespace, key: row.key, value });
			}
			return result;
		};
		for (const message of messages) copyMessageDataAndReadMoves(message.id);
		for (const [oldId, newId] of variantMap)
			for (const row of variantDataOf.all({ owner: oldId })) {
				let value = boxValue(row.namespace, row.key, row.value, "variant");
				if (row.namespace === variantDataCodecs.boxTraces.namespace && row.key === variantDataCodecs.boxTraces.key) {
					const traces = variantDataCodecs.boxTraces.decode(row.value);
					for (const [reference, entry] of Object.entries(traces)) {
						const id = boxIdOf(reference);
						if (id === undefined || !descriptors.has(id)) {
							if (id !== undefined) omitted.add(id);
							delete traces[reference];
							continue;
						}
						const schema = boxes.get(id)?.box.advance?.trace;
						if (entry.trace !== undefined) entry.trace = rewriteTrace(id, schema, entry.trace, `trace/${reference}`);
					}
					value = JSON.stringify(traces);
				}
				if (value !== undefined) insertVariantData.run({ owner: newId, namespace: row.namespace, key: row.key, value });
			}
		const settings = db
			.select()
			.from(conversationGenerationSettingsTable)
			.where(eq(conversationGenerationSettingsTable.conversation_id, input.conversationId))
			.get();
		if (settings)
			db.insert(conversationGenerationSettingsTable)
				.values({ ...settings, conversation_id: fork.id })
				.run();
		const preset = db
			.select()
			.from(conversationPromptPresetTable)
			.where(eq(conversationPromptPresetTable.conversation_id, input.conversationId))
			.get();
		if (preset)
			db.insert(conversationPromptPresetTable)
				.values({ ...preset, conversation_id: fork.id })
				.run();
		const lore = db
			.select()
			.from(conversationLoreSettingsTable)
			.where(eq(conversationLoreSettingsTable.conversation_id, input.conversationId))
			.get();
		if (lore)
			db.insert(conversationLoreSettingsTable)
				.values({ ...lore, conversation_id: fork.id })
				.run();
		for (const { id: _, ...row } of db
			.select()
			.from(conversationLorebookAttachmentTable)
			.where(eq(conversationLorebookAttachmentTable.conversation_id, input.conversationId))
			.all())
			db.insert(conversationLorebookAttachmentTable)
				.values({ ...row, conversation_id: fork.id })
				.run();
		const rewind = "rewind" in input.at ? { content: selected.content, moves: copyMessageDataAndReadMoves(point.id) } : undefined;
		reportChange({ conversationId: fork.id, touchedVariantIds: [...variantMap.values()], removedVariantIds: [] });
		return { conversation: requireConversationSummary(db, fork.id), omittedBoxes: [...omitted].sort(), rewind };
	});
}
