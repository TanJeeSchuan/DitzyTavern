import { eq } from "drizzle-orm";
import { conversationTable } from "../../database/schema";
import { imageExists, InvalidImageError } from "../../image";
import type { ConversationDatabase } from "../internal";

export function setBackground(db: ConversationDatabase, input: { conversationId: number; hash: string | null }) {
	if (input.hash !== null && !imageExists(db, input.hash)) throw new InvalidImageError("The background image is missing.");
	db.update(conversationTable).set({ background_hash: input.hash }).where(eq(conversationTable.id, input.conversationId)).run();
}
