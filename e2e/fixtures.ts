import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { watchDoherty } from "./doherty";
import { startE2eServer, type E2eServer } from "./harness";
import { withDeadline } from "../src/shared/test-fixtures/deadline";
import { emptyPromptChannels } from "../src/shared/definition";
import type { ConversationAction } from "../src/shared/contract/conversation-schema";
import type { DecisionRule } from "./protocol";

export { expect };

// @approved
// `doherty` (on with DOHERTY=1) delays API calls past 400 ms and fails the test
// when a clicked control shows no response in time.
export const test = base.extend<
	{ llm: E2eServer; allowedBrowserErrors: RegExp | null; doherty: boolean; dohertyWatch: void },
	{ server: E2eServer }
>({
	allowedBrowserErrors: [null, { option: true }],
	// oxlint-disable-next-line no-empty-pattern
	server: [
		async ({}, use) => {
			const server = await startE2eServer();
			await use(server);
			await server.stop();
		},
		{ scope: "worker" },
	],
	baseURL: async ({ server }, use) => use(server.url),
	llm: [
		async ({ server, page, allowedBrowserErrors }, use, testInfo) => {
			await server.reset();
			server.takeStderr();
			const problems: string[] = [];
			page.on("pageerror", (error) => problems.push(error.message));
			page.on("console", (message) => message.type() === "error" && problems.push(`${message.text()} ${message.location().url}`));
			const serverErrors: Promise<string>[] = [];
			page.on("response", (response) => {
				if (response.status() < 500) return;
				const status = `${response.status()} ${response.url()}`;
				serverErrors.push(
					response.text().then(
						(body) => `${status}: ${body}`,
						() => status,
					),
				);
			});
			await use(server);
			if (serverErrors.length > 0)
				await testInfo.attach("server-errors.txt", { body: (await Promise.all(serverErrors)).join("\n"), contentType: "text/plain" });
			const log = await server.log();
			await testInfo.attach("model-calls.json", { body: JSON.stringify(log, null, 2), contentType: "application/json" });
			await testInfo.attach("server-stderr.txt", { body: server.takeStderr(), contentType: "text/plain" });
			expect(log.unscripted, "unscripted model calls").toEqual([]);
			expect(log.unsentPlans, "captured Prompt Plans that no provider request matches").toEqual([]);
			expect(
				problems.filter((problem) => !allowedBrowserErrors?.test(problem)),
				"browser errors",
			).toEqual([]);
		},
		{ auto: true },
	],
	doherty: [process.env.DOHERTY === "1", { option: true }],
	dohertyWatch: [
		async ({ context, doherty }, use, testInfo) => {
			if (!doherty) return use();
			const settled = await watchDoherty(context);
			await use();
			const violations = await settled();
			await testInfo.attach("doherty.json", { body: JSON.stringify(violations, null, 2), contentType: "application/json" });
			expect(violations, "actions left unanswered past the Doherty Threshold").toEqual([]);
		},
		{ auto: true },
	],
});

export const story = (page: Page) => page.getByRole("main", { name: "Active Chat" });

export const holdRoute = async (page: Page, pattern: Parameters<Page["route"]>[0], options?: { times: number }) => {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await page.route(
		pattern,
		async (route) => {
			reached.resolve();
			await withDeadline(release.promise, `release of ${pattern}`);
			await route.continue();
		},
		options,
	);
	return { reached: () => withDeadline(reached.promise, `request to ${pattern}`), release: release.resolve };
};

export const activeChatUrl = async (request: APIRequestContext) => {
	const { activeChatId } = await (await request.get("/api/workspace")).json();
	return `/api/conversations/${activeChatId}`;
};

export const command = async (request: APIRequestContext, url: string, action: ConversationAction, expectedRevision?: number) => {
	expectedRevision ??= (await (await request.get(url)).json()).revision;
	const response = await request.post(`${url}/commands`, { data: { expectedRevision, action } });
	await expect(response).toBeOK();
	return (await response.json()).conversation;
};

