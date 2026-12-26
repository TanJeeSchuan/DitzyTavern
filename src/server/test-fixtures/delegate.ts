import type { Database } from "bun:sqlite";
import { createConnectionSettingsModule } from "../connection-settings";
import { key, profile } from "../contract/prompt-preset-test-fixtures";
import { applyBoxDelegateSettings, readBoxDelegateSettings } from "../box/delegate-settings";
import { DEFAULT_BOX_DELEGATE } from "../../shared/contract/box";

export const chooseModel = (database: Database, requestUrl: string, box: string = DEFAULT_BOX_DELEGATE, displayName = "Stage") => {
	const connections = createConnectionSettingsModule(database, { masterKey: key });
	const profileId = connections
		.createProfile({
			expectedRevision: connections.get().revision,
			profile: { ...profile, displayName, requestUrl },
			credential: "stage-secret",
		})
		.profiles.find((created) => created.displayName === displayName)!.id; // @approved The profile was just created.
	applyBoxDelegateSettings(database, box, {
		type: "apply",
		expectedRevision: readBoxDelegateSettings(database, box).revision,
		profileId,
		model: "stage-1",
	});
};
