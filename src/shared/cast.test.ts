import { describe, expect, test } from "bun:test";
import { resolveControlChange } from "./cast";

describe("resolveControlChange", () => {
	const control = (human: number | null, model: number | null) => ({
		humanParticipantId: human,
		modelParticipantId: model,
	});

	test("reports no-change when the Participant already occupies the chosen seat", () => {
		expect(resolveControlChange(control(1, 2), "human", 1)).toBe("no-change");
		expect(resolveControlChange(control(1, 2), "model", 2)).toBe("no-change");
	});

	test("reports a swap when the assigned Participant is the opposite seat's occupant", () => {
		expect(resolveControlChange(control(1, 2), "human", 2)).toBe("swap");
		expect(resolveControlChange(control(1, 2), "model", 1)).toBe("swap");
	});

	test("reports a replace when an unseated Participant takes over a seat", () => {
		expect(resolveControlChange(control(1, 2), "human", 3)).toBe("replace");
		expect(resolveControlChange(control(1, 2), "model", 3)).toBe("replace");
		expect(resolveControlChange(control(null, 2), "human", 3)).toBe("replace");
		expect(resolveControlChange(control(1, null), "model", 3)).toBe("replace");
	});
});
