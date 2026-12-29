import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createConnectionSettingsModule } from "../../server/connection-settings";
import { openInitializedDatabase } from "../../server/database/database";
import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { memoryRoutes } from "./server-routes";

const request = (path: string, init?: RequestInit) =>
	new Request(`http://localhost${path}`, {
		headers: { "content-type": "application/json", ...init?.headers },
		...init,
	});
const apply = (fields: Record<string, boolean | number | string | null>) =>
	request("/settings/commands", {
		method: "POST",
		body: JSON.stringify({
			expectedRevision: 0,
			extractionProfileId: null,
			extractionModel: "",
			thinkingEffort: "low",
			contextLimit: 16384,
			outputReserve: 2048,
			safetyAllowance: 500,
			concurrency: 4,
			retainProbabilityMinimum: 0.6,
			recallRelevanceMinimum: 1.5,
			...fields,
		}),
	});

describe("Memory Settings public contract", () => {
	let database: Database;
	let app: ReturnType<typeof memoryRoutes>;
	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
		app = memoryRoutes(database);
	});
	afterEach(() => database.close());
	const connect = (displayName: string, apiFormat: "chat-completions" | "embeddings") => {
		const connections = createConnectionSettingsModule(database, { masterKey: new Uint8Array(32).fill(7) });
		return connections
			.createProfile({
				expectedRevision: connections.get().revision,
				profile: { ...blankConnectionProfileDraft, displayName, apiFormat, requestUrl: "https://example.test/v1/" },
			})
			.profiles.at(-1)!.id;
	};

	test("returns authoritative conflict state, validates limits and reports a deleted chosen Profile", async () => {
		const stale = await app.handle(apply({ expectedRevision: 8 }));
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ outcome: "conflict", actualRevision: 0, currentSettings: { revision: 0 } });
		const invalid = await app.handle(apply({ contextLimit: 0 }));
		expect(invalid.status).toBe(422);
		expect(await invalid.text()).toContain("positive whole numbers");
		for (const concurrency of [0, 33, 1.5]) expect((await app.handle(apply({ concurrency }))).status).toBe(422);
		const unfittable = await app.handle(apply({ contextLimit: 8384, outputReserve: 20480 }));
		expect(unfittable.status).toBe(422);
		expect(await unfittable.text()).toContain("smaller than the extraction context limit");

		const profile = { id: connect("Rememberer", "chat-completions") };
		const configured = await app.handle(
			apply({
				extractionProfileId: profile.id,
				extractionModel: "writer-mini",
				contextLimit: 12000,
				outputReserve: 1200,
				safetyAllowance: 100,
			}),
		);
		expect(configured.status).toBe(200);
		database.query("DELETE FROM connection_profile WHERE id = ?").run(profile.id);
		const read = await app.handle(request("/settings"));
		expect(await read.json()).toMatchObject({ extractionProfileId: profile.id });
		const missing = await app.handle(
			apply({
				expectedRevision: 1,
				extractionProfileId: profile.id,
				extractionModel: "writer-mini",
				contextLimit: 12000,
				outputReserve: 1200,
				safetyAllowance: 100,
			}),
		);
		expect(missing.status).toBe(422);
		expect(await missing.text()).toContain("no longer exists");
	});

	test("keeps extraction to chat connections", async () => {
		const chat = connect("Writer", "chat-completions");
		const embeddings = connect("Vectors", "embeddings");
		const wrongExtraction = await app.handle(apply({ extractionProfileId: embeddings, extractionModel: "text-embedding-3-small" }));
		expect(wrongExtraction.status).toBe(422);
		expect(await wrongExtraction.text()).toContain("chat connection");
		const configured = await app.handle(
			apply({
				extractionProfileId: chat,
				extractionModel: "writer-mini",
			}),
		);
		expect(configured.status).toBe(200);
	});
});
