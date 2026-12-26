import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { isActive } from "../database/is-active";
import type { Database } from "bun:sqlite";
import { Value } from "@sinclair/typebox/value";
import { chatSummaryCast } from "../../shared/contract/workspace";
import { liveContentOf } from "./generation-checkpoint";

// @approved
//  The Workspace Chat list read model: one row per Conversation in recency
//  order with its Cast and the selected Variant of its last Message, so the
//  workspace route never reaches into Conversation tables itself.

const recency = "ORDER BY julianday(c.last_message_time) DESC";

/** @approved The Chat the workspace opens: the first in the list's order. */
export const activeChatId = (database: Database): number | null =>
	database.query<{ id: number }, []>(`SELECT c.id FROM conversation c ${recency} LIMIT 1`).get()?.id ?? null;

export const listChatSummaries = (database: Database) =>
	drizzle(database)
		.all<{
			id: number;
			name: string;
			revision: number;
			creation_time: string;
			last_message_time: string;
			cast: string;
			excerpt: string | null;
		}>(
			sql`
				SELECT c.id, c.name, c.revision, c.creation_time, c.last_message_time,
					(SELECT json_group_array(json_object('name', p.name, 'portrait', CASE WHEN pp.portrait_hash IS NULL THEN NULL ELSE json_object('hash', pp.portrait_hash, 'focalX', pp.portrait_focal_x, 'focalY', pp.portrait_focal_y) END) ORDER BY p.position) FROM participant p LEFT JOIN participant_prompt pp ON pp.participant_id = p.id WHERE p.conversation_id = c.id AND ${isActive({ deleted_at: sql`p.deleted_at` })}) AS cast,
					(SELECT ${sql.raw(liveContentOf("v"))} FROM messages m JOIN message_variant v ON v.message_id = m.id AND v.selected = 1
						WHERE m.conversation_id = c.id ORDER BY m.position DESC LIMIT 1) AS excerpt
				FROM conversation c
				${sql.raw(recency)}`,
		)
		.map((chat) => ({
			id: chat.id,
			name: chat.name,
			revision: chat.revision,
			creationTime: chat.creation_time,
			lastMessageTime: chat.last_message_time,
			cast: Value.Parse(chatSummaryCast, JSON.parse(chat.cast)),
			excerpt: (chat.excerpt ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
		}));
