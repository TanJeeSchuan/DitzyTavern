import type { Database } from "bun:sqlite";
import { Elysia, sse } from "elysia";
import { subscribeDatabaseChanges } from "../database/changes";
import { subscriptionEvents } from "./subscription-events";

// @approved
//  Each committed database change, announced to every open client so its live
// reads revalidate instead of polling. An event carries only the change's
// number: a reader refetches and its validator answers what did not change.
export const createChangeRoutes = (database: Database) =>
	new Elysia({ tags: ["Changes"] }).get("/api/changes", (context) =>
		subscriptionEvents(
			context,
			(emit, close) => subscribeDatabaseChanges(database, (seq) => emit(sse({ event: "change", data: { seq } })), close),
			{ latest: true },
		),
	);
