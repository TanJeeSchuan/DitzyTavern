import { isBaseUrl } from "../../shared/connection-url";
import { abilityOf, provides, type Ability } from "../../shared/api-formats";
import { Value } from "@sinclair/typebox/value";
import { connectionProfile } from "../../shared/contract/connection-settings";
import type { Database } from "bun:sqlite";
import { asc, eq, getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
	connectionProfileDiscoveryModelTable,
	connectionProfilePinnedModelTable,
	connectionProfileTable,
	connectionProfileTextOnlyModelTable,
	connectionProviderTable,
	connectionSecretTable,
	connectionSettingsTable,
} from "../database/schema";
import { ConnectionSecretDecryptionError, decryptConnectionSecretSync, encryptConnectionSecretSync } from "../connection-secrets";
import type { ConnectionProfile, ConnectionProfileDraft, ConnectionProfileSecretSnapshot } from "./types";
import { ConnectionProfileNotFoundError, InvalidConnectionProfileError } from "./errors";
import { normalizeDiscoveryCatalog } from "./validation";

const SETTINGS_ROW_ID = 1;
export type ConnectionSettingsDb = ReturnType<typeof drizzle>;
type ConnectionSettingsRow = typeof connectionSettingsTable.$inferSelect;
/** A Profile with the name and address its provider gives it. */
export type ConnectionProfileRow = typeof connectionProfileTable.$inferSelect &
	Omit<typeof connectionProviderTable.$inferSelect, "id"> & { provider_id: number };

export function connect(database: Database): ConnectionSettingsDb {
	return drizzle(database);
}

/** @approved A Connection Profile's API format, or undefined once the profile is gone. */
export const readProfileApiFormat = (db: ConnectionSettingsDb, id: number): ConnectionProfileRow["api_format"] | undefined =>
	db.select({ apiFormat: connectionProfileTable.api_format }).from(connectionProfileTable).where(eq(connectionProfileTable.id, id)).get()
		?.apiFormat;

/** Whether a saved connection's models can do `ability`; a deleted one's cannot. */
export const profileProvides = (db: ConnectionSettingsDb, id: number, ability: Ability): boolean => {
	const format = readProfileApiFormat(db, id);
	return format !== undefined && provides(format, ability);
};

/** @approved The singleton row is seeded by migration, so a read never writes; a missing row is a corrupt database. */
export function readSettingsRow(db: ConnectionSettingsDb): ConnectionSettingsRow {
	const row = db.select().from(connectionSettingsTable).where(eq(connectionSettingsTable.id, SETTINGS_ROW_ID)).get();
	if (row === undefined) throw new Error("The connection_settings row is missing.");
	return row;
}

export function readProfile(db: ConnectionSettingsDb, row: ConnectionProfileRow, masterKey: Uint8Array): ConnectionProfile {
	const pins = db
		.select({ modelId: connectionProfilePinnedModelTable.model_id })
		.from(connectionProfilePinnedModelTable)
		.where(eq(connectionProfilePinnedModelTable.profile_id, row.id))
		.orderBy(asc(connectionProfilePinnedModelTable.position))
		.all()
		.map((pin) => pin.modelId);
	const discoveryCatalog = db
		.select({ modelId: connectionProfileDiscoveryModelTable.model_id })
		.from(connectionProfileDiscoveryModelTable)
		.where(eq(connectionProfileDiscoveryModelTable.profile_id, row.id))
		.all()
		.map((model) => model.modelId);
	const textOnlyModels = db
		.select({ modelId: connectionProfileTextOnlyModelTable.model_id })
		.from(connectionProfileTextOnlyModelTable)
		.where(eq(connectionProfileTextOnlyModelTable.profile_id, row.id))
		.all()
		.map((model) => model.modelId);
	const payload = readSecretState(db, row.provider_id, masterKey);
	const secret = payload === "unreadable" ? null : payload;
	const credentialState = payload === "unreadable" ? payload : secret === null || secret.credential === null ? "none" : "saved";
	const headers = Object.keys(secret?.headers ?? {})
		.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))
		.map((name) => ({ name, configured: true }));
	try {
		return Value.Decode<typeof connectionProfile>(connectionProfile, {
			id: row.id,
			providerId: row.provider_id,
			displayName: row.display_name,
			apiFormat: row.api_format,
			requestUrl: row.request_url,
			modelsUrl: row.models_url,
			modelBackend: row.model_backend,
			adapter: row.adapter,
			outputTokenRepresentation: row.output_token_representation,
			systemPlacement: row.system_placement,
			timeoutMs: row.timeout_ms,
			pinnedModels: pins,
			discoveryCatalog: normalizeDiscoveryCatalog(discoveryCatalog),
			textOnlyModels: normalizeDiscoveryCatalog(textOnlyModels),
			credentialState,
			headers,
		});
	} catch (cause) {
		throw new Error(`Connection Profile ${row.id} is corrupt.`, { cause });
	}
}

