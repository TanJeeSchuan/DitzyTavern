import { generationGate } from "./generation-gate";
import { MACRO_DATA_NAMESPACE, variantDataCodecs } from "../../shared/variant-data-codecs";
import type { Database } from "bun:sqlite";
import { and, eq, like, max } from "drizzle-orm";
import {
	conversationDataTable,
	conversationPromptPresetTable,
	messageVariantDataTable,
	messageVariantTable,
	messageTable,
	promptPresetTable,
} from "../database/schema";
import { deriveMacroState, macroInitialValuePrefix, macroInitialValueKey, macroWritesToData } from "../prompt-macros";
import { isMacroValue, isMacroVariableName, type MacroValue, type MacroVariableWrite } from "../../shared/contract/macro-variable-write";
import type { MacroVariable, MacroVariables, MacroVariableSource } from "../../shared/contract/macro-variables";
import type { ConversationSummary } from "./types";
import { requireConversationRevision, type ConversationDatabase } from "./internal";
import { readSelectedHistoryFromConnection } from "./selected-history";
import { loadVariantDataRows } from "./message-rows";
import { advanceConversationRevision, runConversationReadTransaction, runConversationTransaction } from "./commands/transaction";
import { InvalidConversationCommandError } from "./errors";

export interface ReadMacroVariablesInput {
	promptPresetId?: number | undefined;
	position?: number | undefined;
}

export interface EditMacroVariablesInput {
	conversationId: number;
	expectedRevision: number;
	promptPresetId: number;
	position: number;
	operation: "set" | "delete";
	name: string;
	value?: MacroValue;
}

export interface EditedMacroVariables {
	conversation: ConversationSummary;
	variables: MacroVariables;
}

const readConversationPreset = (db: ConversationDatabase, conversationId: number) => {
	const selected = db
		.select({ id: conversationPromptPresetTable.prompt_preset_id })
		.from(conversationPromptPresetTable)
		.where(eq(conversationPromptPresetTable.conversation_id, conversationId))
		.get();
	if (selected === undefined) return undefined;
	return db
		.select({ id: promptPresetTable.id, name: promptPresetTable.name })
		.from(promptPresetTable)
		.where(eq(promptPresetTable.id, selected.id))
		.get();
};

const requireNumber = (value: number, label: string): number => {
	if (!Number.isInteger(value) || value < 0) {
		throw new InvalidConversationCommandError(`${label} must be a non-negative integer.`);
	}
	return value;
};

const requireMacroValue = (value: MacroValue | undefined): MacroValue => {
	if (value === undefined || !isMacroValue(value)) {
		throw new InvalidConversationCommandError("Macro Variable values must be JSON values.");
	}
	return value;
};

const readMacroWrites = (db: ConversationDatabase, presetId: number, variantIds: readonly number[]) => {
	const codec = variantDataCodecs.macroWrites;
	const filter = and(eq(messageVariantDataTable.namespace, codec.namespace), eq(messageVariantDataTable.key, codec.key(presetId)));
	const writes = new Map<number, MacroVariableWrite[]>();
	for (const [id, entries] of loadVariantDataRows(db, variantIds, filter)) {
		const decoded = codec.decodeOptional(entries[0]!.value);
		if (decoded) writes.set(id, decoded);
	}
	return writes;
};

const readMacroHistory = (db: ConversationDatabase, conversationId: number, presetId: number, variantIds: readonly number[]) => {
	const initialData = db
		.select({ key: conversationDataTable.key, value: conversationDataTable.value })
		.from(conversationDataTable)
		.where(
			and(
				eq(conversationDataTable.conversation_id, conversationId),
				eq(conversationDataTable.namespace, MACRO_DATA_NAMESPACE),
				like(conversationDataTable.key, `${macroInitialValuePrefix(presetId)}%`),
			),
		)
		.all();
	return { presetId, initialData, variantIds, writes: readMacroWrites(db, presetId, variantIds) };
};

export const readMacroState = (db: ConversationDatabase, conversationId: number, presetId: number, variantIds: readonly number[]) =>
	deriveMacroState(readMacroHistory(db, conversationId, presetId, variantIds), (_, value) => value);

const readMacroVariablesFromConnection = (
	db: ConversationDatabase,
	conversationId: number,
	input: ReadMacroVariablesInput = {},
): MacroVariables | undefined => {
	const preset = readConversationPreset(db, conversationId);
	if (preset === undefined) return undefined;
	const presetId = input.promptPresetId ?? preset.id;
	if (!Number.isInteger(presetId) || presetId <= 0) {
		throw new InvalidConversationCommandError("Prompt Preset ID must be a positive integer.");
	}
	const requestedPreset =
		presetId === preset.id
			? preset
			: db
					.select({ id: promptPresetTable.id, name: promptPresetTable.name })
					.from(promptPresetTable)
					.where(eq(promptPresetTable.id, presetId))
					.get();
	if (requestedPreset === undefined) return undefined;
	const requestedPosition = input.position;
	if (requestedPosition !== undefined) requireNumber(requestedPosition, "History position");
	const history = readSelectedHistoryFromConnection(db, conversationId, { position: requestedPosition });
	if (history === undefined) return undefined;
	const sources = new Map<number, MacroVariableSource>();
	let target: MacroVariableSource = { type: "initial" };
	for (const { id, position, variant } of history.messages) {
		if (!variant) continue;
		target = { type: "variant", messageId: id, messagePosition: position, variantId: variant.id, variantPosition: variant.position };
		sources.set(variant.id, target);
	}
	const path = readMacroHistory(db, conversationId, presetId, [...sources.keys()]);
	const variables = deriveMacroState(path, (name, value, variantId): MacroVariable => ({
		name,
		value,
		source: variantId === undefined ? { type: "initial" } : sources.get(variantId)!,
	}));
	return {
		conversationId,
		promptPresetId: presetId,
		promptPresetName: requestedPreset.name,
		position: history.position,
		target,
		variables: [...variables.values()].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
	};
};

