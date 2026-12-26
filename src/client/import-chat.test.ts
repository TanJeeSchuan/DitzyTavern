import { testDirectory } from "../server/test-fixtures/scratch";
import { installFetch } from "./test-fixtures/conversation";
import { emptyPromptChannels } from "../shared/definition";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { createChatImportRoutes } from "../server/contract/chat-import";
import { createCharacterLibraryModule } from "../server/character-library";
import { headerFixture as header, jsonl, rulershipFixture, writerFixture as writer } from "../server/sillytavern/fixtures";
import { openInitializedDatabase } from "../server/database/database";
import type { ChatImportCommitInput } from "./import-chat";

// Narrow client-boundary tests for the transport's own concerns only:
// uploading exactly once, decoding wire responses into typed outcomes, and
// best-effort cancellation. The wire contract (statuses, reasons, receipts)
// is pinned by shared/chat-import-routes.test.ts and the domain matrix by
// the SillyTavern module seam tests, so no ground-truth payloads are
// re-asserted here.

const { commitImport, discardStagedImport, previewImport, stageImport } = await import("./import-chat");
const { downloadExactSource } = await import("./chat-history");

describe("Chat import client boundary", () => {
	let database: Database;
	let artifactDirectory: string;
	let stageRequestCount: number;

	beforeEach(() => {
		database = openInitializedDatabase({ path: ":memory:" });
		artifactDirectory = testDirectory("client");
		const app = createChatImportRoutes(database, artifactDirectory);
		stageRequestCount = 0;
		installFetch((input, init) => {
			if (String(input).includes("/stage")) {
				stageRequestCount += 1;
			}
			return app.handle(new Request(input, init));
		});
	});
	afterEach(() => {
		database.close();
		rmSync(artifactDirectory, { recursive: true, force: true });
	});

	const file = (records: unknown[]) => new Blob([jsonl(records)]);

	test("uploads the selected file once and refreshes the preview from token and hash", async () => {
		createCharacterLibraryModule(database).execute({
			type: "create",
			definition: {
				name: "Writer",
				prompt: emptyPromptChannels(),
				sendAppearanceImages: true,
				openings: [],
			},
		});
		const stageOutcome = await stageImport(file([header, writer]), "lantern-house.jsonl");
		expect(stageOutcome.outcome).toBe("available");
		if (stageOutcome.outcome !== "available") return;
		const staged = stageOutcome.value;
		expect(stageRequestCount).toBe(1);
		expect(staged.preview.groups[0]?.suggestion?.match).toBe("exact");

		// A recoverable refresh reuses the token and hash; the file is never
		// re-uploaded.
		const refreshed = await previewImport(staged.token, staged.preview.sha256);
		expect(refreshed.outcome).toBe("available");
		if (refreshed.outcome !== "available") return;
		expect(refreshed.value.preview).toEqual(staged.preview);
		expect(stageRequestCount).toBe(1);
	});

	test("maps stage and preview rejections to typed outcomes and cancels idempotently", async () => {
		const broken = await stageImport(new Blob([`${JSON.stringify(header)}\n{"broken`]), "broken.jsonl");
		expect(broken.outcome).toBe("invalid");

		const staged = await stageImport(file([header, writer]), "a.jsonl");
		expect(staged.outcome).toBe("available");
		if (staged.outcome !== "available") return;
		expect(stageRequestCount).toBe(2);

		const wrongHash = await previewImport(staged.value.token, "0000");
		expect(wrongHash.outcome).toBe("invalid");

		const unknown = await previewImport("never-staged", staged.value.preview.sha256);
		expect(unknown.outcome).toBe("expired");

		await discardStagedImport(staged.value.token);
		await discardStagedImport(staged.value.token);

		const afterDiscard = await previewImport(staged.value.token, staged.value.preview.sha256);
		expect(afterDiscard.outcome).toBe("expired");
	});

	test("commits the resolved plan, retries a lost response, and maps commit failures to typed outcomes", async () => {
		const filename = "夜 🌙 (100% %41) + O'Brien.jsonl";
		const staged = await stageImport(file([header, writer, rulershipFixture]), filename);
		expect(staged.outcome).toBe("available");
		if (staged.outcome !== "available") return;
		expect(staged.value.preview.originalFilename).toBe(filename);

		const commitPlan = (messagePositions: number[]): ChatImportCommitInput => ({
			title: "Two",
			duplicateConfirmed: true,
			participants: [
				{
					name: "Writer",
					outcome: { type: "chat-only" },
					messagePositions,
				},
			],
		});

		// A plan skipping a Message is a recoverable invalid outcome.
		const invalidPlan = await commitImport(staged.value.token, staged.value.preview.sha256, commitPlan([1]));
		expect(invalidPlan.outcome).toBe("invalid");

		// The corrected plan commits, and a lost response retried with the
		// same token and payload returns the same committed Chat instead of
		// a second one.
		const committed = await commitImport(staged.value.token, staged.value.preview.sha256, commitPlan([1, 2]));
		expect(committed.outcome).toBe("available");
		if (committed.outcome !== "available") return;
		expect(committed.value.conversation.id).toBe(committed.value.receipt.conversationId);
		expect(committed.value.receipt.originalFilename).toBe(filename);
		expect(await downloadExactSource(committed.value.conversation.id)).toMatchObject({ outcome: "available", filename });

		const retry = await commitImport(staged.value.token, staged.value.preview.sha256, commitPlan([1, 2]));
		expect(retry.outcome).toBe("available");
		if (retry.outcome !== "available") return;
		expect(retry.value.receipt.conversationId).toBe(committed.value.receipt.conversationId);
		expect(retry.value.receipt).toEqual(committed.value.receipt);

		const unknown = await commitImport("never-staged", staged.value.preview.sha256, commitPlan([1, 2]));
		expect(unknown.outcome).toBe("expired");
	});

	test("surfaces network failures without losing the typed outcome shape", async () => {
		installFetch(async () => {
			throw new Error("connection refused");
		});
		expect((await stageImport(file([header, writer]), "x.jsonl")).outcome).toBe("network");
		expect((await previewImport("tok", "sha")).outcome).toBe("network");
		// Discard is best-effort: a lost request never rejects the caller.
		await expect(discardStagedImport("tok")).resolves.toBeUndefined();
	});
});
