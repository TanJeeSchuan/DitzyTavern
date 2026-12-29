import type { TerminalOutcome } from "../../shared/contract/generation-phase";
// @approved
//  Drizzle schema source of truth.
// Domain modules add tables here; run `bun run db:generate` to produce migrations.

import { sql, type SQLWrapper } from "drizzle-orm";
import { blob, check, index, int, primaryKey, real, sqliteTable, type AnySQLiteColumn, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { DEFAULT_BRIEF_MESSAGE_COUNT } from "../../shared/contract/painting";
import { DEFAULT_DECISION_STATE_TOKEN_LIMIT } from "../../shared/contract/decision-model";
import type { ConnectionProfileDraftPayload } from "../../shared/contract/connection-settings";
import type { LoreAttachmentScope } from "../../shared/contract/lorebook";

export const updateSettingsTable = sqliteTable(
	"update_settings",
	{
		id: int().primaryKey().default(1),
		automatic_checks: int({ mode: "boolean" }).notNull().default(true),
	},
	(table) => [check("update_settings_singleton", sql`${table.id} = 1`)],
);

export const imageTable = sqliteTable(
	"image",
	{
		hash: text().primaryKey(),
		bytes: blob({ mode: "buffer" }).notNull(),
		media_type: text().notNull(),
		byte_size: int().notNull(),
		width: int().notNull(),
		height: int().notNull(),
		orphaned_at: int(),
	},
	(table) => [
		index("image_metadata_index").on(table.hash, table.orphaned_at, table.width, table.height),
		index("image_orphaned_at_index").on(table.orphaned_at),
	],
);

function portraitColumns() {
	return {
		portrait_hash: text(),
		portrait_focal_x: real(),
		portrait_focal_y: real(),
	};
}

const portraitComplete = (name: string, table: Record<keyof PortraitColumnRow, SQLWrapper>) => {
	const [hash, focalX, focalY] = [table.portrait_hash, table.portrait_focal_x, table.portrait_focal_y];
	return check(
		name,
		sql`(${hash} IS NULL AND ${focalX} IS NULL AND ${focalY} IS NULL) OR (${hash} IS NOT NULL AND ${focalX} IS NOT NULL AND ${focalY} IS NOT NULL)`,
	);
};

export interface PortraitColumnRow {
	portrait_hash: string | null;
	portrait_focal_x: number | null;
	portrait_focal_y: number | null;
}

// @approved
//  The shared Prompt Preset library. A preset is an ordered assembly recipe
// only: Generation Settings and text-processing scripts are deliberately not
// part of it. Chats start with Default for stories and Default (Paint) for
// painting, each identified by its own unique built-in marker.
export const promptPresetTable = sqliteTable(
	"prompt_preset",
	{
		id: int().primaryKey({ autoIncrement: true }),
		name: text().notNull(),
		is_default: int({ mode: "boolean" }).notNull().default(false),
		is_default_paint: int({ mode: "boolean" }).notNull().default(false),
		// @approved
		//  Optimistic-concurrency revision following the Character
		// Library convention: every authoritative library command carries the
		// revision the caller saw, so a stale rename or deletion cannot
		// silently act on state the caller never confirmed.
		revision: int().notNull().default(0),
	},
	(table) => [
		uniqueIndex("prompt_preset_single_default_paint")
			.on(table.is_default_paint)
			.where(sql`${table.is_default_paint} = 1`),
		uniqueIndex("prompt_preset_single_default")
			.on(table.is_default)
			.where(sql`${table.is_default} = 1`),
	],
);

// @approved
//  One ordered slot of a recipe. Enablement is stored on the slot so a
// disabled slot keeps its place in the order rather than leaving it. The
// outgoing role is stored per occurrence so deliberate duplicates can be
// presented differently; history rows keep it null because their entries
// carry the roles of their own Messages.
export const promptPresetBlockTable = sqliteTable(
	"prompt_preset_block",
	{
		id: int().primaryKey({ autoIncrement: true }),
		preset_id: int()
			.notNull()
			.references(() => promptPresetTable.id, { onDelete: "cascade" }),
		position: int().notNull(),
		reference: text().notNull(),
		enabled: int({ mode: "boolean" }).notNull().default(true),
		role: text({ enum: ["system", "user", "assistant"] }),
		// @approved
		//  The authored instruction block's own metadata and text, and a Box
		// block's instructions. Null on every other referenced occurrence:
		// the preset stores references, never rendered Participant or
		// history content.
		name: text(),
		content: text(),
	},
	(table) => [
		uniqueIndex("prompt_preset_block_position_unique").on(table.preset_id, table.position),
		uniqueIndex("prompt_preset_single_lore_block")
			.on(table.preset_id)
			.where(sql`${table.reference} = 'lore'`),
		uniqueIndex("prompt_preset_single_cast_appearance")
			.on(table.preset_id)
			.where(sql`${table.reference} = 'cast-appearance'`),
		uniqueIndex("prompt_preset_single_brief_instruction")
			.on(table.preset_id)
			.where(sql`${table.reference} = 'brief-instruction'`),
		uniqueIndex("prompt_preset_single_box_block")
			.on(table.preset_id, table.reference)
			.where(sql`${table.reference} LIKE 'box:%'`),
		check(
			"prompt_preset_block_shape_check",
			sql`(
				${table.reference} = 'history'
				AND ${table.role} IS NULL
				AND ${table.name} IS NULL
				AND ${table.content} IS NULL
			) OR (
				${table.reference} = 'instruction'
				AND ${table.role} IS NOT NULL
				AND ${table.role} IN ('system', 'user', 'assistant')
				AND ${table.name} IS NOT NULL
				AND ${table.content} IS NOT NULL
			) OR (
				${table.reference} IN (
					'model-system-instruction',
					'human-identity',
					'human-appearance',
					'model-identity',
					'model-appearance',
					'model-scenario',
					'model-example-dialogue',
					'model-post-history-instruction'
				)
				AND ${table.role} IS NOT NULL
				AND ${table.role} IN ('system', 'user', 'assistant')
				AND ${table.name} IS NULL
				AND ${table.content} IS NULL
			) OR (
				${table.reference} IN ('lore', 'cast-appearance')
				AND ${table.role} IS NOT NULL
				AND ${table.role} IN ('system', 'user', 'assistant')
				AND ${table.name} IS NULL
				AND ${table.content} IS NULL
			) OR (
				(${table.reference} LIKE 'box:%' OR ${table.reference} = 'brief-instruction')
				AND ${table.role} IS NOT NULL
				AND ${table.role} IN ('system', 'user', 'assistant')
				AND ${table.name} IS NULL
				AND ${table.content} IS NOT NULL
			)`,
		),
	],
);

// @approved
//  Shared authored lore is independent of its future attachment uses.
// JSON columns keep the authoring vocabulary extensible while the library validates every
// value before persistence; identities and ordering remain relational and stable.
export const lorebookTable = sqliteTable("lorebook", {
	id: int().primaryKey({ autoIncrement: true }),
	name: text().notNull(),
	description: text().notNull().default(""),
	revision: int().notNull().default(0),
});

export const lorebookEntryTable = sqliteTable(
	"lorebook_entry",
	{
		id: int().primaryKey({ autoIncrement: true }),
		lorebook_id: int()
			.notNull()
			.references(() => lorebookTable.id, { onDelete: "cascade" }),
		position: int().notNull(),
		title: text().notNull(),
		content: text().notNull(),
		keywords_json: text().notNull().default("[]"),
		semantic_triggers_json: text().notNull().default("[]"),
		match_operator: text().notNull().default("or"),
		always: int({ mode: "boolean" }).notNull().default(false),
		require_any_json: text().notNull().default("[]"),
		require_all_json: text().notNull().default("[]"),
		exclude_any_json: text().notNull().default("[]"),
		exclude_all_json: text().notNull().default("[]"),
		case_sensitive: int({ mode: "boolean" }).notNull().default(false),
		whole_word: int({ mode: "boolean" }).notNull().default(true),
		keyword_mode: text().notNull().default("literal"),
		regex_flags: text().notNull().default(""),
		priority: int().notNull().default(0),
		enabled: int({ mode: "boolean" }).notNull().default(true),
	},
	(table) => [uniqueIndex("lorebook_entry_position_unique").on(table.lorebook_id, table.position)],
);

// @approved
//  Lore content is shared; scope and enablement belong to each use. Character
// uses are copied into a Participant when that Participant is forked, while
// Chat uses remain independent of the Cast.
export const characterLorebookAttachmentTable = sqliteTable(
	"character_lorebook_attachment",
	{
		id: int().primaryKey({ autoIncrement: true }),
		character_id: int()
			.notNull()
			.references(() => characterTable.id, { onDelete: "cascade" }),
		lorebook_id: int()
			.notNull()
			.references(() => lorebookTable.id, { onDelete: "cascade" }),
		scope: text().$type<Exclude<LoreAttachmentScope, "chat">>().notNull().default("cast"),
		enabled: int({ mode: "boolean" }).notNull().default(true),
	},
	(table) => [
		uniqueIndex("character_lorebook_attachment_unique").on(table.character_id, table.lorebook_id, table.scope),
		check("character_lorebook_attachment_scope_check", sql`${table.scope} IN ('controlled-participant', 'cast')`),
	],
);

export const participantLorebookAttachmentTable = sqliteTable(
	"participant_lorebook_attachment",
	{
		id: int().primaryKey({ autoIncrement: true }),
		participant_id: int()
			.notNull()
			.references(() => participantTable.id, { onDelete: "cascade" }),
		lorebook_id: int()
			.notNull()
			.references(() => lorebookTable.id, { onDelete: "cascade" }),
		scope: text().$type<Exclude<LoreAttachmentScope, "chat">>().notNull().default("cast"),
		enabled: int({ mode: "boolean" }).notNull().default(true),
	},
	(table) => [
		uniqueIndex("participant_lorebook_attachment_unique").on(table.participant_id, table.lorebook_id, table.scope),
		check("participant_lorebook_attachment_scope_check", sql`${table.scope} IN ('controlled-participant', 'cast')`),
	],
);

export const conversationLorebookAttachmentTable = sqliteTable(
	"conversation_lorebook_attachment",
	{
		id: int().primaryKey({ autoIncrement: true }),
		conversation_id: int()
			.notNull()
			.references(() => conversationTable.id, { onDelete: "cascade" }),
		lorebook_id: int()
			.notNull()
			.references(() => lorebookTable.id, { onDelete: "cascade" }),
		enabled: int({ mode: "boolean" }).notNull().default(true),
	},
	(table) => [uniqueIndex("conversation_lorebook_attachment_unique").on(table.conversation_id, table.lorebook_id)],
);

export const conversationLoreSettingsTable = sqliteTable("conversation_lore_settings", {
	conversation_id: int()
		.primaryKey()
		.references(() => conversationTable.id, { onDelete: "cascade" }),
	scan_depth: int().notNull().default(4),
	allowance: int().notNull().default(2048),
});

export const semanticTriggerSettingsTable = sqliteTable("semantic_trigger_settings", {
	id: int().primaryKey(),
	revision: int().notNull().default(0),
	decision_profile_id: int(),
	decision_model: text().notNull().default(""),
	decision_state_token_limit: int().notNull().default(DEFAULT_DECISION_STATE_TOKEN_LIMIT),
	trigger_threshold: real().notNull().default(0.5),
});

// @approved
//  Library-scoped Box data, written through host commands. The revision
// guards each value under ADR-0023.
export const libraryDataTable = sqliteTable(
	"library_data",
	{
		namespace: text().notNull(),
		key: text().notNull(),
		value: text().notNull(),
		revision: int().notNull().default(0),
	},
	(table) => [primaryKey({ columns: [table.namespace, table.key] })],
);

// @approved
//  The fingerprint of the schemas each Box's stored values last fully matched.
// A Box whose loaded schemas fingerprint differently has its values checked
// again at load.
export const boxSchemaTable = sqliteTable("box_schema", {
	box_id: text().primaryKey(),
	fingerprint: text().notNull(),
});

// @approved
//  The Images a sandboxed Box uploaded through its frame, which its frames may
// display in any Chat. A grant owns nothing: the orphan sweep skips this
// table, so an upload no stored value references is swept, its grant with it.
export const boxImageGrantTable = sqliteTable(
	"box_image_grant",
	{
		box_id: text().notNull(),
		hash: text()
			.notNull()
			.references(() => imageTable.hash, { onDelete: "cascade" }),
	},
	(table) => [primaryKey({ columns: [table.box_id, table.hash] })],
);

export const conversationTable = sqliteTable(
	"conversation",
	{
		id: int().primaryKey({ autoIncrement: true }),
		name: text().notNull(),
		creation_time: text().notNull(),
		last_message_time: text().notNull(),
		revision: int().notNull().default(0),
		background_hash: text(),
		forked_from_conversation_id: int().references((): AnySQLiteColumn => conversationTable.id, { onDelete: "set null" }),
		forked_from_message_id: int().references((): AnySQLiteColumn => messageTable.id, { onDelete: "set null" }),
	},
	(table) => [
		check("conversation_fork_link_check", sql`${table.forked_from_conversation_id} IS NOT NULL OR ${table.forked_from_message_id} IS NULL`),
	],
);

// @approved
//  Each Chat holds its story and Paint selections plus its Brief Messages
// count (NULL means All) in one row, written at creation. Presets are referenced,
// never copied: saved edits reach every Chat that selected them.
export const conversationPromptPresetTable = sqliteTable(
	"conversation_prompt_preset",
	{
		conversation_id: int()
			.primaryKey()
			.references(() => conversationTable.id, { onDelete: "cascade" }),
		paint_preset_id: int()
			.notNull()
			.references(() => promptPresetTable.id),
		brief_message_count: int().default(DEFAULT_BRIEF_MESSAGE_COUNT),
		prompt_preset_id: int()
			.notNull()
			.references(() => promptPresetTable.id),
	},
	(table) => [
		check("brief_message_count_positive", sql`${table.brief_message_count} IS NULL OR ${table.brief_message_count} > 0`),
		index("conversation_paint_preset_id_index").on(table.paint_preset_id),
		index("conversation_prompt_preset_prompt_preset_id_index").on(table.prompt_preset_id),
	],
);

export const messageTable = sqliteTable(
	"messages",
	{
		id: int().primaryKey({ autoIncrement: true }),
		conversation_id: int()
			.notNull()
			.references(() => conversationTable.id, { onDelete: "cascade" }),
		position: int().notNull(),
		timestamp: text().notNull(),
		// @approved
		//  Immutable Author Stamp: the authoring Cast Participant and the name
		// captured when the Message was created. Null only for preservation
		// records whose authors are not yet resolved into Participants.
		author_participant_id: int().references(() => participantTable.id),
		author_name: text(),
		// @approved
		//  Historical Control context: the human/model pair active when native
		// generation (including initial openings) began. Set together or not
		// at all; imported history is never retrofitted with a pair.
		context_human_participant_id: int().references(() => participantTable.id),
		context_model_participant_id: int().references(() => participantTable.id),
	},
	(table) => [
		uniqueIndex("messages_conversation_position_unique").on(table.conversation_id, table.position),
		check("messages_context_pair_together", sql`(context_human_participant_id IS NULL) = (context_model_participant_id IS NULL)`),
	],
);

export const messageVariantTable = sqliteTable(
	"message_variant",
	{
		id: int().primaryKey({ autoIncrement: true }),
		message_id: int()
			.notNull()
			.references(() => messageTable.id, { onDelete: "cascade" }),
		position: int().notNull(),
		content: text().notNull(),
		timestamp: text().notNull(),
		selected: int({ mode: "boolean" }).notNull().default(false),
	},
	(table) => [
		uniqueIndex("message_variant_message_position_unique").on(table.message_id, table.position),
		uniqueIndex("message_variant_one_selected_per_message")
			.on(table.message_id)
			.where(sql`${table.selected} = 1`),
	],
);

// @approved
//  Character lifecycle base record. Definition content lives in the
// character_prompt and character_opening child tables, so a future
// tombstone can strip the Definition while retaining the referenced row.
export const characterTable = sqliteTable("character", {
	id: int().primaryKey({ autoIncrement: true }),
	name: text().notNull(),
	revision: int().notNull().default(0),
	pinned: int({ mode: "boolean" }).notNull().default(false),
	// @approved
	//  Null while the Character is active; set when reduced to a tombstone.
	deleted_at: text(),
});

// @approved
//  One active Prompt row per Character with every typed Prompt field.
// Fields are required but may be empty; text is stored exactly as authored.
export const characterPromptTable = sqliteTable(
	"character_prompt",
	{
		character_id: int()
			.primaryKey()
			.references(() => characterTable.id, { onDelete: "cascade" }),
		system_instruction: text().notNull(),
		identity: text().notNull(),
		appearance: text().notNull().default(""),
		send_appearance_images: int({ mode: "boolean" }).notNull().default(true),
		scenario: text().notNull(),
		example_dialogue: text().notNull(),
		post_history_instruction: text().notNull(),
		...portraitColumns(),
	},
	(table) => [portraitComplete("character_prompt_portrait_complete", table)],
);

// @approved
//  Ordered, exact, nonblank Opening rows. Empty lists and duplicate
// contents are allowed; the (character, position) pair is unique.
export const characterOpeningTable = sqliteTable(
	"character_opening",
	{
		id: int().primaryKey({ autoIncrement: true }),
		character_id: int()
			.notNull()
			.references(() => characterTable.id, { onDelete: "cascade" }),
		position: int().notNull(),
		content: text().notNull(),
	},
	(table) => [uniqueIndex("character_opening_character_position_unique").on(table.character_id, table.position)],
);

// @approved
//  Character-scoped Box data, written by a Box window through a host command.
//  Seeding a Participant copies every row into participant_data, so later
//  Character edits never reach existing Participants.
export const characterDataTable = sqliteTable(
	"character_data",
	{
		id: int().primaryKey({ autoIncrement: true }),
		character_id: int()
			.notNull()
			.references(() => characterTable.id, { onDelete: "cascade" }),
		namespace: text().notNull(),
		key: text().notNull(),
		value: text().notNull(),
		revision: int().notNull().default(0),
	},
	(table) => [uniqueIndex("character_data_owner_key_unique").on(table.character_id, table.namespace, table.key)],
);

// @approved
//  Conversation-local identity. Each Participant owns an independent copied
// Definition (participant_prompt and participant_opening children) and keeps
// immutable provenance pointing at the Character it forked, if any. The
// source reference is a plain structural reference without revision tracking
// or synchronization; deleting the source row is blocked while referenced.
// Removed Participants keep this base row only when a Message still refers
// to them (Author Stamp or historical Control pair): the base is reduced to
// a nonrestorable tombstone holding stable identity, final name,
// Conversation identity, and Character provenance, with the Definition
// children stripped and the row excluded from the Cast. Such tombstones are
// garbage-collected by the Conversation domain once their final retained
// reference disappears.
export const participantTable = sqliteTable(
	"participant",
	{
		id: int().primaryKey({ autoIncrement: true }),
		conversation_id: int()
			.notNull()
			.references(() => conversationTable.id, { onDelete: "cascade" }),
		// @approved
		//  The Participant's own normalized nonblank name, independent of the
		// source Character and of every other Cast member. For a tombstone
		// this is the final name captured at removal.
		name: text().notNull(),
		// @approved
		//  Explicit, stable Cast position. Contiguity is maintained by the
		// Conversation domain; uniqueness is enforced structurally on active
		// Participants. Tombstones are not in the Cast and carry no position:
		// removal writes the sentinel 0 (never used by active members, which
		// start at 1), and the partial unique index below excludes tombstoned
		// rows so the sentinel never collides.
		position: int().notNull(),
		source_character_id: int().references(() => characterTable.id),
		// @approved
		//  Null while the Participant is active in the Cast; set when reduced
		// to a tombstone that only satisfies structural Message references.
		deleted_at: text(),
	},
	(table) => [
		uniqueIndex("participant_conversation_position_unique")
			.on(table.conversation_id, table.position)
			.where(sql`${table.deleted_at} IS NULL`),
	],
);

// @approved
//  One active Prompt row per Participant with every typed Prompt field,
// stored exactly as authored. Removed with the Participant when its copy is
// deleted; never shared with the source Character.
export const participantPromptTable = sqliteTable(
	"participant_prompt",
	{
		participant_id: int()
			.primaryKey()
			.references(() => participantTable.id, { onDelete: "cascade" }),
		system_instruction: text().notNull(),
		identity: text().notNull(),
		appearance: text().notNull().default(""),
		send_appearance_images: int({ mode: "boolean" }).notNull().default(true),
		scenario: text().notNull(),
		example_dialogue: text().notNull(),
		post_history_instruction: text().notNull(),
		...portraitColumns(),
	},
	(table) => [portraitComplete("participant_prompt_portrait_complete", table)],
);

// @approved
//  Database column row representation for prompt channels shared by
// character_prompt and participant_prompt tables.
export interface PromptChannelRow {
	system_instruction: string;
	identity: string;
	appearance: string;
	scenario: string;
	example_dialogue: string;
	post_history_instruction: string;
}

// @approved
//  Ordered, exact, nonblank Opening rows owned by the Participant.
export const participantOpeningTable = sqliteTable(
	"participant_opening",
	{
		id: int().primaryKey({ autoIncrement: true }),
		participant_id: int()
			.notNull()
			.references(() => participantTable.id, { onDelete: "cascade" }),
		position: int().notNull(),
		content: text().notNull(),
	},
	(table) => [uniqueIndex("participant_opening_participant_position_unique").on(table.participant_id, table.position)],
);

// @approved
//  Participant-scoped Box data, copied from the seeding Character and written
//  by a Box window afterwards. It grows independently of the source Character.
export const participantDataTable = sqliteTable(
	"participant_data",
	{
		id: int().primaryKey({ autoIncrement: true }),
		participant_id: int()
			.notNull()
			.references(() => participantTable.id, { onDelete: "cascade" }),
		namespace: text().notNull(),
		key: text().notNull(),
		value: text().notNull(),
	},
	(table) => [uniqueIndex("participant_data_owner_key_unique").on(table.participant_id, table.namespace, table.key)],
);

// @approved
//  Control assignment: at most one human and one model seat per Conversation,
// each held by a distinct Cast Participant of the same Conversation. The
// primary key bounds each seat to one row, and the unique Participant
// reference makes the two seats structurally distinct.
export const conversationControlTable = sqliteTable(
	"conversation_control",
	{
		conversation_id: int()
			.notNull()
			.references(() => conversationTable.id, { onDelete: "cascade" }),
		seat: text().notNull(),
		participant_id: int()
			.notNull()
			.references(() => participantTable.id, { onDelete: "cascade" }),
	},
	(table) => [
		primaryKey({ columns: [table.conversation_id, table.seat] }),
		uniqueIndex("conversation_control_participant_unique").on(table.participant_id),
		check("conversation_control_seat_check", sql`${table.seat} IN ('human', 'model')`),
	],
);

export const conversationDataTable = sqliteTable(
	"conversation_data",
	{
		id: int().primaryKey({ autoIncrement: true }),
		conversation_id: int()
			.notNull()
			.references(() => conversationTable.id, { onDelete: "cascade" }),
		namespace: text().notNull(),
		key: text().notNull(),
		value: text().notNull(),
		// @approved
		//  Guards a Box's own Chat-scoped value under ADR-0023; values written
		// without a guard leave it at 0.
		revision: int().notNull().default(0),
	},
	(table) => [uniqueIndex("conversation_data_owner_key_unique").on(table.conversation_id, table.namespace, table.key)],
);

export const messageDataTable = sqliteTable(
	"messages_data",
	{
		id: int().primaryKey({ autoIncrement: true }),
		message_id: int()
			.notNull()
			.references(() => messageTable.id, { onDelete: "cascade" }),
		namespace: text().notNull(),
		key: text().notNull(),
		value: text().notNull(),
	},
	(table) => [uniqueIndex("messages_data_owner_key_unique").on(table.message_id, table.namespace, table.key)],
);

// @approved
//  Vectors the Box `embed` service cached, keyed by the embedding model's
// space and the text's hash. A cache: clearing it costs only requests.
export const embeddingCacheTable = sqliteTable(
	"embedding_cache",
	{
		space_key: text().notNull(),
		text_hash: text().notNull(),
		vector: blob({ mode: "buffer" }).notNull(),
	},
	(table) => [primaryKey({ columns: [table.space_key, table.text_hash] })],
);

export const messageVariantDataTable = sqliteTable(
	"message_variant_data",
	{
		id: int().primaryKey({ autoIncrement: true }),
		message_variant_id: int()
			.notNull()
			.references(() => messageVariantTable.id, { onDelete: "cascade" }),
		namespace: text().notNull(),
		key: text().notNull(),
		value: text().notNull(),
	},
	(table) => [uniqueIndex("message_variant_data_owner_key_unique").on(table.message_variant_id, table.namespace, table.key)],
);

// How each Generated Variant's Lore and Boxes were chosen, one row for the Lore
// Activation Record and one per Box. Only Generation details read it. It has
// its own table because traces outweigh the rest of a Variant's data many times
// over, and reading that data would otherwise pass over them. A Fork copies none.
export const generationTraceTable = sqliteTable(
	"generation_trace",
	{
		message_variant_id: int()
			.notNull()
			.references(() => messageVariantTable.id, { onDelete: "cascade" }),
		/** `lore`, or the Box's reference. */
		source: text().notNull(),
		value: text().notNull(),
	},
	(table) => [primaryKey({ columns: [table.message_variant_id, table.source] })],
);

// @approved
//  Generic Conversation artifact metadata: one row per owned filesystem
// artifact. The row commits atomically with its Conversation through the
// creation seam while the exact bytes live outside SQLite under a unique
// managed relative path; committed physical copies are never automatically
// deleted (a deleted Chat cascades only this metadata row, leaving the file
// for manual recovery).
export const artifactTable = sqliteTable(
	"artifact",
	{
		id: int().primaryKey({ autoIncrement: true }),
		conversation_id: int()
			.notNull()
			.references(() => conversationTable.id, { onDelete: "cascade" }),
		namespace: text().notNull(),
		key: text().notNull(),
		// @approved
		//  Path relative to the managed artifact directory of the owning
		// deployment, never an absolute filesystem path.
		relative_path: text().notNull(),
		// @approved
		//  The original leaf filename carried by the source, used verbatim for
		// download presentation (sanitized only in response metadata).
		original_filename: text().notNull(),
		media_type: text().notNull(),
		byte_length: int().notNull(),
		sha256: text().notNull(),
	},
	(table) => [uniqueIndex("artifact_conversation_namespace_key_unique").on(table.conversation_id, table.namespace, table.key)],
);

// @approved
//  A server-owned Tail Generation lives in this table only while its provider
// attempt is active.  Its provisional Message/Variant are ordinary
// Conversation rows, but this record keeps the captured generation input
// and target identity together so the provider can be contacted only after
// the target has committed authoritatively.  JSON columns deliberately keep
// the domain seam independent from provider-specific request types.
export const activeGenerationTable = sqliteTable("active_generation", {
	id: int().primaryKey({ autoIncrement: true }),
	conversation_id: int()
		.notNull()
		.references(() => conversationTable.id, { onDelete: "cascade" }),
	human_message_id: int().references(() => messageTable.id, { onDelete: "cascade" }),
	message_id: int()
		.notNull()
		.references(() => messageTable.id, { onDelete: "cascade" }),
	variant_id: int()
		.notNull()
		.references(() => messageVariantTable.id, { onDelete: "cascade" }),
	// @approved
	//  A sibling records the Variant that was selected before its provisional
	// target was created. Tail and Continuation rows leave this null.
	prior_variant_id: int().references(() => messageVariantTable.id, { onDelete: "set null" }),
	human_participant_id: int()
		.notNull()
		.references(() => participantTable.id),
	model_participant_id: int()
		.notNull()
		.references(() => participantTable.id),
	// @approved
	//  Names are captured with the Control pair so an inspection remains
	// stable when either Participant is renamed while the provider runs.
	captured_human_name: text().notNull().default(""),
	captured_model_name: text().notNull(),
	started_at: text().notNull(),
	// @approved
	//  Captured lore evidence is copied to durable Variant data at terminal
	// resolution; keeping it on the active row makes restart/recovery lossless.
	lore_activation_json: text().notNull().default("null"),
	// @approved
	//  Each captured Box's trace and budget evidence, keyed by `box:<id>`.
	box_traces_json: text().notNull().default("{}"),
	generation_intent_json: text().notNull().default('{"type":"tail"}'),
	provenance_namespace: text(),
	provenance_key: text(),
	provenance_value: text(),
	// @approved
	//  Pending macro writes are captured with the originating preset and
	// survive a process restart until terminal Variant persistence can attach
	// them to the target. An attempt never derives these from completion order.
	macro_preset_id: int(),
	macro_writes_json: text().notNull().default("[]"),
	box_records_json: text().notNull().default("{}"),
});

// @approved
//  The Active Generation's streamed output, one row per checkpoint holding
// only the text since the previous one, so a checkpoint costs one page no
// matter how long the reply is. Each row records where both streams end so a
// delta that does not start where the last one ended is rejected instead of
// silently corrupting the assembled text. The rows die with the Active
// Generation; terminal resolution writes the whole text once, and an Active
// Generation deleted without one (its human Message was deleted) leaves the
// assembled text in its Variant through a trigger in migration 0030. The
// migration also declares the table WITHOUT ROWID, which drizzle cannot express.
export const generationCheckpointTable = sqliteTable(
	"generation_checkpoint",
	{
		generation_id: int()
			.notNull()
			.references(() => activeGenerationTable.id, { onDelete: "cascade" }),
		event_id: int().notNull(),
		content_end: int().notNull(),
		reasoning_end: int().notNull(),
		content: text().notNull(),
		reasoning: text().notNull(),
		checkpointed_at: text().notNull(),
	},
	(table) => [primaryKey({ columns: [table.generation_id, table.event_id] })],
);

// @approved
//  The prompt a Generation was sent with (plan, budget inspection, and
// writing context), zstd-compressed JSON written once at acceptance. Only
// inspection reads it. It is keyed by the Generation id that the active row
// and then its replay copy share, so neither ever rewrites it. Triggers in
// migration 0030 delete it with the last of the two rows, whatever deleted
// them: the replay row, or an active row that ends without one.
export const generationCaptureTable = sqliteTable(
	"generation_capture",
	{
		generation_id: int().primaryKey(),
		capture: blob({ mode: "buffer" }).notNull(),
		// @approved
		//  The capture's Image References, as text: the orphan sweep finds
		// References in TEXT columns and cannot read the compressed capture.
		image_references: text().notNull(),
	},
	(table) => [index("generation_capture_image_references_index").on(table.image_references)],
);

// @approved
//  Terminal inspection copy retained only for the bounded SSE replay window.
// The durable Variant owns compact provenance; this row temporarily keeps the
// complete provider-neutral capture so a reconnecting client can inspect the
// Generation that produced the just-finished Variant.
export const generationReplayTable = sqliteTable("generation_replay", {
	id: int().primaryKey(),
	conversation_id: int()
		.notNull()
		.references(() => conversationTable.id, { onDelete: "cascade" }),
	message_id: int()
		.notNull()
		.references(() => messageTable.id, { onDelete: "cascade" }),
	variant_id: int()
		.notNull()
		.references(() => messageVariantTable.id, { onDelete: "cascade" }),
	human_participant_id: int().notNull(),
	model_participant_id: int().notNull(),
	captured_human_name: text().notNull(),
	captured_model_name: text().notNull(),
	started_at: text().notNull(),
	lore_activation_json: text().notNull().default("null"),
	box_traces_json: text().notNull().default("{}"),
	generation_intent_json: text().notNull(),
	checkpoint_content: text().notNull(),
	checkpoint_reasoning: text().notNull(),
	checkpoint_event_id: int().notNull(),
	checkpointed_at: text(),
	terminal_status: text().$type<TerminalOutcome>().notNull(),
	terminal_at: text().notNull(),
	expires_at: text().notNull(),
});

// @approved
//  Conversation-owned generation controls. A model selection is the
// Connection Profile and provider model ID together, so changing one Chat
// never redirects another Chat's later Generations.
export const conversationGenerationSettingsTable = sqliteTable("conversation_generation_settings", {
	conversation_id: int()
		.primaryKey()
		.references(() => conversationTable.id, { onDelete: "cascade" }),
	connection_profile_id: int().references(() => connectionProfileTable.id, {
		onDelete: "set null",
	}),
	settings_json: text().notNull(),
});

// @approved
//  Application-global catalog of model connections. Every saved Profile is
// available to every Chat; the Chat stores which one its model selection uses.
// What a provider's Connection Profiles share: its name, address and Connection Secret.
export const connectionProviderTable = sqliteTable(
	"connection_provider",
	{
		id: int().primaryKey({ autoIncrement: true }),
		display_name: text().notNull(),
		request_url: text().notNull(),
	},
	(table) => [uniqueIndex("connection_provider_display_name_ci").on(sql`lower(${table.display_name})`)],
);

export const connectionProfileTable = sqliteTable(
	"connection_profile",
	{
		id: int().primaryKey({ autoIncrement: true }),
		// Always set. SQLite cannot add a NOT NULL reference in place, and rebuilding this table would clear every Chat's selection.
		provider_id: int().references(() => connectionProviderTable.id, { onDelete: "cascade" }),
		api_format: text().$type<ConnectionProfileDraftPayload["apiFormat"]>().notNull(),
		models_url: text().notNull().default(""),
		model_backend: text().notNull(),
		adapter: text().notNull(),
		output_token_representation: text().notNull().default("automatic"),
		system_placement: text({ enum: ["strict", "none"] })
			.notNull()
			.default("strict"),
		timeout_ms: int().default(120000),
	},
	(table) => [
		index("connection_profile_provider_idx").on(table.provider_id),
		check("connection_profile_timeout_nonnegative", sql`${table.timeout_ms} IS NULL OR ${table.timeout_ms} >= 0`),
	],
);

export const connectionSettingsTable = sqliteTable("connection_settings", {
	id: int().primaryKey(),
	revision: int().notNull().default(0),
});

// One encrypted payload per provider. The dedicated credential and custom
// header values are never represented in any client-facing row or snapshot.
export const connectionSecretTable = sqliteTable("connection_secret", {
	provider_id: int()
		.primaryKey()
		.references(() => connectionProviderTable.id, { onDelete: "cascade" }),
	format_version: int().notNull(),
	key_id: text().notNull(),
	nonce: text().notNull(),
	ciphertext: text().notNull(),
	tag: text().notNull(),
});

export const connectionProfilePinnedModelTable = sqliteTable(
	"connection_profile_pinned_model",
	{
		profile_id: int()
			.notNull()
			.references(() => connectionProfileTable.id, { onDelete: "cascade" }),
		position: int().notNull(),
		model_id: text().notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.profile_id, table.position] }),
		uniqueIndex("connection_profile_pinned_model_id_unique").on(table.profile_id, table.model_id),
	],
);

// @approved
//  Advisory model IDs returned by the explicitly configured Models URL. The
// cache is separate from Connection Settings revision and is replaced only
// after a successful refresh. The composite key intentionally remains
// case-sensitive: provider identifiers preserve their exact spelling, while
// display sorting is performed by the Connection Settings domain.
export const connectionProfileDiscoveryModelTable = sqliteTable(
	"connection_profile_discovery_model",
	{
		profile_id: int()
			.notNull()
			.references(() => connectionProfileTable.id, { onDelete: "cascade" }),
		model_id: text().notNull(),
	},
	(table) => [primaryKey({ columns: [table.profile_id, table.model_id] })],
);

// @approved
// Model IDs the writer marked as unable to receive Images. Like the Discovery
// Catalog, the marks live outside the editable settings revision.
export const connectionProfileTextOnlyModelTable = sqliteTable(
	"connection_profile_text_only_model",
	{
		profile_id: int()
			.notNull()
			.references(() => connectionProfileTable.id, { onDelete: "cascade" }),
		model_id: text().notNull(),
	},
	(table) => [primaryKey({ columns: [table.profile_id, table.model_id] })],
);