export const readMacroVariables = (
	database: Database,
	conversationId: number,
	input: ReadMacroVariablesInput = {},
): MacroVariables | undefined =>
	runConversationReadTransaction(database, (db) => readMacroVariablesFromConnection(db, conversationId, input));

export const editMacroVariables = (database: Database, input: EditMacroVariablesInput): EditedMacroVariables =>
	runConversationTransaction(database, (db) => {
		requireConversationRevision(db, input.conversationId, input.expectedRevision, "conversation");
		generationGate(db, input.conversationId, { type: "edit-macro-variables", position: input.position });
		if (!Number.isInteger(input.promptPresetId) || input.promptPresetId <= 0) {
			throw new InvalidConversationCommandError("Prompt Preset ID must be a positive integer.");
		}
		if (!isMacroVariableName(input.name)) {
			throw new InvalidConversationCommandError(
				"Macro Variable names must start with a letter and contain only letters, numbers, underscores, or hyphens.",
			);
		}
		const preset = readConversationPreset(db, input.conversationId);
		if (preset === undefined) throw new InvalidConversationCommandError("The Conversation has no selected Prompt Preset.");
		if (preset.id !== input.promptPresetId) {
			throw new InvalidConversationCommandError("Macro Variables can only be edited for the active Prompt Preset.");
		}
		requireNumber(input.position, "History position");
		const lastPosition =
			db
				.select({ value: max(messageTable.position) })
				.from(messageTable)
				.where(eq(messageTable.conversation_id, input.conversationId))
				.get()?.value ?? 0;
		if (input.position > lastPosition) {
			throw new InvalidConversationCommandError(`History position ${input.position} is beyond the end of this Conversation.`);
		}
		const write: MacroVariableWrite =
			input.operation === "set"
				? { name: input.name, operation: "set", value: requireMacroValue(input.value) }
				: { name: input.name, operation: "delete" as const, value: undefined };
		if (input.position === 0) {
			const key = macroInitialValueKey(input.promptPresetId, input.name);
			if (write.operation === "set") {
				const value = JSON.stringify(requireMacroValue(write.value));
				db.insert(conversationDataTable)
					.values({
						conversation_id: input.conversationId,
						namespace: MACRO_DATA_NAMESPACE,
						key,
						value,
					})
					.onConflictDoUpdate({
						target: [conversationDataTable.conversation_id, conversationDataTable.namespace, conversationDataTable.key],
						set: { value },
					})
					.run();
			} else {
				db.delete(conversationDataTable)
					.where(
						and(
							eq(conversationDataTable.conversation_id, input.conversationId),
							eq(conversationDataTable.namespace, MACRO_DATA_NAMESPACE),
							eq(conversationDataTable.key, key),
						),
					)
					.run();
			}
		} else {
			const message = db
				.select({ id: messageTable.id })
				.from(messageTable)
				.where(and(eq(messageTable.conversation_id, input.conversationId), eq(messageTable.position, input.position)))
				.get();
			if (message === undefined) throw new InvalidConversationCommandError("The selected history position has no Message.");
			const variant = db
				.select({ id: messageVariantTable.id })
				.from(messageVariantTable)
				.where(and(eq(messageVariantTable.message_id, message.id), eq(messageVariantTable.selected, true)))
				.get();
			if (variant === undefined) throw new InvalidConversationCommandError("The selected history position has no selected Variant.");
			const stored = readMacroWrites(db, input.promptPresetId, [variant.id]).get(variant.id) ?? [];
			const entry = macroWritesToData(input.promptPresetId, [...stored, write]);
			if (entry === null) throw new InvalidConversationCommandError("A Macro write must become a Variant record.");
			db.insert(messageVariantDataTable)
				.values({ message_variant_id: variant.id, ...entry })
				.onConflictDoUpdate({
					target: [messageVariantDataTable.message_variant_id, messageVariantDataTable.namespace, messageVariantDataTable.key],
					set: { value: entry.value },
				})
				.run();
		}
		const variables = readMacroVariablesFromConnection(db, input.conversationId, {
			promptPresetId: input.promptPresetId,
			position: input.position,
		});
		if (variables === undefined) throw new InvalidConversationCommandError("The Macro Variables read disappeared during the edit.");
		return {
			conversation: advanceConversationRevision(db, input.conversationId),
			variables,
		};
	});
