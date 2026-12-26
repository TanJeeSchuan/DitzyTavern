import type { Database } from "bun:sqlite";
import { eq, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { semanticTriggerSettingsTable } from "../database/schema";
import { guardRevision } from "../revision";
import { InvalidSettingsError } from "../revisioned-settings";
import { validateDecisionSelection } from "../decision-model";
import type { SemanticTriggerSettingsCommand, SemanticTriggerSettingsPayload } from "../../shared/contract/semantic-trigger-settings";

export const createSemanticTriggerSettingsModule = (database: Database) => {
	const db = drizzle(database);
	const singleton = eq(semanticTriggerSettingsTable.id, 1);
	// @approved
	//  The singleton row is seeded by migration, so a read never writes; a
	// missing row is a corrupt database.
	const get = (): SemanticTriggerSettingsPayload => {
		const value = db.select().from(semanticTriggerSettingsTable).where(singleton).get();
		if (value === undefined) throw new Error(`The ${getTableName(semanticTriggerSettingsTable)} row is missing.`);
		return {
			revision: value.revision,
			decisionProfileId: value.decision_profile_id,
			decisionModel: value.decision_model,
			decisionStateTokenLimit: value.decision_state_token_limit,
			triggerThreshold: value.trigger_threshold,
		};
	};
	return {
		get,
		apply: (command: SemanticTriggerSettingsCommand) => {
			validateDecisionSelection(database, command);
			if (!(command.triggerThreshold >= 0 && command.triggerThreshold <= 1))
				throw new InvalidSettingsError("The trigger threshold must be between 0 and 1.");
			return database
				.transaction(() => {
					const current = get();
					guardRevision("settings", command.expectedRevision, current, () => current);
					db.update(semanticTriggerSettingsTable)
						.set({
							revision: current.revision + 1,
							decision_profile_id: command.decisionProfileId,
							decision_model: command.decisionModel.trim(),
							decision_state_token_limit: command.decisionStateTokenLimit,
							trigger_threshold: command.triggerThreshold,
						})
						.where(singleton)
						.run();
					return get();
				})
				.immediate();
		},
	};
};