type EncryptedSecretRow = {
	format_version: number;
	key_id: string;
	nonce: string;
	ciphertext: string;
	tag: string;
};
type NullableEncryptedSecretRow = { [Column in keyof EncryptedSecretRow]: EncryptedSecretRow[Column] | null };

function readEncryptedSecret(
	row: NullableEncryptedSecretRow | undefined,
	id: number,
	masterKey: Uint8Array,
): ConnectionProfileSecretSnapshot | null {
	if (
		row === undefined ||
		row.format_version === null ||
		row.key_id === null ||
		row.nonce === null ||
		row.ciphertext === null ||
		row.tag === null
	)
		return null;
	const payload = decryptConnectionSecretSync(masterKey, id, {
		// @approved
		//  SAFETY: the encryption module accepts the versioned value and rejects any
		// unsupported value before decrypting it.
		formatVersion: row.format_version as 1,
		keyId: row.key_id,
		nonce: row.nonce,
		ciphertext: row.ciphertext,
		tag: row.tag,
	});
	return {
		credential: payload.credential,
		headers: { ...payload.headers },
	};
}

function writeEncryptedSecret(payload: ConnectionProfileSecretSnapshot, id: number, masterKey: Uint8Array): EncryptedSecretRow {
	const encrypted = encryptConnectionSecretSync(masterKey, id, {
		credential: payload.credential,
		headers: { ...payload.headers },
	});
	return {
		format_version: encrypted.formatVersion,
		key_id: encrypted.keyId,
		nonce: encrypted.nonce,
		ciphertext: encrypted.ciphertext,
		tag: encrypted.tag,
	};
}

function readSecret(db: ConnectionSettingsDb, providerId: number, masterKey: Uint8Array): ConnectionProfileSecretSnapshot | null {
	return readEncryptedSecret(
		db.select().from(connectionSecretTable).where(eq(connectionSecretTable.provider_id, providerId)).get(),
		providerId,
		masterKey,
	);
}

/** @approved Secret writers and the aggregate read survive a secret the current master key cannot open; only callers that need the plaintext throw. */
export function readSecretState(
	db: ConnectionSettingsDb,
	providerId: number,
	masterKey: Uint8Array,
): ConnectionProfileSecretSnapshot | null | "unreadable" {
	try {
		return readSecret(db, providerId, masterKey);
	} catch (error) {
		if (error instanceof ConnectionSecretDecryptionError) return "unreadable";
		throw error;
	}
}

export function toProfileRow(profile: ConnectionProfileDraft) {
	return {
		api_format: profile.apiFormat,
		models_url: profile.modelsUrl,
		model_backend: profile.modelBackend,
		adapter: profile.adapter,
		output_token_representation: profile.outputTokenRepresentation,
		system_placement: profile.systemPlacement,
		timeout_ms: profile.timeoutMs,
	};
}

