import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatImportResolvedParticipant } from "../../shared/contract/chat-import";
import { processStateFor } from "../application/process-state";
import { createChatImportModule, type ChatImportModule } from "../sillytavern/staged";
import { openObservedDatabase } from "./conversation";

export function openStagedImports() {
	const database = openObservedDatabase();
	const artifactDirectory = mkdtempSync(join(tmpdir(), "ditzytavern-import-"));
	return {
		database,
		artifactDirectory,
		module: createChatImportModule(database, { artifactDirectory }),
		dispose() {
			processStateFor(database).dispose();
			database.close();
			rmSync(artifactDirectory, { recursive: true, force: true });
		},
	};
}

export const chatOnly = (name: string, messagePositions: number[]): ChatImportResolvedParticipant => ({
	name,
	outcome: { type: "chat-only" },
	messagePositions,
});

export const stageImportBytes = (module: ChatImportModule, bytes: Uint8Array, originalFilename = "lantern-house.jsonl") =>
	module.stageFile({ bytes: new Blob([new Uint8Array(bytes)]).stream(), originalFilename });

export async function importChatFixture(module: ChatImportModule, source: string, filename?: string) {
	const { token, preview } = await stageImportBytes(module, Buffer.from(source, "utf8"), filename);
	return module.commit(token, {
		sha256: preview.sha256,
		title: preview.title,
		duplicateConfirmed: true,
		participants: preview.groups.map((group) => chatOnly(group.participantNameDefault, group.messagePositions)),
	});
}
