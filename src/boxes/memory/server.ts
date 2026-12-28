import { InvalidConversationCommandError, type Box, type ExportsOf } from "@/box-sdk/server";
import { memoryActivationRecord, type MemoryActivationRecord, type MemoryRecord } from "./contract";
import descriptor from "./shared-descriptor";
import { memoryExports } from "./server-exports";
import { digestMemory } from "./server-extraction";
import { memoryItems } from "./server-prompt";
import { memoryRoutes } from "./server-routes";
import { readMemorySettings } from "./server-settings";
import { captureMemoryRecallSnapshot, evaluateMemoryRecallSnapshot, type MemoryRecallSnapshot } from "./server-recall";

// @approved
//  Recall reads each passage's record slot from what the host captured, so
//  Memory folds no state.
const memoryBox = {
	dependencies: captureMemoryRecallSnapshot,
	records: { digest: { window: 4, run: digestMemory, concurrency: (database) => readMemorySettings(database).concurrency } },
	advance: {
		trace: memoryActivationRecord,
		fingerprint: ({ dependencies }) => dependencies.freshnessFingerprint,
		run: async ({ dependencies }, ctx) => {
			try {
				return memoryItems(await evaluateMemoryRecallSnapshot(dependencies, ctx));
			} catch (error) {
				ctx.signal.throwIfAborted();
				throw new InvalidConversationCommandError(
					`Memory recall failed: ${error instanceof Error ? error.message : "Retry preparation or disable Memory."}`,
				);
			}
		},
	},
	routes: memoryRoutes,
	exports: memoryExports,
} satisfies Box<
	undefined,
	MemoryRecallSnapshot,
	MemoryActivationRecord,
	MemoryRecord,
	undefined,
	never,
	ExportsOf<typeof descriptor.exports>
>;
export default memoryBox;
