import type { Database } from "bun:sqlite";
import { and, asc, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import { activeGenerationTable, messageTable, messageVariantTable, messageVariantDataTable, participantTable } from "../database/schema";
import { connectConversationDatabase } from "./internal";
import { readSelectedHistory } from "./selected-history";
import { liveVariantContent } from "./generation-checkpoint";

export interface ChatVariant {
	messageId: number;
	position: number;
	authorParticipantId: number | null;
	speaker: string | null;
	variantId: number;
	variantPosition: number;
	selected: boolean;
	content: string;
	active: boolean;
}

export function readChatVariants(
	database: Database,
	conversationId: number,
	options: { variantIds?: readonly number[]; includeActive?: boolean } = {},
): ChatVariant[] {
	if (options.variantIds?.length === 0) return [];
	return connectConversationDatabase(database)
		.select({
			messageId: messageTable.id,
			position: messageTable.position,
			authorParticipantId: messageTable.author_participant_id,
			speaker: messageTable.author_name,
			variantId: messageVariantTable.id,
			variantPosition: messageVariantTable.position,
			selected: messageVariantTable.selected,
			content: liveVariantContent,
			generationId: activeGenerationTable.id,
		})
		.from(messageTable)
		.innerJoin(messageVariantTable, eq(messageVariantTable.message_id, messageTable.id))
		.leftJoin(activeGenerationTable, eq(activeGenerationTable.variant_id, messageVariantTable.id))
		.where(
			and(
				eq(messageTable.conversation_id, conversationId),
				options.variantIds === undefined ? undefined : inArray(messageVariantTable.id, [...options.variantIds]),
				options.includeActive ? undefined : isNull(activeGenerationTable.id),
			),
		)
		.orderBy(asc(messageTable.position), asc(messageVariantTable.position))
		.all()
		.map(({ generationId, ...row }) => ({ ...row, active: generationId !== null }));
}

/** @approved The whole Selected path, or one source Message with up to `preceding` selected Messages before it. */
export function readSelectedPassages(
	database: Database,
	conversationId: number,
	around?: { readonly messageId: number; readonly preceding: number },
) {
	const db = connectConversationDatabase(database);
	let ids: number[] | undefined;
	if (around !== undefined) {
		const source = db
			.select({ position: messageTable.position })
			.from(messageTable)
			.where(and(eq(messageTable.id, around.messageId), eq(messageTable.conversation_id, conversationId)))
			.get();
		if (source === undefined) return [];
		ids = db
			.select({ id: messageTable.id })
			.from(messageTable)
			.innerJoin(messageVariantTable, and(eq(messageVariantTable.message_id, messageTable.id), eq(messageVariantTable.selected, true)))
			.where(and(eq(messageTable.conversation_id, conversationId), lte(messageTable.position, source.position)))
			.orderBy(desc(messageTable.position))
			.limit(around.preceding + 1)
			.all()
			.map((row) => row.id);
	}
	const read = readSelectedHistory(database, conversationId, { ids, conversationData: false });
	if (read === undefined) return undefined;
	const active = readActiveVariantIds(database, conversationId);
	return read.messages.map((message) => ({
		messageId: message.id,
		position: message.position,
		author: message.author?.capturedName ?? null,
		authorParticipantId: message.author?.participantId ?? null,
		variant:
			message.variant === null
				? null
				: {
						messageId: message.id,
						position: message.position,
						authorParticipantId: message.author?.participantId ?? null,
						speaker: message.author?.capturedName ?? null,
						variantId: message.variant.id,
						variantPosition: message.variant.position,
						selected: true,
						content: message.variant.content,
						active: active.has(message.variant.id),
					},
	}));
}

export const readMessageAuthors = (database: Database, conversationId: number) =>
	connectConversationDatabase(database)
		.select({
			messageId: messageTable.id,
			author: messageTable.author_name,
			authorParticipantId: messageTable.author_participant_id,
		})
		.from(messageTable)
		.where(eq(messageTable.conversation_id, conversationId))
		.orderBy(asc(messageTable.position))
		.all();

export interface ChatParticipant {
	id: number;
	name: string;
	removed: boolean;
}

// @approved
//  Every Participant row in Cast order, tombstones included, so names captured
//  before a Participant was removed still resolve; `removed` marks the
//  tombstones. Removal writes the tombstone's sentinel position 0, so
//  tombstones order before the active Cast. The active-Cast read stays
//  readConversationSummary / readActiveCast.
export const readParticipants = (database: Database, conversationId: number): ChatParticipant[] =>
	connectConversationDatabase(database)
		.select({
			id: participantTable.id,
			name: participantTable.name,
			deletedAt: participantTable.deleted_at,
		})
		.from(participantTable)
		.where(eq(participantTable.conversation_id, conversationId))
		.orderBy(asc(participantTable.position), asc(participantTable.id))
		.all()
		.map(({ id, name, deletedAt }) => ({ id, name, removed: deletedAt !== null }));

export const readActiveVariantIds = (database: Database, conversationId: number): Set<number> =>
	new Set(
		connectConversationDatabase(database)
			.select({ id: activeGenerationTable.variant_id })
			.from(activeGenerationTable)
			.where(eq(activeGenerationTable.conversation_id, conversationId))
			.all()
			.map((row) => row.id),
	);

/** @approved Which of these Messages and Variants are still in the Chat. */
export const readExistingSources = (
	database: Database,
	conversationId: number,
	sources: { readonly messageIds: readonly number[]; readonly variantIds: readonly number[] },
) => {
	const db = connectConversationDatabase(database);
	return {
		messageIds:
			sources.messageIds.length === 0
				? []
				: db
						.select({ id: messageTable.id })
						.from(messageTable)
						.where(and(eq(messageTable.conversation_id, conversationId), inArray(messageTable.id, [...sources.messageIds])))
						.all()
						.map(({ id }) => id),
		variantIds:
			sources.variantIds.length === 0
				? []
				: db
						.select({ id: messageVariantTable.id })
						.from(messageVariantTable)
						.innerJoin(messageTable, eq(messageTable.id, messageVariantTable.message_id))
						.where(and(eq(messageTable.conversation_id, conversationId), inArray(messageVariantTable.id, [...sources.variantIds])))
						.all()
						.map(({ id }) => id),
	};
};

export const readChatVariantIds = (database: Database, conversationId: number) =>
	connectConversationDatabase(database)
		.select({ id: messageVariantTable.id })
		.from(messageVariantTable)
		.innerJoin(messageTable, eq(messageTable.id, messageVariantTable.message_id))
		.where(eq(messageTable.conversation_id, conversationId))
		.all()
		.map(({ id }) => id);

export const readChatVariantData = (database: Database, conversationId: number, namespace: string) =>
	connectConversationDatabase(database)
		.select({
			key: messageVariantDataTable.key,
			variantId: messageVariantDataTable.message_variant_id,
			value: messageVariantDataTable.value,
		})
		.from(messageVariantDataTable)
		.innerJoin(messageVariantTable, eq(messageVariantTable.id, messageVariantDataTable.message_variant_id))
		.innerJoin(messageTable, eq(messageTable.id, messageVariantTable.message_id))
		.where(and(eq(messageTable.conversation_id, conversationId), eq(messageVariantDataTable.namespace, namespace)))
		.all();
