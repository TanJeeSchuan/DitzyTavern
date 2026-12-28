import type { Database } from "bun:sqlite";
import { boxMetadata, type BoxDescriptor, type BoxId } from "../../shared/contract/box";
import { connectionSnapshotOf, createConnectionSettingsModule } from "../connection-settings";
import { decisionRequest, requestDecisions } from "../decision-model";
import { collectModelClientGeneration, createModelClient, ModelClientGenerationError } from "../model-client";
import { UNAVAILABLE } from "../model-client/errors";
import type { ModelFetch } from "../model-client/types";
import type { BoxContext } from "./contract";
import { resolveBoxDecision } from "./decision-settings";
import { embedTexts } from "./embedding";

export type BoxDecision = ReturnType<typeof resolveBoxDecision> | { readonly kind: "off" };
/** @approved The Decision Model selection Box `id`'s `decide` asks, resolved now: only a version that digests has one. */
export const resolveDecisionOf = (database: Database, id: BoxId, { decision }: BoxDescriptor): BoxDecision =>
	decision !== undefined ? resolveBoxDecision(database, id) : { kind: "off" };
// @approved
//  A resolved selection as preview freshness compares it: what its `decide`
// asks, without the credential and headers, which never leave the capture.
export const decisionIdentity = (decision: BoxDecision) =>
	decision.kind !== "ready"
		? decision
		: {
				kind: decision.kind,
				profileName: decision.decision.profileName,
				format: decision.decision.format,
				model: decision.decision.model,
				stateTokenLimit: decision.decision.stateTokenLimit,
				endpoint: decision.decision.endpoint,
				timeoutMs: decision.decision.timeoutMs,
			};

/** @approved Every host service for Box `id`, sending its requests through `fetch` and aborting with `signal`. `decide` asks `decision`, resolved once, so a selection changed while the Box runs never splits one Generation or digest across two models. */
export const boxServices =
	(database: Database, fetch: ModelFetch | undefined, signal: AbortSignal) =>
	(id: BoxId, decision: BoxDecision): BoxContext => ({
		signal,
		llm: (profileId) => {
			const connections = createConnectionSettingsModule(database);
			const settings = connections.get();
			const profile = settings.profiles.find((item) => item.id === profileId);
			if (profile === undefined) return undefined;
			const client = createModelClient({ profile, secrets: connections.getProfileSecrets(profileId), fetch });
			return {
				complete: ({
					model,
					prompt,
					turns = [],
					thinkingEffort = null,
					contextLimit,
					responseBudget,
					signal: limit,
					onContent,
					responseSchema,
				}) =>
					collectModelClientGeneration(
						client,
						{
							responseSchema,
							promptPlan: {
								blocks: [
									{ kind: "instruction", role: "system", content: prompt },
									...turns.map((turn) => ({ kind: "message" as const, ...turn })),
								],
								warnings: [],
								images: [],
							},
							modelId: model,
							generationSettings: {
								temperature: null,
								topP: null,
								frequencyPenalty: null,
								presencePenalty: null,
								thinkingEffort,
								contextLimit,
								responseBudget,
								requestOverrides: {},
							},
							connection: connectionSnapshotOf(settings, profile),
							signal: limit === undefined ? signal : AbortSignal.any([signal, limit]),
						},
						{
							onEvent: (event) => {
								if (event.type === "content") onContent?.(event.text);
							},
						},
					).catch((error: Error) => {
						// A Box's own time limit is a timeout like the connection's, and not a cancelled job.
						const timedOut = !signal.aborted && limit?.reason instanceof DOMException && limit.reason.name === "TimeoutError";
						throw timedOut
							? new ModelClientGenerationError("inactivity", "The request passed its time limit.", {}, { transient: UNAVAILABLE })
							: error;
					}),
			};
		},
		decide: (state, questions, options) => {
			const { label } = boxMetadata(id);
			if (decision.kind === "off") throw new Error(`Choose a ${label} Decision Model in Connection Settings.`);
			if (decision.kind === "unavailable") throw new Error(`${decision.reason} Check the ${label} Decision Model in Connection Settings.`);
			const { request, fits } = decisionRequest(decision.decision, state, questions);
			if (!fits) throw new Error(`The state sent to the ${label} Decision Model exceeds its token limit.`);
			return requestDecisions({
				request,
				questions,
				selection: decision.decision,
				fetch,
				signal: options?.signal === undefined ? signal : AbortSignal.any([signal, options.signal]),
			});
		},
		embed: (texts, configuration, options) =>
			embedTexts(database, texts, configuration, {
				cache: options?.cache,
				fetch,
				signal: options?.signal === undefined ? signal : AbortSignal.any([signal, options.signal]),
			}),
	});