export function writePinnedModels(db: ConnectionSettingsDb, profileId: number, models: readonly string[]): void {
	db.delete(connectionProfilePinnedModelTable).where(eq(connectionProfilePinnedModelTable.profile_id, profileId)).run();
	if (models.length === 0) return;
	db.insert(connectionProfilePinnedModelTable)
		.values(
			models.map((modelId, index) => ({
				profile_id: profileId,
				position: index + 1,
				model_id: modelId,
			})),
		)
		.run();
}

export function writeSecretState(
	db: ConnectionSettingsDb,
	providerId: number,
	payload: ConnectionProfileSecretSnapshot,
	masterKey: Uint8Array,
): void {
	const current = readSecretState(db, providerId, masterKey);
	const headerEntries = (headers: Record<string, string>) => JSON.stringify(Object.entries(headers).sort());
	if (
		current !== null &&
		current !== "unreadable" &&
		current.credential === payload.credential &&
		headerEntries(current.headers) === headerEntries(payload.headers)
	)
		return;
	if (payload.credential === null && Object.keys(payload.headers).length === 0) {
		db.delete(connectionSecretTable).where(eq(connectionSecretTable.provider_id, providerId)).run();
		return;
	}
	const encrypted = writeEncryptedSecret(payload, providerId, masterKey);
	db.insert(connectionSecretTable)
		.values({ provider_id: providerId, ...encrypted })
		.onConflictDoUpdate({ target: connectionSecretTable.provider_id, set: encrypted })
		.run();
}

/** Every Profile, or those of one provider, in the order they were made. */
export const profileRows = (db: ConnectionSettingsDb, providerId?: number): ConnectionProfileRow[] =>
	db
		.select({
			...getTableColumns(connectionProfileTable),
			provider_id: connectionProviderTable.id,
			display_name: connectionProviderTable.display_name,
			request_url: connectionProviderTable.request_url,
		})
		.from(connectionProfileTable)
		.innerJoin(connectionProviderTable, eq(connectionProviderTable.id, connectionProfileTable.provider_id))
		.where(providerId === undefined ? undefined : eq(connectionProfileTable.provider_id, providerId))
		.orderBy(asc(connectionProfileTable.id))
		.all();

export function ensureProviderNameAvailable(db: ConnectionSettingsDb, displayName: string, excludedProviderId?: number): void {
	const normalized = displayName.toLowerCase();
	const conflict = db
		.select()
		.from(connectionProviderTable)
		.all()
		.some((provider) => provider.id !== excludedProviderId && provider.display_name.toLowerCase() === normalized);
	if (conflict) throw new InvalidConnectionProfileError(`A connection named "${displayName}" already exists.`);
}

/** Refuses a provider two of the same Ability, or several behind one exact endpoint. */
export function requireUsableProvider(db: ConnectionSettingsDb, providerId: number): void {
	const profiles = profileRows(db, providerId);
	const abilities = profiles.map((profile) => abilityOf(profile.api_format));
	const [first] = profiles;
	if (new Set(abilities).size < abilities.length)
		throw new InvalidConnectionProfileError(`${first?.display_name} already has a connection for that.`);
	if (first !== undefined && profiles.length > 1 && !isBaseUrl(first.request_url))
		throw new InvalidConnectionProfileError("A Request URL that several kinds of model share must be a base URL ending in a slash.");
}

export function requireProfile(db: ConnectionSettingsDb, profileId: number): ConnectionProfileRow {
	const profile = profileRows(db).find(({ id }) => id === profileId);
	if (profile === undefined) throw new ConnectionProfileNotFoundError(profileId);
	return profile;
}

// @approved
//  The one revision advance: every successful revisioned write bumps the
// revision exactly once. The revisionedWrite seam is its sole caller, so "every
// write bumps exactly once" is a property of the seam, not of caller
// discipline.
export function advanceRevision(db: ConnectionSettingsDb, revision: number): void {
	db.update(connectionSettingsTable)
		.set({ revision: revision + 1 })
		.where(eq(connectionSettingsTable.id, SETTINGS_ROW_ID))
		.run();
}
