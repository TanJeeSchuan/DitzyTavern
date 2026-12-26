import { generationGate } from "./generation-gate";
import { eq } from "drizzle-orm";
import { conversationTable } from "../database/schema";
import type { Database } from "bun:sqlite";
import { addParticipant } from "./commands/add-participant";
import { assignControl } from "./commands/assign-control";
import { createMessage } from "./commands/create-message";
import { createVariant } from "./commands/create-variant";
import { deleteData } from "./commands/delete-data";
import { deleteMessage } from "./commands/delete-message";
import { deleteVariant } from "./commands/delete-variant";
import { editVariant } from "./commands/edit-variant";
import {
	updateParticipantDefinition,
	renameParticipant,
	replaceParticipantOpenings,
	replaceParticipantPrompt,
} from "./commands/edit-participant";
import { putData } from "./commands/put-data";
import { commitBox } from "./commands/commit-box";
import { removeParticipant } from "./commands/remove-participant";
import { resetBoxRecord, setBoxRecord } from "./commands/box-record";
import { setBoxSetup } from "./commands/set-box-setup";
import { setBoxState } from "./commands/set-box-state";
import { upgradeBox } from "./commands/upgrade-box";
import { setMessageMoves } from "./commands/set-message-moves";
import { renameConversation } from "./commands/rename-conversation";
import { setBackground } from "./commands/set-background";
import {
	attachConversationLorebook,
	attachParticipantLorebook,
	detachConversationLorebook,
	detachParticipantLorebook,
	saveConversationLoreSettings,
} from "./commands/lore-attachments";
import { selectPaintPreset, setBriefMessageCount } from "./commands/paint-preset";
import { selectPromptPreset } from "./commands/select-prompt-preset";
import { selectVariant } from "./commands/select-variant";
import { setGenerationModel } from "./commands/set-generation-model";
import { updateConversationGenerationSettings } from "./generation-settings";
import { ConversationNotPlayableError } from "./errors";
import { isPlayable, readControlAssignment, requireConversationRevision, type ConversationDatabase } from "./internal";
import { advanceConversationRevision, runConversationTransaction } from "./commands/transaction";
import type { ConversationAction, ConversationCommand, ConversationSummary } from "./types";
import type { ConversationWriteChange } from "../../shared/contract/conversation-write-change";

type ConversationCommandInput<K extends ConversationAction["type"]> = {
	conversationId: number;
} & Extract<ConversationAction, { type: K }>;

type CommandHandler<K extends ConversationAction["type"]> = (
	db: ConversationDatabase,
	input: ConversationCommandInput<K>,
) => ConversationWriteChange | void;

const handlers = {
	"create-message": createMessage,
	"create-variant": createVariant,
	"select-variant": selectVariant,
	"edit-variant": editVariant,
	"set-message-moves": setMessageMoves,
	"delete-variant": deleteVariant,
	"delete-message": deleteMessage,
	"add-participant": addParticipant,
	"rename-participant": renameParticipant,
	"update-participant-definition": updateParticipantDefinition,
	"replace-participant-prompt": replaceParticipantPrompt,
	"replace-participant-openings": replaceParticipantOpenings,
	"assign-control": assignControl,
	"remove-participant": removeParticipant,
	"put-data": putData,
	"commit-box": commitBox,
	"delete-data": deleteData,
	"update-generation-settings": (db, input) => {
		updateConversationGenerationSettings(db, input.conversationId, input.settings);
	},
	"set-generation-model": setGenerationModel,
	"select-prompt-preset": selectPromptPreset,
	"select-paint-preset": selectPaintPreset,
	"set-brief-message-count": setBriefMessageCount,
	"set-box-setup": setBoxSetup,
	"set-box-state": setBoxState,
	"upgrade-box": upgradeBox,
	"set-box-record": setBoxRecord,
	"reset-box-record": resetBoxRecord,
	"rename-conversation": renameConversation,
	"unlink-fork": (db, input) => {
		db.update(conversationTable)
			.set({ forked_from_conversation_id: null, forked_from_message_id: null })
			.where(eq(conversationTable.id, input.conversationId))
			.run();
	},
	"set-background": setBackground,
	"attach-chat": attachConversationLorebook,
	"detach-chat": detachConversationLorebook,
	"attach-participant": attachParticipantLorebook,
	"detach-participant": detachParticipantLorebook,
	"save-lore-settings": saveConversationLoreSettings,
} satisfies { [K in ConversationAction["type"]]: CommandHandler<K> };

export function executeConversationCommand(database: Database, command: ConversationCommand): ConversationSummary {
	return runConversationTransaction(database, (db, reportChange) => {
		const conversation = requireConversationRevision(db, command.conversationId, command.expectedRevision, "conversation");
		generationGate(db, command.conversationId, command.action);
		if (command.action.type === "create-message" && !isPlayable(readControlAssignment(db, command.conversationId))) {
			throw new ConversationNotPlayableError(command.conversationId);
		}

		const input = { ...command.action, conversationId: command.conversationId };
		// @approved
		// SAFETY: satisfies checks each handler against its action; indexing loses that correlation.
		const reportedChange = (handlers[input.type] as CommandHandler<typeof input.type>)(db, input);

		if (reportedChange !== undefined) reportChange(reportedChange);
		const messageTime = input.type === "create-message" ? new Date(input.timestamp) : undefined;
		const latest = messageTime && messageTime.getTime() > Date.parse(conversation.lastMessageTime) ? messageTime.toISOString() : undefined;
		return advanceConversationRevision(db, command.conversationId, latest);
	});
}
