import type { AdvanceResult } from "@/box-sdk/server";
import type { MemoryActivationRecord } from "./contract";
import type { RecallActivation } from "./server-recall";
import { compareMemoryCandidates, renderRecalledClaim } from "./shared";

export const memoryItems = (trace: RecallActivation): AdvanceResult<MemoryActivationRecord> => ({
	items: trace.candidates
		.filter(({ admission }) => admission === "admitted")
		.sort(compareMemoryCandidates)
		.map((candidate) => ({
			text: renderRecalledClaim(candidate),
			priority: candidate.relevanceScore ?? -1,
			literal: true,
		})),
	allowance: trace.allowance,
	trace: { ...trace, candidates: trace.candidates.map(({ claim: _claim, attribution: _attribution, ...candidate }) => candidate) },
});
