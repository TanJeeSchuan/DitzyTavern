import { onTestFinished } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { authoringStart, type AuthoringSteps } from "../../shared/contract/authoring";
import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { initializeConnectionSecretKey } from "../connection-secrets";
import { createConnectionSettingsModule } from "../connection-settings";
import { openInitializedDatabase } from "../database/database";
import { createAuthoring } from "../authoring";
import { authoringTools } from "../authoring/tools";
import { createCandidate } from "../authoring/candidate";

export const scratch = () => {
	mkdirSync(".scratch", { recursive: true });
	const root = mkdtempSync(resolve(".scratch", "authoring-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	return root;
};

type Tools = ReturnType<typeof authoringTools>;
export const call = (tools: Tools, name: string, input: Parameters<Tools[number]["execute"]>[0], signal = new AbortController().signal) => {
	const tool = tools.find((entry) => entry.name === name);
	if (tool === undefined) throw new Error(`There is no ${name} tool.`);
	return tool.execute(input, { executionId: "call", signal });
};

export const testCandidate = async ({
	shared,
	onScenario = () => {},
}: { shared?: { plugins: string; id: string } | undefined; onScenario?: Parameters<typeof authoringTools>[2]["onScenario"] } = {}) => {
	const candidate = await createCandidate(scratch(), shared && { session: crypto.randomUUID(), id: shared.id });
	const plugins = shared?.plugins ?? scratch();
	const tools = authoringTools(candidate, plugins, { spend: async () => {}, onScenario });
	const write = async (files: { descriptor: object; logic: string; ui?: string }) => {
		await call(tools, "write_descriptor", { content: JSON.stringify(files.descriptor) });
		await call(tools, "write_logic", { content: files.logic });
		if (files.ui !== undefined) await call(tools, "write_ui", { content: files.ui });
	};
	return { candidate, plugins, tools, write };
};

export type Body = Readonly<Record<string, string | number | null>>;
export const authoringServer = (fetch: (request: Request) => Promise<Response>) => {
	const model = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
	initializeConnectionSecretKey({ environment: { CONNECTION_SECRET_KEY: Buffer.alloc(32, 7).toString("base64") } });
	const database = openInitializedDatabase({ path: ":memory:" });
	const root = scratch();
	const folders = { root: join(root, "authoring"), plugins: join(root, "boxes") };
	let authoring = createAuthoring(database, folders);
	const close = async () => {
		await authoring.close();
		await model.stop(true);
		database.close();
	};
	const { profiles } = createConnectionSettingsModule(database).createProfile({
		expectedRevision: 0,
		profile: {
			...blankConnectionProfileDraft,
			displayName: "Coder",
			requestUrl: `http://127.0.0.1:${model.port}/v1/`,
			pinnedModels: ["coder-1"],
		},
	});
	const profileId = profiles[0]!.id;
	const request = (method: string, path: string, body?: Body) =>
		authoring.routes.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { "content-type": "application/json" },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	const start = async (steps: AuthoringSteps = 40) => {
		const response = await request("POST", "/api/authoring/sessions", { profileId, model: "coder-1", steps });
		const answer: unknown = await response.json();
		if (!Value.Check(authoringStart, answer) || answer.outcome !== "started")
			throw new Error(`The session did not start: ${JSON.stringify(answer)}`);
		return answer.session;
	};
	return {
		close,
		root: folders.root,
		request,
		profileId,
		start,
		restart: async () => {
			await authoring.close();
			authoring = createAuthoring(database, folders);
			await authoring.sweep();
		},
	};
};
