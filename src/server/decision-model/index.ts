import type { Database } from "bun:sqlite";
import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { ValueErrorType, type ValueError } from "@sinclair/typebox/errors";
import {
	decisionResponse,
	MIN_DECISION_STATE_TOKEN_LIMIT,
	openAiDecisionsResponse,
	type DecisionAnswer,
	type DecisionSelection,
} from "../../shared/contract/decision-model";
import { provides, type FormatFor } from "../../shared/api-formats";
import { resolveRequestUrl } from "../../shared/connection-url";
import { createConnectionSettingsModule, type ConnectionSettingsModuleOptions } from "../connection-settings";
import type { ConnectionProfileDraft, ConnectionProfileSecretSnapshot } from "../connection-settings/types";
import { authenticatedHeaders } from "../model-client/authenticated-headers";
import { isRefusedRedirect, transientResponse, UNAVAILABLE, type TransientFailure } from "../model-client/errors";
import { readProviderDiagnostic } from "../model-client/diagnostics";
import { fetchWithTimeout, ModelFetchTimeoutError, readBoundedResponse, type ModelFetch } from "../model-client/model-fetch";
import { tokenxEstimator } from "../prompt-compiler";
import { InvalidSettingsError } from "../revisioned-settings";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readProfileApiFormat } from "../connection-settings/persistence";
import { fromOpenAiDecisions, toOpenAiDecisions } from "./openai-decisions";

export class DecisionModelError extends Error {
	constructor(
		readonly kind: "authentication" | "endpoint" | "timeout" | "malformed-response",
		message: string,
		readonly transient?: TransientFailure,
	) {
		super(message);
	}
}

export interface ResolvedDecisionModel {
	readonly profileName: string;
	readonly format: FormatFor<"decisions">;
	readonly model: string;
	readonly stateTokenLimit: number;
	readonly endpoint: string;
	readonly credential: string | null;
	readonly headers: Readonly<Record<string, string>>;
	readonly timeoutMs: number;
}

export const validateDecisionSelection = (database: Database, selection: DecisionSelection) => {
	if (
		!Number.isSafeInteger(selection.decisionStateTokenLimit) ||
		selection.decisionStateTokenLimit < MIN_DECISION_STATE_TOKEN_LIMIT ||
		selection.decisionStateTokenLimit > 1_000_000
	) {
		throw new InvalidSettingsError(
			`The Decision Model state token limit must be a whole number between ${MIN_DECISION_STATE_TOKEN_LIMIT} and 1,000,000.`,
		);
	}
	const model = selection.decisionModel.trim();
	if (selection.decisionProfileId === null) {
		if (model) throw new InvalidSettingsError("Choose a Connection Profile before setting a Decision Model.");
		return null;
	}
	const apiFormat = readProfileApiFormat(drizzle(database), selection.decisionProfileId);
	if (apiFormat === undefined)
		throw new InvalidSettingsError("The selected Decision Model Connection Profile no longer exists. Choose an available profile.");
	if (!provides(apiFormat, "decisions")) throw new InvalidSettingsError("Choose a Decision Model connection.");
	if (!model) throw new InvalidSettingsError("Choose a Decision Model for the selected Connection Profile.");
	return selection.decisionProfileId;
};

export const resolveDecisionProfile = (
	profile: ConnectionProfileDraft,
	model: string,
	stateTokenLimit: number,
	secrets: ConnectionProfileSecretSnapshot | null,
): ResolvedDecisionModel => {
	if (!provides(profile.apiFormat, "decisions")) throw new Error("Choose a Decision Model connection.");
	const { timeoutMs } = profile;
	if (timeoutMs === null || timeoutMs <= 0) throw new Error("A Decision Model connection needs a positive timeout.");
	return {
		profileName: profile.displayName,
		format: profile.apiFormat,
		model,
		stateTokenLimit,
		endpoint: resolveRequestUrl(profile.requestUrl, profile.apiFormat),
		credential: secrets?.credential ?? null,
		headers: secrets?.headers ?? {},
		timeoutMs,
	};
};

const resolveDecisionSelection = (
	database: Database,
	selection: DecisionSelection,
	options: ConnectionSettingsModuleOptions = {},
): ResolvedDecisionModel | null => {
	const profileId = validateDecisionSelection(database, selection);
	if (profileId === null) return null;
	const connections = createConnectionSettingsModule(database, options);
	const profile = connections.get().profiles.find((profile) => profile.id === profileId);
	if (profile === undefined)
		throw new InvalidSettingsError("The selected Decision Model Connection Profile no longer exists. Choose an available profile.");
	return resolveDecisionProfile(
		profile,
		selection.decisionModel,
		selection.decisionStateTokenLimit,
		connections.getProfileSecrets(profile.id),
	);
};