export const createChat = async (request: APIRequestContext, name: string) => {
	const emptyPrompt = emptyPromptChannels();
	const created = await (
		await request.post("/api/conversations/native", {
			data: {
				name,
				humanSeat: { type: "adhoc", definition: { name: "Writer", prompt: emptyPrompt, sendAppearanceImages: true, openings: [] } },
				modelSeat: { type: "adhoc", definition: { name: "Maren", prompt: emptyPrompt, sendAppearanceImages: true, openings: [] } },
			},
		})
	).json();
	expect(created.outcome).toBe("created");
};

export const fillHistory = async (request: APIRequestContext, url: string, through: number) => {
	let conversation = await (await request.get(url)).json();
	const initial = await (await request.get(`${url}/history`)).json();
	for (let position = initial.page.totalMessages + 1; position <= through; position++) {
		conversation = await command(
			request,
			url,
			{
				type: "create-message",
				timestamp: new Date(Date.UTC(2026, 0, 1, 0, position)).toISOString(),
				authorParticipantId: conversation.control.humanParticipantId,
				variantContents: [`Passage ${position}.`],
			},
			conversation.revision,
		);
	}
	return conversation;
};

export const openMemoryCoverageAtStart = async (page: Page) => {
	await page.getByRole("button", { name: "Memories", exact: true }).click();
	const coverage = page.getByRole("slider", { name: "Messages by Memory state" });
	await coverage.press("Home");
	await expect(coverage).toHaveAttribute("aria-valuenow", "1");
	return coverage;
};

export const openBoxes = async (page: Page) => {
	await expect(story(page)).toBeVisible({ timeout: 15_000 });
	const boxes = page.getByRole("group", { name: "Boxes", exact: true });
	if (await page.locator(".box-manager").isVisible()) {
		// Waiting for a row also waits out a dialog that closed a moment ago, which can leave the panel hidden.
		await expect(boxes.getByRole("listitem").first()).toBeVisible();
		return boxes;
	}
	const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
	if (await navigation.isVisible()) await navigation.click();
	await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Boxes", exact: true }).click();
	return boxes;
};

export const closeBoxes = async (page: Page) => {
	await page
		.locator(".primary-panel")
		.getByRole("button", { name: /^(Close Boxes|Back to Chat)$/ })
		.filter({ visible: true })
		.click();
};

/** A new Chat holds only the Author Note and Memory; a spec inserts any other Box through the Box manager, which adds an absent Box and turns a disabled one back on. */
export const insertBox = async (page: Page, title: string) => {
	const boxes = await openBoxes(page);
	const add = boxes.getByRole("button", { name: `Add ${title}`, exact: true });
	await add.or(boxes.getByRole("switch", { name: `${title} in this Chat`, checked: false })).click();
	await expect(boxes.getByRole("switch", { name: `${title} in this Chat` })).toBeChecked();
	await closeBoxes(page);
};

export const generate = async (page: Page, text: string) => {
	const composer = page.getByRole("textbox", { name: "Message draft" });
	await expect(composer).toHaveAttribute("contenteditable", "true");
	await expect(async () => {
		await composer.fill(text);
		await expect(composer).toHaveText(text, { timeout: 1_000 });
	}).toPass({ timeout: 10_000 });
	await page.getByRole("button", { name: "Generate Variant" }).click();
	return page.getByRole("complementary", { name: "Prompt Plan preview" });
};

export const sendPlan = async (page: Page, reply: string) => {
	await page.getByRole("button", { name: "Send exact plan" }).click();
	await expect(story(page).getByText(reply, { exact: true })).toBeVisible();
};

export const send = async (page: Page, text: string) => {
	await generate(page, text);
	await page.getByRole("button", { name: "Send exact plan" }).click();
};

export const raceItem = async (page: Page) => {
	const preview = page.getByRole("complementary", { name: "Prompt Plan preview" });
	await preview.getByText(/^Race ·/).click();
	return preview.getByRole("textbox", { name: /^box:race block/ }).innerText();
};

