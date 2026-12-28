import { expect, test } from "bun:test";
import type { ModelFetch } from "../model-client/types";
import { DecisionModelError, requestDecisions } from ".";

const failure = (fetch: ModelFetch, signal?: AbortSignal) =>
	requestDecisions({
		request: "{}",
		questions: {},
		selection: {
			profileName: "Decisions",
			format: "system-one",
			model: "jev",
			stateTokenLimit: 1000,
			endpoint: "http://127.0.0.1:1/systemone",
			credential: null,
			headers: {},
			timeoutMs: 5,
		},
		fetch,
		signal,
	}).then(
		() => {
			throw new Error("The request should have failed.");
		},
		(error: Error) => error,
	);
const refused =
	(code: string): ModelFetch =>
	() =>
		Promise.reject(Object.assign(new TypeError("Unable to connect."), { code }));

test("a Decision Model's rate limit, fault, timeout and lost connection are transient", async () => {
	expect(await failure(async () => new Response("", { status: 429, headers: { "retry-after": "3" } }))).toMatchObject({
		transient: { rateLimited: true, retryAfterMs: 3_000 },
	});
	expect(await failure(async () => new Response("", { status: 502 }))).toMatchObject({ transient: { rateLimited: false } });
	expect(await failure(() => new Promise(() => {}))).toMatchObject({ kind: "timeout", transient: { rateLimited: false } });
	expect(await failure(refused("ECONNRESET"))).toMatchObject({ message: "Unable to connect.", transient: { rateLimited: false } });
});

test("a Decision Model's rejection, unusable answer, refused redirect and cancelled request are not", async () => {
	for (const fetch of [async () => new Response("", { status: 401 }), async () => new Response("not JSON")]) {
		const error = await failure(fetch);
		expect(error).toBeInstanceOf(DecisionModelError);
		expect(error).toMatchObject({ transient: undefined });
	}
	expect(await failure(refused("UnexpectedRedirect"))).not.toHaveProperty("transient");
	expect(await failure(refused("ECONNRESET"), AbortSignal.abort(new Error("Cancelled.")))).toMatchObject({ message: "Cancelled." });
});
