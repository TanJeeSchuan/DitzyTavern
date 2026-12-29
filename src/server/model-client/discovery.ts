import { catalogBody, modelCatalogEntry, type ModelCatalogEntry } from "../../shared/contract/provider-response";
import { Value } from "@sinclair/typebox/value";
import type { ConnectionProfileDraft, ConnectionProfileSecretSnapshot } from "../connection-settings/types";
import { authenticatedHeaders } from "./authenticated-headers";
import type { ModelFetch } from "./model-fetch";
import { fetchWithTimeout, ModelFetchTimeoutError, readBoundedResponse } from "./model-fetch";
import { formatProviderError, snapshotProviderResponse } from "./provider-errors";
import { compareModelIds } from "../../shared/model-identifier";

const MAX_DISCOVERY_RESPONSE_BYTES = 2 * 1024 * 1024;
const DISCOVERY_TIMEOUT_MS = 10_000;
const GOOGLE_AI_STUDIO_HOST = "generativelanguage.googleapis.com";
const GOOGLE_MODEL_RESOURCE_PREFIX = "models/";

type DiscoveryFailureKind = "authentication" | "endpoint" | "timeout" | "redirect" | "malformed-response";

export type DiscoveryResult =
	{ outcome: "success"; catalog: string[] } | { outcome: "failure"; kind: DiscoveryFailureKind; message: string };

export interface DiscoveryInput {
	readonly profile: ConnectionProfileDraft;
	readonly secrets?: ConnectionProfileSecretSnapshot | null;
}

export interface DiscoveryOptions {
	readonly fetch?: ModelFetch;
}

/** @approved
 * Fetches the advisory catalog from the Profile's exact Models URL. This
 * intentionally uses one plain GET rather than an AI SDK provider so model
 * discovery remains common across all bundled adapters.
 */
export async function discoverModels(input: DiscoveryInput, options: DiscoveryOptions = {}): Promise<DiscoveryResult> {
	const modelsUrl = input.profile.modelsUrl.trim();
	if (modelsUrl.length === 0) {
		return failure("endpoint", "Refresh requires an exact Models URL.");
	}
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(modelsUrl);
		if (
			(parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
			parsedUrl.username.length > 0 ||
			parsedUrl.password.length > 0 ||
			parsedUrl.hash.length > 0
		) {
			return failure("endpoint", "The Models URL must use HTTP or HTTPS without user information or a fragment.");
		}
	} catch {
		return failure("endpoint", "The Models URL must be a valid HTTP or HTTPS URL.");
	}
	const googleEndpoint = isGoogleAiStudioHost(parsedUrl.hostname) && isGoogleAiStudioUrl(input.profile.requestUrl);

	// The secrets belong to the Request URL's host. A preset's Models URL, or one left behind when the address moved, gets none.
	const { requestUrl } = input.profile;
	const secrets = URL.canParse(requestUrl) && new URL(requestUrl).origin === parsedUrl.origin ? input.secrets : null;
	const credential = secrets?.credential ?? null;
	const customHeaders = { ...secrets?.headers };
	const timeoutMs = input.profile.timeoutMs !== null && input.profile.timeoutMs > 0 ? input.profile.timeoutMs : DISCOVERY_TIMEOUT_MS;
	try {
		return await fetchWithTimeout(
			options.fetch ?? fetch,
			modelsUrl,
			{
				method: "GET",
				headers: authenticatedHeaders(undefined, credential, customHeaders),
			},
			timeoutMs,
			async (response, signal) => {
				if (response.status >= 300 && response.status < 400) {
					return failure("redirect", "The Models endpoint redirected the credentialed request, so it was not followed.");
				}
				if (!response.ok) {
					const snapshot = await snapshotProviderResponse(response);
					return failure(
						response.status === 401 || response.status === 403 ? "authentication" : "endpoint",
						formatProviderError(snapshot, "models"),
					);
				}

				const bounded = await readBoundedResponse(response, MAX_DISCOVERY_RESPONSE_BYTES, signal);
				if (bounded.truncated) {
					return failure("malformed-response", "The Models response is too large to read safely.");
				}
				const bytes = bounded.bytes;
				let parsed: unknown;
				try {
					parsed = JSON.parse(new TextDecoder().decode(bytes));
				} catch {
					return failure("malformed-response", "The Models endpoint returned invalid JSON.");
				}
				if (!Value.Check(catalogBody, parsed)) {
					return failure("malformed-response", "The Models endpoint did not return a data array.");
				}
				return {
					outcome: "success",
					catalog: normalizeDiscoveryCatalog(
						parsed.data.filter((entry): entry is ModelCatalogEntry => Value.Check(modelCatalogEntry, entry)),
						googleEndpoint,
					),
				};
			},
		);
	} catch (error) {
		if (error instanceof ModelFetchTimeoutError) {
			return failure("timeout", "The Models endpoint did not respond in time.");
		}
		if (error instanceof Error && /redirect/i.test(error.message)) {
			return failure("redirect", "The Models endpoint redirected the credentialed request, so it was not followed.");
		}
		if (error instanceof Error && (error.name === "AbortError" || /timeout/i.test(error.message))) {
			return failure("timeout", "The Models endpoint did not respond in time.");
		}
		return failure("endpoint", "The Models endpoint could not be reached.");
	}
}

function normalizeDiscoveryCatalog(models: readonly ModelCatalogEntry[], googleEndpoint: boolean): string[] {
	const unique = new Set<string>();
	for (const model of models) {
		const normalized = normalizeDiscoveredModelId(model, googleEndpoint);
		if (normalized.length > 0) unique.add(normalized);
	}
	return [...unique].sort(compareModelIds);
}

function isGoogleAiStudioHost(hostname: string): boolean {
	return hostname.toLocaleLowerCase().replace(/\.+$/, "") === GOOGLE_AI_STUDIO_HOST;
}

function isGoogleAiStudioUrl(raw: string): boolean {
	try {
		return isGoogleAiStudioHost(new URL(raw.trim()).hostname);
	} catch {
		return false;
	}
}

function normalizeDiscoveredModelId(entry: ModelCatalogEntry, googleEndpoint: boolean): string {
	const trimmed = entry.id.trim();
	if (googleEndpoint && trimmed.startsWith(GOOGLE_MODEL_RESOURCE_PREFIX)) {
		return trimmed.slice(GOOGLE_MODEL_RESOURCE_PREFIX.length).trim();
	}
	return trimmed;
}

function failure(kind: DiscoveryFailureKind, message: string): DiscoveryResult {
	return { outcome: "failure", kind, message };
}
