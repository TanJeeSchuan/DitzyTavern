import { createDescribeRoutes } from "./describe";
import { createPaintingRoutes } from "./painting";
import type { Database } from "bun:sqlite";
import type { GenerationCoordinatorOptions } from "../application/generation-coordinator";
import { Elysia } from "elysia";
import { openapi } from "@elysiajs/openapi";
import { defaultArtifactDirectory } from "../artifact";
import { buildMetadata } from "../build-metadata";
import { getWorkspace } from "../database/workspace";
import { createChatImportRoutes } from "./chat-import";
import { createCharacterLibraryRoutes } from "./character-library";
import { createConnectionSettingsRoutes } from "./connection-settings";
import { createModelSelectionRoutes } from "./model-selection";
import { createImageRoutes } from "./image";
import { createConversationRoutes } from "./conversation";
import { createNativeConversationRoutes } from "./native-conversation";
import { createPromptPresetRoutes } from "./prompt-preset-routes";
import { createLorebookRoutes } from "./lorebook-routes";
import { createSemanticTriggerSettingsRoutes } from "./semantic-trigger-settings";
import { createBoxDecisionSettingsRoutes } from "./box-decision-settings";
import { createBoxWindowRoutes } from "./box-window";
import { createBoxRoutes } from "./boxes";
import { healthResponse, workspaceResponse } from "../../shared/contract/workspace";
import { createUpdateChecker, type UpdateChecker } from "../updates";
import { createUpdateRoutes } from "./updates";
import { contentValidators } from "./content-validators";
import { createChangeRoutes } from "./changes";
import { createAuthoring } from "../authoring";
import { loadChatVersions } from "../box/registry";

const chatPath = /^\/api\/conversations\/(\d+)(?:\/|$)/;

/** @approved Elysia 1.4.32 fails to coerce Bun's non-configurable RequestParams under its system router. */
export const createContract = (
	database: Database,
	options: GenerationCoordinatorOptions = {},
	artifactDirectory = defaultArtifactDirectory(),
	updates: UpdateChecker = createUpdateChecker(database),
	authoring = createAuthoring(database),
) =>
	new Elysia({ tags: ["Workspace"], systemRouter: false })
		// @approved
		//  Every Chat route resolves the Chat's Boxes at the versions it pins, so
		// those versions load before the route runs. A version that fails to load
		// is logged, and the Chat's lookups of that Box fail where they happen.
		.onRequest(async ({ request }) => {
			const chat = chatPath.exec(new URL(request.url).pathname)?.[1];
			if (chat !== undefined)
				await loadChatVersions(database, Number(chat)).catch((error: Error) =>
					console.error(`[boxes] Chat ${chat}'s Box versions did not load:`, error),
				);
		})
		.use(
			openapi({
				provider: null,
				specPath: "/api/openapi.json",
				exclude: { paths: [/^(?!\/api\/)/] },
				documentation: {
					info: {
						title: "DitzyTavern API",
						version: String(buildMetadata.buildNumber ?? buildMetadata.distribution),
						description:
							"Settings change through `POST …/commands`: send one command, picked by its `type` (Conversation commands nest it as `action.type`), with the `expectedRevision` of the state you read. A 409 `conflict` means the state moved, so read it again and redo the edit. A 422 means the body failed validation, and its `reason` says why.",
					},
				},
			}),
		)
		.use(contentValidators)
		.get("/api/health", () => ({ ok: true }), { response: healthResponse })
		.get("/api/workspace", () => getWorkspace(database), { response: workspaceResponse })
		.use(createUpdateRoutes(updates))
		.use(createChangeRoutes(database))
		.use(createCharacterLibraryRoutes(database))
		.use(createImageRoutes(database))
		.use(createModelSelectionRoutes(database))
		.use(createDescribeRoutes(database, options))
		.use(createPaintingRoutes(database, options))
		.use(createNativeConversationRoutes(database))
		.use(createConversationRoutes(database, options))
		.use(createPromptPresetRoutes(database))
		.use(createLorebookRoutes(database, options))
		.use(createSemanticTriggerSettingsRoutes(database))
		.use(createBoxDecisionSettingsRoutes(database))
		.use(createBoxWindowRoutes(database))
		.use(createBoxRoutes(database))
		.use(authoring.routes)
		.use(createChatImportRoutes(database, artifactDirectory))
		.use(createConnectionSettingsRoutes(database, options));

export type Contract = ReturnType<typeof createContract>;
