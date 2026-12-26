export class InvalidSettingsError extends Error {
	readonly outcome = "invalid" as const;
	readonly details = { reason: this.message };

	override name = "InvalidSettingsError";
}
