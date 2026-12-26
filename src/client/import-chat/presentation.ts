import type { ImportGroupDraft } from "../import-chat-flow";

export const outcomeLabel = (outcome: ImportGroupDraft["outcome"]): string =>
	outcome.type === "fork" ? "Existing Character" : outcome.type === "new-character" ? "New Character" : "Chat-only";
