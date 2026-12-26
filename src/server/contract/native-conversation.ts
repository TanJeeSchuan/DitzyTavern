import { presentDomainError } from "./domain-error";
import type { Database } from "bun:sqlite";
import { Elysia } from "elysia";

import { createNativeConversation } from "../workflows";

import { nativeConversationBody, nativeConversationResponse } from "../../shared/contract/native-conversation";

export const createNativeConversationRoutes = (database: Database) =>
	new Elysia({ tags: ["Conversations"] }).post(
		"/api/conversations/native",
		({ body }) => {
			try {
				const conversation = createNativeConversation(database, body);
				return { outcome: "created" as const, conversation };
			} catch (error) {
				return presentDomainError(error, nativeConversationResponse);
			}
		},
		{
			body: nativeConversationBody,
			response: nativeConversationResponse,
		},
	);