export type DecisionSelectionResolution =
	| { readonly kind: "off" }
	| { readonly kind: "unavailable"; readonly reason: string }
	| { readonly kind: "ready"; readonly decision: ResolvedDecisionModel };

export const tryResolveDecisionSelection = (
	database: Database,
	selection: DecisionSelection,
	options?: ConnectionSettingsModuleOptions,
): DecisionSelectionResolution => {
	try {
		const decision = resolveDecisionSelection(database, selection, options);
		return decision === null ? { kind: "off" } : { kind: "ready", decision };
	} catch (error) {
		return { kind: "unavailable", reason: error instanceof Error ? error.message : "The Decision Model is unavailable." };
	}
};

const prettyJson = (text: string) => {
	try {
		return JSON.stringify(JSON.parse(text), null, 2);
	} catch {
		return text;
	}
};

export type DecisionQuestions = Readonly<
	Record<
		string,
		{
			readonly type: string;
			readonly criteria?: Readonly<Record<string, DecisionJson>> | readonly DecisionJson[];
			readonly [key: string]: DecisionJson | undefined;
		}
	>
>;

export type DecisionJson =
	string | number | boolean | null | readonly DecisionJson[] | { readonly [key: string]: DecisionJson | undefined };

const REQUEST_BYTE_LIMIT = 128 * 1024;
const REQUEST_TOKEN_LIMIT = 48_000;
const STATE_AND_QUESTION_TOKEN_LIMIT = 32_000;
const TOTAL_TOKEN_LIMIT = 64_000;

export const decisionRequest = (
	selection: Pick<ResolvedDecisionModel, "model" | "stateTokenLimit">,
	state: DecisionJson,
	questions: DecisionQuestions,
) => {
	const request = JSON.stringify({ model: selection.model, state, questions });
	if (new TextEncoder().encode(request).byteLength > REQUEST_BYTE_LIMIT || tokenxEstimator(request) > REQUEST_TOKEN_LIMIT)
		return { request, questions, fits: false };
	const questionTokens = Object.values(questions).map((question) => tokenxEstimator(JSON.stringify(question)));
	const stateLimit = Math.min(
		selection.stateTokenLimit,
		STATE_AND_QUESTION_TOKEN_LIMIT - Math.max(0, ...questionTokens),
		TOTAL_TOKEN_LIMIT - questionTokens.reduce((sum, count) => sum + count, 0),
	);
	return { request, questions, fits: tokenxEstimator(JSON.stringify(state)) <= stateLimit };
};

export const largestFittingBatch = <Item>(
	items: readonly Item[],
	build: (batch: readonly Item[]) => ReturnType<typeof decisionRequest>,
) => {
	let lower = 1;
	let upper = items.length;
	let best: { request: string; questions: DecisionQuestions; items: readonly Item[] } | undefined;
	while (lower <= upper) {
		const size = Math.floor((lower + upper) / 2);
		const batch = items.slice(0, size);
		const { request, questions, fits } = build(batch);
		if (fits) {
			best = { request, questions, items: batch };
			lower = size + 1;
		} else {
			upper = size - 1;
		}
	}
	return best;
};

export const packDecisions = <Item>(
	items: readonly Item[],
	build: (batch: readonly Item[]) => ReturnType<typeof decisionRequest>,
	unfittable: string,
	maxPerBatch = Infinity,
) => {
	const packed: { readonly request: string; readonly questions: DecisionQuestions; readonly items: readonly Item[] }[] = [];
	for (let start = 0; start < items.length;) {
		const candidates = items.slice(start, start + maxPerBatch);
		const full = Number.isFinite(maxPerBatch) && candidates.length > 0 ? build(candidates) : undefined;
		const batch = full?.fits
			? { request: full.request, questions: full.questions, items: candidates }
			: largestFittingBatch(full === undefined ? candidates : candidates.slice(0, -1), build);
		if (batch === undefined) throw new Error(unfittable);
		packed.push(batch);
		start += batch.items.length;
	}
	return packed;
};

export type DecisionTrace = (label: string, fields: Readonly<Record<string, string>>) => void;

// @approved
// The union's discriminator is `type`; report the error from the branch that matched it.
const matchingAnswerError = (error: ValueError): ValueError =>
	error.type === ValueErrorType.Union
		? (error.errors.map((errors) => [...errors]).find((errors) => !errors.some((error) => error.path.endsWith("/type")))?.[0] ?? error)
		: error;

