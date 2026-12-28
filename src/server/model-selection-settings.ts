import { abilityFacts, type Ability } from "../shared/api-formats";
import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { modelSelection, type ModelSelectionCommand, type ModelSelection } from "../shared/contract/model-selection";
import { putNamespacedLibraryValue, readNamespacedLibraryValue } from "./box/stored-value";
import { profileProvides } from "./connection-settings/persistence";
import { InvalidSettingsError } from "./revisioned-settings";
import { guardRevision } from "./revision";

export const createModelSelectionSettings = ({
	namespace,
	key,
	ability,
	label,
}: {
	namespace: string;
	key: string;
	ability: Ability;
	label: string;
}) => {
	const unselected: ModelSelection = { profileId: null, model: "" };
	const read = (database: Database) => readNamespacedLibraryValue(drizzle(database), namespace, key, modelSelection, unselected);
	const apply = (database: Database, { expectedRevision, profileId, model }: ModelSelectionCommand) =>
		database
			.transaction(() => {
				if (profileId !== null && !profileProvides(drizzle(database), profileId, ability))
					throw new InvalidSettingsError(`Choose ${abilityFacts(ability).connection} for the ${label}.`);
				if (profileId !== null && !model.trim()) throw new InvalidSettingsError(`Choose a ${label}.`);
				putNamespacedLibraryValue(
					drizzle(database),
					namespace,
					{ key, value: JSON.stringify({ profileId, model: profileId === null ? "" : model.trim() }) },
					(current) => guardRevision("settings", expectedRevision, current, () => read(database)),
				);
				return read(database);
			})
			.immediate();
	return { read, apply };
};
