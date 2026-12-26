import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInitializedDatabase } from "./database/database";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createUpdateChecker } from "./updates";

let database: ReturnType<typeof openInitializedDatabase>;
beforeEach(() => {
	database = openInitializedDatabase({ path: ":memory:" });
});
afterEach(() => database.close());

const revision = "a".repeat(40);
const official = { distribution: "official", buildNumber: 9, revision } as const;
const index = (buildNumber: string, source = revision) =>
	Response.json({
		schemaVersion: 2,
		mediaType: "application/vnd.oci.image.index.v1+json",
		annotations: {
			"io.ditzytavern.distribution": "official",
			"io.ditzytavern.build-number": buildNumber,
			"org.opencontainers.image.revision": source,
		},
	});
const registry =
	(...responses: Response[]) =>
	async () =>
		responses.shift() ?? Response.json({ token: "anonymous" });

test("build 10 is available to build 9 even at the same source revision", async () => {
	const checker = createUpdateChecker(database, {
		build: official,
		registryFetch: registry(Response.json({ token: "anonymous" }), index("10")),
	});
	expect(checker.get()).toMatchObject({ automaticChecks: true, attempt: null, result: null });
	expect(await checker.check()).toMatchObject({
		result: { comparison: "update_available", buildNumber: 10, revision },
		attempt: { status: "succeeded" },
	});
});

test("anonymous registry access reads only the latest index with bounded requests", async () => {
	const requests: Array<{ url: string; init?: RequestInit }> = [];
	const responses = [Response.json({ token: "public-pull" }), index("10")];
	const checker = createUpdateChecker(database, {
		build: official,
		registryFetch: async (url, init) => {
			requests.push({ url, init });
			return responses.shift()!;
		},
	});
	await checker.check();
	expect(requests.map(({ url }) => url)).toEqual([
		"https://ghcr.io/token?service=ghcr.io&scope=repository:tanjeeschuan/ditzytavern:pull",
		"https://ghcr.io/v2/tanjeeschuan/ditzytavern/manifests/latest",
	]);
	expect(new Headers(requests[1]!.init?.headers).get("authorization")).toBe("Bearer public-pull");
	expect(requests.every(({ init }) => init?.signal instanceof AbortSignal)).toBe(true);
});

test("equal and smaller published numbers never offer an update", async () => {
	for (const [number, comparison] of [
		["9", "current"],
		["8", "ahead"],
	] as const) {
		const checker = createUpdateChecker(database, {
			build: official,
			registryFetch: registry(Response.json({ token: "anonymous" }), index(number, "b".repeat(40))),
		});
		expect(await checker.check()).toMatchObject({ result: { comparison, buildNumber: Number(number) } });
	}
});
test("an initial registry failure reports no successful comparison", async () => {
	const checker = createUpdateChecker(database, { build: official, registryFetch: registry(new Response("Denied", { status: 503 })) });
	expect(await checker.check()).toMatchObject({
		result: null,
		attempt: { status: "failed", error: "Registry authentication failed (503)." },
	});
});
test("invalid official index metadata cannot claim currency", async () => {
	for (const response of [
		index("0"),
		index("1.5"),
		index("9007199254740992"),
		index("9", "short"),
		Response.json({ annotations: {} }),
		Response.json({
			schemaVersion: 2,
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			annotations: {
				"io.ditzytavern.distribution": "official",
				"io.ditzytavern.build-number": "9",
				"org.opencontainers.image.revision": revision,
			},
		}),
	]) {
		const checker = createUpdateChecker(database, {
			build: official,
			registryFetch: registry(Response.json({ token: "anonymous" }), response),
		});
		expect(await checker.check()).toMatchObject({
			result: null,
			attempt: { status: "failed", error: "Published index has invalid official build metadata." },
		});
	}
});
test("a failed refresh retains the successful comparison and check time", async () => {
	for (const number of ["8", "9", "10"]) {
		const checker = createUpdateChecker(database, {
			build: official,
			registryFetch: registry(Response.json({ token: "anonymous" }), index(number), new Response("", { status: 503 })),
		});
		const success = await checker.check();
		expect(await checker.check()).toMatchObject({ result: success.result, attempt: { status: "failed" } });
	}
});

test("stopping a checker cancels registry work and ends state subscriptions", async () => {
	const entered = Promise.withResolvers<void>();
	const checker = createUpdateChecker(database, {
		build: official,
		registryFetch: async (_url, init) => {
			entered.resolve();
			return new Promise<Response>((_resolve, reject) =>
				init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }),
			);
		},
	});
	let updates = 0;
	let closed = false;
	checker.subscribe(
		() => updates++,
		() => {
			closed = true;
		},
	);
	const attempt = checker.check();
	await entered.promise;
	await checker.stop();
	await attempt;
	expect(closed).toBe(true);
	expect(updates).toBe(2);
	expect(await checker.check()).toMatchObject({ result: null, attempt: { status: "failed" } });
});