/** @approved A Chat Completions profile whose requests reach the scripted coding agent. */
export const createAuthoringProfile = async (
	request: APIRequestContext,
	url: string,
	displayName: string,
	model: string,
): Promise<number> => {
	const { revision } = await (await request.get("/api/connection-settings")).json();
	const created = await (
		await request.post("/api/connection-settings/commands", {
			data: {
				type: "create-profile",
				expectedRevision: revision,
				profile: {
					displayName,
					apiFormat: "chat-completions",
					requestUrl: `${url}/__e2e/authoring/`,
					modelsUrl: `${url}/__e2e/authoring/models`,
					modelBackend: "automatic",
					adapter: "openai-compatible",
					outputTokenRepresentation: "automatic",
					systemPlacement: "strict",
					timeoutMs: 60_000,
					pinnedModels: [model],
				},
			},
		})
	).json();
	return created.settings.profiles.find((profile: { displayName: string }) => profile.displayName === displayName).id;
};

/** @approved Opens Creator Mode on the scripted coding agent and sends its first message. */
export const startCreating = async (page: Page, text: string) => {
	const boxes = await openBoxes(page);
	await boxes.getByRole("button", { name: "Create a Box" }).click();
	const panel = page.getByRole("dialog", { name: "Create a Box" });
	await panel.getByRole("button", { name: "Coding model: Choose a model" }).click();
	await page.getByRole("option", { name: "e2e-coder", exact: true }).click();
	await panel.getByRole("button", { name: "Start" }).click();
	const message = panel.getByRole("textbox", { name: "Message to the coding agent" });
	await message.fill(text);
	await message.press("Enter");
	return { boxes, panel, message, log: panel.getByRole("list", { name: "Authoring conversation" }) };
};

export const choice = (selected: string, labels: string[]) => ({
	type: "choice" as const,
	choice: selected,
	confidence: 0.9,
	probabilities: Object.fromEntries(labels.map((label) => [label, label === selected ? 0.9 : 0.1 / (labels.length - 1)])),
});

export const judge = (claim: string, verdict: { support: string; attribution: string; usefulness: string }): DecisionRule[] => [
	{
		match: [claim, "How does `source` relate to `memory.claim`?"],
		answer: choice(verdict.support, ["supported", "contradicted", "not_established"]),
	},
	{ match: [claim, "is `memory.attribution` the one who"], answer: choice(verdict.attribution, ["correct", "misattributed", "unclear"]) },
	{ match: [claim, "still matter to the story"], answer: choice(verdict.usefulness, ["retain", "omit"]) },
];

const createDecisionProfile = async (request: APIRequestContext) => {
	const { revision: connectionRevision } = await (await request.get("/api/connection-settings")).json();
	const { presets } = await (await request.get("/api/connection-settings/presets")).json();
	const profile = presets.find((preset: { id: string }) => preset.id === "openrouter-decisions").profile;
	const created = await (
		await request.post("/api/connection-settings/commands", {
			data: { type: "create-profile", expectedRevision: connectionRevision, profile, credential: "e2e-decision-key" },
		})
	).json();
	const decisionProfileId = created.settings.profiles.find(
		(entry: { displayName: string }) => entry.displayName === profile.displayName,
	).id;
	return { decisionProfileId, decisionModel: "typesafe/jev-1.13", decisionStateTokenLimit: 16000 };
};

const applyBoxDecision = async (request: APIRequestContext, box: string, selection: Awaited<ReturnType<typeof createDecisionProfile>>) => {
	const { revision } = await (await request.get(`/api/boxes/${box}/decision-settings`)).json();
	await request.post(`/api/boxes/${box}/decision-settings/commands`, { data: { type: "apply", expectedRevision: revision, ...selection } });
};

/** @approved Gives a digesting Box a Decision Model selection, so its digests run against the scripted `/systemone`. */
export const selectBoxDecisionModel = async (request: APIRequestContext, box: string) =>
	applyBoxDecision(request, box, await createDecisionProfile(request));

/** @approved Gives Semantic Triggers and Memory one Decision Model selection. */
export const enableDecisionModels = async (request: APIRequestContext) => {
	const selection = await createDecisionProfile(request);
	const { revision } = await (await request.get("/api/semantic-trigger-settings")).json();
	await request.post("/api/semantic-trigger-settings/commands", {
		data: { type: "apply", expectedRevision: revision, ...selection, triggerThreshold: 0.5 },
	});
	await applyBoxDecision(request, "memory", selection);
};
