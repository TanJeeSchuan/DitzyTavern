import { Type, type Static } from "@sinclair/typebox";

export const DEFAULT_DECISION_STATE_TOKEN_LIMIT = 16_000;
export const MIN_DECISION_STATE_TOKEN_LIMIT = 256;

const probabilities = Type.Record(Type.String(), Type.Number({ minimum: 0, maximum: 1 }));
export const decisionAnswer = Type.Union([
	Type.Object({ type: Type.Literal("choice"), choice: Type.String(), probabilities, confidence: Type.Optional(Type.Number()) }),
	Type.Object({
		type: Type.Literal("score"),
		score: Type.Number(),
		probabilities,
		confidence: Type.Optional(Type.Number()),
		legend: Type.Optional(Type.Record(Type.String(), Type.String())),
	}),
	Type.Object({ type: Type.Literal("noul"), noul: Type.Number({ minimum: 0, maximum: 1 }) }),
]);
export type DecisionAnswer = Static<typeof decisionAnswer>;
export const decisionResponse = Type.Object({ answers: Type.Record(Type.String(), decisionAnswer) });

/** Instructions, a state or a criterion given as plain text rather than JSON. */
export const decisionText = Type.String();

const named = { name: Type.String() };
const probability = Type.Number({ minimum: 0, maximum: 1 });
/** A reply in OpenAI's Decisions format, as far as its answers are read. */
export const openAiDecisionsResponse = Type.Object({
	answers: Type.Array(
		Type.Union([
			Type.Object({ ...named, type: Type.Literal("predicate"), probability }),
			Type.Object({
				...named,
				type: Type.Literal("choice"),
				choice: Type.String(),
				probabilities: Type.Array(Type.Object({ value: Type.String(), probability })),
			}),
			Type.Object({
				...named,
				type: Type.Literal("score"),
				probabilities: Type.Array(Type.Object({ label: Type.String(), probability })),
			}),
			Type.Object({ ...named, type: Type.Literal("refusal") }),
		]),
	),
});
export type OpenAiDecisionsResponse = Static<typeof openAiDecisionsResponse>;

export const decisionSelection = Type.Object({
	decisionProfileId: Type.Union([Type.Integer(), Type.Null()]),
	decisionModel: Type.String(),
	decisionStateTokenLimit: Type.Integer(),
});
export type DecisionSelection = Static<typeof decisionSelection>;
