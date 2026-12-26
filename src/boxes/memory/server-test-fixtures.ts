import type { Database } from "bun:sqlite";
import type {
	ConversationMemoryAllowanceCommand,
	MemoryCandidateJudgment,
	MemoryIdentityCommand,
	MemoryLabelMergeCommand,
} from "./contract";
import { memoryRoutes } from "./server-routes";

export const memoryClaim = (
	messageId: number,
	people: string[],
	options: {
		claim?: string;
		attribution?: string;
		excerpt?: string;
		confidence?: MemoryCandidateJudgment["judgment"]["confidence"];
		probabilities?: Record<string, number>;
	} = {},
): MemoryCandidateJudgment => ({
	claim: options.claim ?? "Alice promised Bob a key.",
	attribution: options.attribution ?? "Alice said it.",
	people,
	evidence: [{ messageId, excerpt: options.excerpt ?? "I promised Bob a key." }],
	judgment: {
		support: "supported",
		attribution: "correct",
		usefulness: "retain",
		probabilities: options.probabilities ?? {},
		confidence: options.confidence ?? { support: 1, attribution: 1, usefulness: 1 },
	},
});

export const postMemory = (
	database: Database,
	conversationId: number,
	...[path, body]:
		| ["memories/identity", MemoryIdentityCommand]
		| ["memories/merge-labels", MemoryLabelMergeCommand]
		| ["note", { expectedRevision: string; note: string }]
		| ["allowance", ConversationMemoryAllowanceCommand]
) =>
	memoryRoutes(database).handle(
		new Request(`http://localhost/conversations/${conversationId}/${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