function clock() {
	let now = 0;
	const jobs = new Set<{ callback: () => void; interval: number; next: number }>();
	return {
		scheduleInterval: (callback: () => void, interval: number) => {
			const job = { callback, interval, next: now + interval };
			jobs.add(job);
			return () => {
				jobs.delete(job);
			};
		},
		advance: (duration: number) => {
			now += duration;
			for (const job of jobs)
				while (job.next <= now && jobs.has(job)) {
					job.next += job.interval;
					job.callback();
				}
		},
	};
}

test("an enabled official server checks at startup and every 24 hours until shutdown", async () => {
	const time = clock();
	let number = 9;
	const checker = createUpdateChecker(database, {
		build: official,
		scheduleInterval: time.scheduleInterval,
		registryFetch: async (url) => (url.includes("/token?") ? Response.json({ token: "anonymous" }) : index(String(++number))),
	});
	try {
		checker.start();
		checker.start();
		expect(checker.get().attempt?.status).toBe("checking");
		await checker.check();
		expect(checker.get().result?.buildNumber).toBe(10);
		time.advance(86_399_999);
		expect(checker.get().result?.buildNumber).toBe(10);
		time.advance(1);
		expect(checker.get().attempt?.status).toBe("checking");
		await checker.check();
		expect(checker.get().result?.buildNumber).toBe(11);
		time.advance(86_400_000);
		expect(checker.get().attempt?.status).toBe("checking");
		await checker.check();
		expect(checker.get().result?.buildNumber).toBe(12);
		await checker.stop();
		time.advance(86_400_000);
		expect(checker.get().result?.buildNumber).toBe(12);
	} finally {
		await checker.stop();
	}
});

test("custom servers make no registry requests at startup, on preference changes, or after 24 hours", async () => {
	const time = clock();
	let requests = 0;
	const checker = createUpdateChecker(database, {
		build: { distribution: "custom", buildNumber: null, revision: null },
		scheduleInterval: time.scheduleInterval,
		registryFetch: async () => {
			requests++;
			throw new Error("No custom registry access");
		},
	});
	try {
		checker.start();
		checker.setAutomaticChecks(false);
		checker.setAutomaticChecks(true);
		time.advance(172_800_000);
		await checker.check();
		expect(checker.get()).toMatchObject({ automaticChecks: true, result: null, attempt: null });
		expect(requests).toBe(0);
	} finally {
		await checker.stop();
	}
});

test("automatic-check preference survives reopening while comparison and attempt state clear", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ditzy-updates-"));
	const path = join(directory, "data.sqlite");
	let fileDatabase = openInitializedDatabase({ path });
	try {
		const checker = createUpdateChecker(fileDatabase, {
			build: official,
			registryFetch: registry(Response.json({ token: "anonymous" }), index("10", "b".repeat(40))),
		});
		expect(checker.get().automaticChecks).toBe(true);
		checker.setAutomaticChecks(false);
		await checker.check();
		expect(checker.get().result?.buildNumber).toBe(10);
		await checker.stop();
		fileDatabase.close();
		fileDatabase = openInitializedDatabase({ path });
		const reopened = createUpdateChecker(fileDatabase, { build: official });
		expect(reopened.get()).toMatchObject({ automaticChecks: false, result: null, attempt: null });
		await reopened.stop();
	} finally {
		fileDatabase.close();
		try {
			rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {}
	}
});

test("disabled servers skip startup, enabling checks immediately, and disabling retains manual checking", async () => {
	const time = clock();
	let requests = 0;
	const pending = Promise.withResolvers<Response>();
	const checker = createUpdateChecker(database, {
		build: official,
		scheduleInterval: time.scheduleInterval,
		registryFetch: async (url) => {
			requests++;
			if (requests === 1) return pending.promise;
			return url.includes("/token?") ? Response.json({ token: "anonymous" }) : index("10");
		},
	});
	try {
		checker.setAutomaticChecks(false);
		checker.start();
		time.advance(86_400_000);
		expect(checker.get()).toMatchObject({ automaticChecks: false, result: null, attempt: null });
		expect(requests).toBe(0);
		checker.setAutomaticChecks(true);
		expect(checker.get().attempt?.status).toBe("checking");
		const manual = checker.check();
		checker.setAutomaticChecks(true);
		expect(requests).toBe(1);
		checker.setAutomaticChecks(false);
		pending.resolve(Response.json({ token: "anonymous" }));
		await manual;
		expect(checker.get()).toMatchObject({ automaticChecks: false, result: { buildNumber: 10 } });
		time.advance(172_800_000);
		expect(requests).toBe(2);
		await checker.check();
		expect(requests).toBe(4);
	} finally {
		await checker.stop();
	}
});
