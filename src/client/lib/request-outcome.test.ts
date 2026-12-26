import { installFetch } from "../test-fixtures/conversation";
import { describe, expect, test } from "bun:test";
import { macroVariablesReadResponse } from "../../shared/contract/macro-variables";
import type { WirePayload } from "./wire-decode";

const { api } = await import("./eden");
const { NetworkError, SERVER_UNREACHABLE_NOTICE, SERVER_UNUSABLE_RESPONSE_NOTICE, requestData } = await import("./request-outcome");
const { requestOutcome } = await import("./request-route-outcome");

// The macro-variables read is a stand-in route: its 200 payload is an object
// schema and its modeled errors are the shared not-found/invalid envelopes.
const macroVariablesRequest = () => api.api.conversations({ id: 3 })["macro-variables"].get({ query: {} });

const json = (body: WirePayload, status: number): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const payload = {
	conversationId: 3,
	promptPresetId: 5,
	promptPresetName: "Default",
	position: 0,
	target: { type: "initial" as const },
	variables: [],
};

describe("requestOutcome", () => {
	test("a 200 payload that satisfies the contract is available with its decoded value", async () => {
		installFetch(async () => json(payload, 200));
		expect(await requestOutcome(macroVariablesRequest(), macroVariablesReadResponse)).toEqual({ outcome: "available", value: payload });
	});

	test("a modeled error body passes through verbatim", async () => {
		installFetch(async () => json({ outcome: "not-found" }, 404));
		expect(await requestOutcome(macroVariablesRequest(), macroVariablesReadResponse)).toEqual({ outcome: "not-found" });
	});

	test.each([
		["an unmodeled conflict", async () => json({ outcome: "conflict" }, 409)],
		["an invalid outcome without a reason", async () => json({ outcome: "invalid" }, 422)],
		["a validation error without an outcome", async () => json({ type: "validation", on: "body" }, 422)],
		["an unexpected 200 payload", async () => json({ unexpected: true }, 200)],
		["unparseable JSON", async () => new Response("{", { headers: { "content-type": "application/json" } })],
		["an HTTP 500 error", async () => json({ name: "Error", message: "boom" }, 500)],
	] as const)("%s yields the shared unusable response", async (_description, response) => {
		installFetch(response);
		expect(await requestOutcome(macroVariablesRequest(), macroVariablesReadResponse)).toEqual({
			outcome: "unusable",
			reason: SERVER_UNUSABLE_RESPONSE_NOTICE,
		});
	});

	test("a rejected request is network", async () => {
		installFetch(async () => {
			throw new TypeError("fetch failed");
		});
		expect(await requestOutcome(macroVariablesRequest(), macroVariablesReadResponse)).toEqual({ outcome: "network" });
	});

	test("a modeled invalid envelope passes through with its reason", async () => {
		installFetch(async () => json({ outcome: "invalid", reason: "Nope" }, 422));
		expect(await requestOutcome(macroVariablesRequest(), macroVariablesReadResponse)).toEqual({
			outcome: "invalid",
			reason: "Nope",
		});
	});
});

describe("requestData", () => {
	test("a 200 payload that satisfies the contract is the decoded value", async () => {
		installFetch(async () => json(payload, 200));
		expect(await requestData(macroVariablesRequest(), macroVariablesReadResponse[200])).toEqual(payload);
	});

	test("a rejected request is the retryable NetworkError with the unreachable notice", async () => {
		installFetch(async () => {
			throw new TypeError("fetch failed");
		});
		await expect(requestData(macroVariablesRequest(), macroVariablesReadResponse[200])).rejects.toThrow(SERVER_UNREACHABLE_NOTICE);
		await expect(requestData(macroVariablesRequest(), macroVariablesReadResponse[200])).rejects.toBeInstanceOf(NetworkError);
	});

	test("an error status and an unreadable body are a plain Error, never the retryable NetworkError", async () => {
		for (const response of [
			async () => json({ outcome: "not-found" }, 404),
			async () => json({ unexpected: true }, 200),
			async () => new Response("{", { headers: { "content-type": "application/json" } }),
		]) {
			installFetch(response);
			await expect(requestData(macroVariablesRequest(), macroVariablesReadResponse[200])).rejects.toThrow(SERVER_UNUSABLE_RESPONSE_NOTICE);
			await expect(requestData(macroVariablesRequest(), macroVariablesReadResponse[200])).rejects.not.toBeInstanceOf(NetworkError);
		}
	});
});
