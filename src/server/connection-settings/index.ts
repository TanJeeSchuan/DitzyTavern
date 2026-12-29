import { provides } from "../../shared/api-formats";
import type { Database } from "bun:sqlite";
import { and, eq, isNull } from "drizzle-orm";
import {
	connectionProfileDiscoveryModelTable,
	connectionProfileTable,
	connectionProfileTextOnlyModelTable,
	connectionProviderTable,
	conversationGenerationSettingsTable,
} from "../database/schema";
import { getConnectionSecretKey } from "../connection-secrets";
import { guardRevision, StaleRevisionError } from "../revision";
import {
	ConnectionCredentialConfirmationError,
	ConnectionProfileNotFoundError,
	InvalidConnectionProfileError,
	UnreadableConnectionSecretError,
} from "./errors";
import type { ModelClientConnectionSnapshot } from "../model-client/types";
import {
	advanceRevision,
	connect,
	ensureProviderNameAvailable,
	profileRows,
	readSettingsRow,
	readProfile,
	readSecretState,
	requireProfile,
	requireUsableProvider,
	toProfileRow,
	writePinnedModels,
	writeSecretState,
} from "./persistence";
import type { ConnectionProfileRow, ConnectionSettingsDb } from "./persistence";
import {
	applyConnectionHeaderOperations,
	applyHeaderOperations,
	normalizeCredential,
	normalizeDiscoveryCatalog,
	normalizePinnedModels,
	validateConnectionProfileDraft,
	validateHeaderOperations,
} from "./validation";
import type {
	ApplyConnectionProfileInput,
	ConnectionHeaderOperation,
	ConnectionProfile,
	ConnectionProfileDraft,
	ConnectionProfileSecretSnapshot,
	ConnectionSettingsModule,
	ConnectionSettingsSnapshot,
	CreateConnectionProfileInput,
	DeleteConnectionProfileInput,
	DeleteConnectionProviderInput,
	SetPinnedModelsInput,
	SetTextOnlyModelInput,
	ResetConnectionCredentialInput,
	SetConnectionCredentialInput,
} from "./types";

interface RevisionedProfileWriteTx {
	readonly db: ConnectionSettingsDb;
	readonly profile: ConnectionProfileRow;
}

export interface ConnectionSettingsModuleOptions {
	readonly masterKey?: Uint8Array;
}

/** @approved
 * Creates the safe connection identity captured by runtime attempts and
 * persisted for generation inspection. Both paths use this constructor so
 * their provenance cannot disagree about the selected Profile or revision.
 */
export function connectionSnapshotOf(settings: ConnectionSettingsSnapshot, profile: ConnectionProfile): ModelClientConnectionSnapshot {
	if (!provides(profile.apiFormat, "chat"))
		throw new Error(`${profile.displayName} is not a chat connection. Choose a chat model instead.`);
	return {
		profileId: profile.id,
		settingsRevision: settings.revision,
		backend: "ai-sdk",
		adapter: profile.adapter,
		apiFormat: profile.apiFormat,
		systemPlacement: profile.systemPlacement,
		textOnlyModels: [...profile.textOnlyModels],
	};
}