export async function requestDecisions(input: {
	request: string;
	questions: DecisionQuestions;
	selection: ResolvedDecisionModel;
	fetch?: ModelFetch;
	signal?: AbortSignal;
	trace?: DecisionTrace;
}): Promise<ReadonlyMap<string, DecisionAnswer>> {
	const openAi = input.selection.format === "openai-decisions";
	// SAFETY: `decisionRequest` wrote the request from exactly these fields.
	const body = openAi ? toOpenAiDecisions(JSON.parse(input.request) as Parameters<typeof toOpenAiDecisions>[0]) : input.request;
	input.trace?.("Decision Model request", { body: prettyJson(body) });
	const startedAt = Date.now();
	const { response, text } = await fetchWithTimeout(
		input.fetch ?? fetch,
		input.selection.endpoint,
		{
			method: "POST",
			signal: input.signal,
			headers: authenticatedHeaders({ "content-type": "application/json" }, input.selection.credential, input.selection.headers),
			body,
		},
		input.selection.timeoutMs,
		async (response, signal) => {
			if (!response.ok)
				return {
					response,
					text: await readProviderDiagnostic(response, [input.selection.credential ?? "", ...Object.values(input.selection.headers)]),
				};
			const { bytes, truncated } = await readBoundedResponse(response, 256 * 1024, signal);
			if (truncated) throw new DecisionModelError("malformed-response", "Decision Model response exceeded 256 KiB.");
			return { response, text: new TextDecoder().decode(bytes) };
		},
	).catch((error: Error) => {
		if (error instanceof DecisionModelError || input.signal?.aborted === true || isRefusedRedirect(error)) throw error;
		throw new DecisionModelError(error instanceof ModelFetchTimeoutError ? "timeout" : "endpoint", error.message, UNAVAILABLE);
	});
	input.trace?.("Decision Model response", {
		elapsed: `${((Date.now() - startedAt) / 1000).toFixed(1)} s`,
		status: String(response.status),
		body: prettyJson(text),
	});
	if (!response.ok) {
		throw new DecisionModelError(
			response.status === 401 || response.status === 403 ? "authentication" : "endpoint",
			`Decision Model request failed with HTTP ${response.status}.${text ? `\n${text}` : ""}`,
			transientResponse(response),
		);
	}
	let decoded: unknown;
	try {
		decoded = JSON.parse(text);
	} catch {
		throw new DecisionModelError("malformed-response", "Decision Model returned invalid JSON.");
	}
	if (openAi) {
		assertReply(openAiDecisionsResponse, decoded);
		return checkedDecisionAnswers(input.questions, fromOpenAiDecisions(input.questions, decoded));
	}
	assertReply(decisionResponse, decoded);
	Value.Clean(decisionResponse, decoded);
	return checkedDecisionAnswers(input.questions, decoded.answers);
}

function assertReply<Schema extends TSchema>(schema: Schema, decoded: unknown): asserts decoded is Static<Schema> {
	if (Value.Check(schema, decoded)) return;
	const schemaError = matchingAnswerError(Value.Errors(schema, decoded).First()!); // @approved A failed Check has a first error.
	throw new DecisionModelError(
		"malformed-response",
		`Decision Model returned an invalid answer at ${schemaError.path || "/"}: ${schemaError.message}.`,
	);
}

/** @approved Answers checked against the questions they answer: one per question, of its type, and a choice among its options with a probability for each. */
export function checkedDecisionAnswers(
	questions: DecisionQuestions,
	answers: Readonly<Record<string, DecisionAnswer>>,
): ReadonlyMap<string, DecisionAnswer> {
	const ids = Object.keys(questions);
	if (Object.keys(answers).length !== ids.length) {
		throw new DecisionModelError("malformed-response", "Decision Model omitted or added required answers.");
	}
	for (const id of ids) {
		const question = questions[id];
		const answer = answers[id];
		// @approved
		// Equal lengths plus ids matched here prove the answer count never strays,
		// so a missing pair is the only way either side reads undefined.
		if (question === undefined || answer === undefined) {
			throw new DecisionModelError("malformed-response", "Decision Model omitted required answers.");
		}
		if (answer.type !== question.type) throw new DecisionModelError("malformed-response", "Decision Model returned the wrong answer type.");
		if (answer.type === "choice") {
			const options = Object.keys(question.criteria ?? {});
			const probabilities = Object.keys(answer.probabilities);
			const valid =
				options.includes(answer.choice) &&
				probabilities.length === options.length &&
				options.every((option) => Object.hasOwn(answer.probabilities, option));
			if (!valid) throw new DecisionModelError("malformed-response", "Decision Model returned unknown or missing choice options.");
		}
	}
	return new Map(Object.entries(answers));
}
