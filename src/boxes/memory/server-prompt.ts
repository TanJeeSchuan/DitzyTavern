import type { AdvanceResult } from "@/box-sdk/server";
import type { MemoryActivationRecord } from "./contract";
import type { RecallActivation } from "./server-recall";
import { compareMemoryCandidates, renderMemoryClaim } from "./shared";

export const memoryItems = (trace: RecallActivation): AdvanceResult<MemoryActivationRecord> => ({
	// The block is ordered by relevance, so each claim names its Message for the writing model to tell which came later.
	items: trace.candidates
		.filter(({ admission }) => admission === "admitted")
		.sort(compareMemoryCandidates)
		.map((candidate) => ({
			text: `[Message ${candidate.sourcePosition}] ${renderMemoryClaim(candidate)}`,
			priority: candidate.relevanceScore ?? -1,
			literal: true,
		})),
	allowance: trace.allowance,
	trace: { ...trace, candidates: trace.candidates.map(({ claim: _claim, attribution: _attribution, ...candidate }) => candidate) },
});