export function createConnectionSettingsModule(
	database: Database,
	options: ConnectionSettingsModuleOptions = {},
): ConnectionSettingsModule {
	const masterKey = options.masterKey === undefined ? undefined : new Uint8Array(options.masterKey);

	const getKey = () => masterKey ?? getConnectionSecretKey();

	const read = (): ConnectionSettingsSnapshot => {
		const db = connect(database);
		const settings = readSettingsRow(db);
		const profiles = profileRows(db).map((profile) => readProfile(db, profile, getKey()));
		return {
			revision: settings.revision,
			profiles,
		};
	};

	const getProfileSecrets = (profileId: number): ConnectionProfileSecretSnapshot | null => {
		const db = connect(database);
		const profile = requireProfile(db, profileId);
		const secret = readSecretState(db, profile.provider_id, getKey());
		if (secret === "unreadable") throw new UnreadableConnectionSecretError(profile.display_name);
		if (secret === null) return null;
		return {
			credential: secret.credential,
			headers: { ...secret.headers },
		};
	};

	// @approved
	//  One seam owns connect, read, revision check, mutate, and the
	// revision advance, so every successful write bumps the revision exactly
	// once by construction rather than by caller discipline.
	function revisionedWrite(input: {
		readonly expectedRevision: number;
		readonly mutate: (db: ConnectionSettingsDb) => void;
	}): ConnectionSettingsSnapshot {
		const write = database.transaction(() => {
			const db = connect(database);
			const settings = readSettingsRow(db);
			guardRevision("settings", input.expectedRevision, settings, read);
			input.mutate(db);
			advanceRevision(db, settings.revision);
			return read();
		});
		return write.immediate();
	}

	function revisionedProfileWrite(input: {
		readonly expectedRevision: number;
		readonly profileId: number;
		readonly mutate: (tx: RevisionedProfileWriteTx) => void;
	}): ConnectionSettingsSnapshot {
		return revisionedWrite({
			expectedRevision: input.expectedRevision,
			mutate: (db) => input.mutate({ db, profile: requireProfile(db, input.profileId) }),
		});
	}

	const writeCredentialKeepingHeaders = (tx: RevisionedProfileWriteTx, credential: string | null): void => {
		const currentSecret = readSecretState(tx.db, tx.profile.provider_id, getKey());
		writeSecretState(
			tx.db,
			tx.profile.provider_id,
			{
				credential,
				headers: currentSecret === "unreadable" ? {} : (currentSecret?.headers ?? {}),
			},
			getKey(),
		);
	};

	// What a save changes on the provider, for every Profile it has.
	const writeProvider = (
		db: ConnectionSettingsDb,
		providerId: number,
		profile: ConnectionProfileDraft,
		{ credential, headers }: { credential: string | null; headers: readonly ConnectionHeaderOperation[] },
	) => {
		ensureProviderNameAvailable(db, profile.displayName, providerId);
		const siblings = profileRows(db, providerId);
		db.update(connectionProviderTable)
			.set({ display_name: profile.displayName, request_url: profile.requestUrl })
			.where(eq(connectionProviderTable.id, providerId))
			.run();
		for (const { id, request_url } of siblings)
			if (request_url !== profile.requestUrl)
				db.delete(connectionProfileDiscoveryModelTable).where(eq(connectionProfileDiscoveryModelTable.profile_id, id)).run();
		const secret = readSecretState(db, providerId, getKey());
		if (secret === "unreadable" && credential === null && headers.length === 0) return;
		const readable = secret === "unreadable" ? null : secret;
		writeSecretState(
			db,
			providerId,
			{ credential: credential ?? readable?.credential ?? null, headers: applyHeaderOperations(readable?.headers ?? {}, headers) },
			getKey(),
		);
	};

	const createProfile = (input: CreateConnectionProfileInput) => {
		const profile = validateConnectionProfileDraft(input.profile);
		const secret = { credential: normalizeCredential(input.credential), headers: validateHeaderOperations(input.headers ?? []) };
		return revisionedWrite({
			expectedRevision: input.expectedRevision,
			mutate: (db) => {
				if (input.providerId === undefined) ensureProviderNameAvailable(db, profile.displayName);
				else if (profileRows(db, input.providerId).length === 0) throw new ConnectionProfileNotFoundError(input.providerId);
				const providerId =
					input.providerId ??
					db
						.insert(connectionProviderTable)
						.values({ display_name: profile.displayName, request_url: profile.requestUrl })
						.returning({ id: connectionProviderTable.id })
						.get().id;
				const { id } = db
					.insert(connectionProfileTable)
					.values({ ...toProfileRow(profile), provider_id: providerId })
					.returning({ id: connectionProfileTable.id })
					.get();
				writePinnedModels(db, id, profile.pinnedModels);
				writeProvider(db, providerId, profile, secret);
				requireUsableProvider(db, providerId);
				if (provides(profile.apiFormat, "chat"))
					db.update(conversationGenerationSettingsTable)
						.set({ connection_profile_id: id })
						.where(isNull(conversationGenerationSettingsTable.connection_profile_id))
						.run();
			},
		});
	};

	const applyProfile = (input: ApplyConnectionProfileInput) => {
		const profile = validateConnectionProfileDraft(input.profile);
		if (input.credential !== undefined && input.credential.trim().length === 0)
			throw new InvalidConnectionProfileError("A Connection Credential is required.");
		const secret = { credential: normalizeCredential(input.credential), headers: validateHeaderOperations(input.headers ?? []) };
		return revisionedProfileWrite({
			expectedRevision: input.expectedRevision,
			profileId: input.profileId,
			mutate: ({ db, profile: current }) => {
				db.update(connectionProfileTable).set(toProfileRow(profile)).where(eq(connectionProfileTable.id, current.id)).run();
				writePinnedModels(db, current.id, profile.pinnedModels);
				if (current.models_url !== profile.modelsUrl)
					db.delete(connectionProfileDiscoveryModelTable).where(eq(connectionProfileDiscoveryModelTable.profile_id, current.id)).run();
				writeProvider(db, current.provider_id, profile, secret);
				requireUsableProvider(db, current.provider_id);
			},
		});
	};

	// Deleting a Profile a Chat uses nulls the Chat's selection through the
	// foreign key, in the same immediate transaction as the revision advance.
	const deleteProvider = (input: DeleteConnectionProviderInput) =>
		revisionedWrite({
			expectedRevision: input.expectedRevision,
			mutate: (db) => {
				if (profileRows(db, input.providerId).length === 0) throw new ConnectionProfileNotFoundError(input.providerId);
				db.delete(connectionProviderTable).where(eq(connectionProviderTable.id, input.providerId)).run();
			},
		});

	/** Deletes the provider with its last Profile. */
	const deleteProfile = (input: DeleteConnectionProfileInput) =>
		revisionedProfileWrite({
			expectedRevision: input.expectedRevision,
			profileId: input.profileId,
			mutate: ({ db, profile }) => {
				db.delete(connectionProfileTable).where(eq(connectionProfileTable.id, profile.id)).run();
				if (profileRows(db, profile.provider_id).length === 0)
					db.delete(connectionProviderTable).where(eq(connectionProviderTable.id, profile.provider_id)).run();
			},
		});

	const setCredential = (input: SetConnectionCredentialInput) => {
		if (input.credential.trim().length === 0) {
			throw new InvalidConnectionProfileError("A Connection Credential is required.");
		}
		return revisionedProfileWrite({
			expectedRevision: input.expectedRevision,
			profileId: input.profileId,
			mutate: (tx) => writeCredentialKeepingHeaders(tx, input.credential),
		});
	};

	const setPinnedModels = (input: SetPinnedModelsInput) => {
		const pinnedModels = normalizePinnedModels(input.pinnedModels);
		return revisionedProfileWrite({
			expectedRevision: input.expectedRevision,
			profileId: input.profileId,
			mutate: ({ db }) => writePinnedModels(db, input.profileId, pinnedModels),
		});
	};

	const replaceDiscoveryCatalog = (profileId: number, models: readonly string[], expectedRevision: number, expectedModelsUrl: string) => {
		const catalog = normalizeDiscoveryCatalog(models);
		const replace = database.transaction(() => {
			const db = connect(database);
			const settings = readSettingsRow(db);
			const profile = requireProfile(db, profileId);
			if (settings.revision !== expectedRevision || profile.models_url !== expectedModelsUrl) {
				throw new StaleRevisionError("settings", expectedRevision, settings.revision, read());
			}
			db.delete(connectionProfileDiscoveryModelTable).where(eq(connectionProfileDiscoveryModelTable.profile_id, profileId)).run();
			if (catalog.length > 0) {
				db.insert(connectionProfileDiscoveryModelTable)
					.values(catalog.map((modelId) => ({ profile_id: profileId, model_id: modelId })))
					.run();
			}
			return readProfile(db, profile, getKey());
		});
		return replace.immediate();
	};

	// @approved
	// The writer's mark is a per-model fact about the provider, not an edit to the
	// Profile, so it never advances the Connection Settings revision.
	const setTextOnlyModel = (input: SetTextOnlyModelInput) => {
		const modelId = input.modelId.trim();
		if (modelId.length === 0) throw new InvalidConnectionProfileError("A model ID is required.");
		const write = database.transaction(() => {
			const db = connect(database);
			const profile = requireProfile(db, input.profileId);
			if (input.textOnly) {
				db.insert(connectionProfileTextOnlyModelTable).values({ profile_id: profile.id, model_id: modelId }).onConflictDoNothing().run();
			} else {
				db.delete(connectionProfileTextOnlyModelTable)
					.where(
						and(eq(connectionProfileTextOnlyModelTable.profile_id, profile.id), eq(connectionProfileTextOnlyModelTable.model_id, modelId)),
					)
					.run();
			}
			return read();
		});
		return write.immediate();
	};

	const resetCredential = (input: ResetConnectionCredentialInput) => {
		if (!input.confirmed) throw new ConnectionCredentialConfirmationError();
		return revisionedProfileWrite({
			expectedRevision: input.expectedRevision,
			profileId: input.profileId,
			mutate: (tx) => writeCredentialKeepingHeaders(tx, null),
		});
	};

	return {
		get: read,
		getProfileSecrets,
		createProfile,
		applyProfile,
		deleteProfile,
		deleteProvider,
		setPinnedModels,
		replaceDiscoveryCatalog,
		setTextOnlyModel,
		setCredential,
		resetCredential,
	};
}

export { applyConnectionHeaderOperations, InvalidConnectionProfileError, validateConnectionProfileDraft };
export type {
	ConnectionProfile,
	ConnectionProfileDraft,
	ConnectionProfileSecretSnapshot,
	ConnectionSettingsModule,
	ConnectionSettingsSnapshot,
} from "./types";
