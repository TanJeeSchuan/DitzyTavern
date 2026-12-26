import { defineRule } from "@oxlint/plugins";
import { lexicalTypeParameterNames } from "../../anti-slop/shared/lexical-type-parameters.ts";
import { moduleExportName } from "../imports.ts";
import { repositoryPath } from "../path.ts";

const existingRenames = new Map<string, readonly string[]>([
	// PortraitImage is the public Box SDK type name.
	["src/box-sdk/client.ts", ["Portrait as PortraitImage"]],
	// The Memory client API names its settings payload for its consumers.
	["src/boxes/memory/client-api.ts", ["MemorySettings = MemorySettingsPayload"]],
	// Memory views use the existing claim type name.
	["src/boxes/memory/client-view.ts", ["MemoryClaim = MemoryCandidateJudgment"]],
	// Connection Settings UI callers use the client transport facade.
	[
		"src/client/connection-settings.ts",
		[
			"ConnectionHeaderOperation = ConnectionHeaderOperationPayload",
			"ConnectionProfileDraft = ConnectionProfileDraftPayload",
			"ConnectionProfile = ConnectionProfilePayload",
			"ConnectionSettings = ConnectionSettingsPayload",
			"ConnectionPreset = ConnectionPresetPayload",
			"TestConnectionDraftInput = ConnectionTestDraftPayload",
			"ConnectionSettingsCommand = ConnectionSettingsCommandPayload",
		],
	],
	// Lorebook views and tests consume the client library facade.
	["src/client/lorebook-library.ts", ["LorebookValue as Lorebook", "LoreMatchTest = LoreMatchTestResponse"]],
	// Connection Settings consumers import domain names from the server facade.
	[
		"src/server/connection-settings/types.ts",
		[
			"ConnectionHeaderOperation = ConnectionHeaderOperationPayload",
			"ConnectionProfileDraft = ConnectionProfileDraftPayload",
			"ConnectionProfile = ConnectionProfilePayload",
			"ConnectionSettingsSnapshot = ConnectionSettingsPayload",
		],
	],
	// Conversation exposes its types through the existing public facade.
	[
		"src/server/conversation/types.ts",
		[
			"GenerationJsonObject as GenerationRequestOverrides",
			"CastParticipant as CastParticipantSnapshot",
			"ConversationControl as ConversationControlSnapshot",
			"ChatHistoryAuthorStamp as AuthorStampSnapshot",
		],
	],
	// Model Client consumers use these names for shared Generation events.
	[
		"src/server/model-client/types.ts",
		["ModelClientEvent = GenerationEvent", "ModelClientUsage = GenerationUsage", "ModelClientFailureKind = GenerationFailureKind"],
	],
	// Generation Settings callers name the overrides shape explicitly.
	["src/shared/contract/conversation-schema.ts", ["GenerationRequestOverrides = GenerationJsonObject"]],
]);

export const noTypeAliasRenameRule = defineRule({
	meta: {
		type: "problem",
		messages: {
			typeRename: "Use the original type name instead of a rename-only type alias.",
			exportRename: "Export this binding under its original name.",
		},
	},
	create(context) {
		const exceptions = existingRenames.get(repositoryPath(context.filename));
		return {
			TSTypeAliasDeclaration(node) {
				const target = node.typeAnnotation;
				if (target.type !== "TSTypeReference" || target.typeName.type !== "Identifier" || target.typeArguments != null) return;
				const targetName = target.typeName.name;
				if (
					lexicalTypeParameterNames(node, context.sourceCode.visitorKeys).has(targetName) ||
					exceptions?.includes(`${node.id.name} = ${targetName}`)
				)
					return;
				context.report({ node, messageId: "typeRename" });
			},
			ExportSpecifier(node) {
				const local = moduleExportName(node.local);
				const exported = moduleExportName(node.exported);
				if (local === exported || exceptions?.includes(`${local} as ${exported}`)) return;
				context.report({ node, messageId: "exportRename" });
			},
		};
	},
});
