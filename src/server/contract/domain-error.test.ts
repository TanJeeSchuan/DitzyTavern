import { describe, expect, test } from "bun:test";
import { presentDomainError } from "./domain-error";
import { InvalidConversationCommandError } from "../conversation";
import { StaleRevisionError } from "../revision";
import { generationConflictResponse } from "../../shared/contract/conversation-schema";
import { invalidOutcome, notFoundOutcome, notPlayableOutcome } from "../../shared/contract/outcomes";

describe("domain error presentation", () => {
	test("keeps unexpected throws and undeclared outcomes outside the route contract", () => {
		const bug = new Error("Unexpected database failure");
		for (const cause of [bug, "provider failure", new InvalidConversationCommandError("invalid")]) {
			try {
				presentDomainError(cause, { 404: notFoundOutcome });
				throw new Error("Expected the original failure");
			} catch (error) {
				expect(error).toBe(cause);
			}
		}
	});

	test("generation starts report stale revisions as prose while undeclared envelopes rethrow", () => {
		const stale = new StaleRevisionError("generation", 2, 3);
		const result = presentDomainError(stale, { 409: generationConflictResponse });
		expect(result.code).toBe(409);
		expect(result.response).toEqual({ outcome: "conflict", reason: stale.message });
		expect(() => presentDomainError(stale, { 409: notPlayableOutcome })).toThrow(stale);
	});

	test("only declared details enter the payload", () => {
		const error = new InvalidConversationCommandError("Declared reason");
		Object.assign(error, { reason: "Incidental field", current: { id: 1 } });
		expect(presentDomainError(error, { 200: notFoundOutcome, 422: invalidOutcome })).toMatchObject({
			code: 422,
			response: { outcome: "invalid", reason: "Declared reason" },
		});
		expect(Object.keys(presentDomainError(error, { 422: invalidOutcome }).response)).toEqual(["outcome", "reason"]);
	});
});
