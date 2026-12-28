import { Value } from "@sinclair/typebox/value";
import { decisionText, type DecisionAnswer, type OpenAiDecisionsResponse } from "../../shared/contract/decision-model";
import type { DecisionJson, DecisionQuestions } from "./index";

// OpenAI's Decisions format, which gateways also serve Jev over. It asks the
// same three kinds of question as System One under other names. Questions are
// named by their place, since ids may hold characters a gateway refuses.

export const speaksOpenAiDecisions = (endpoint: string): boolean => new URL(endpoint).pathname.endsWith("/decisions");

const isText = (value: DecisionJson | undefined): value is string => Value.Check(decisionText, value);
const content = (value: DecisionJson | undefined) => (isText(value) ? value : [{ type: "input_json", data: value }]);
const described = (value: DecisionJson) => (isText(value) ? value : JSON.stringify(value));

export const toOpenAiDecisions = ({
	model,
	state,
	questions,
}: {
	readonly model: string;
	readonly state: DecisionJson;
	readonly questions: DecisionQuestions;
}): string =>
	JSON.stringify({
		model,
		input: isText(state) ? state : [{ role: "user", content: content(state) }],
		questions: Object.values(questions).map(({ type, instructions, criteria = {} }, index) => {
			const question = { name: `q${index}`, instructions: content(instructions) };
			switch (type) {
				case "noul":
					return { ...question, type: "predicate" };
				case "choice":
					return {
						...question,
						type,
						choices: Object.entries(criteria).map(([value, description]) => ({ value, description: described(description) })),
					};
				case "score":
					return {
						...question,
						type,
						levels: Object.entries(criteria).map(([label, description]) => ({ label, description: described(description) })),
					};
				default:
					throw new Error(`OpenAI's Decisions format has no ${type} question.`);
			}
		}),
	});

/** The answers by question id. A refused or unknown question has none, so the check that every question was answered fails. */
export const fromOpenAiDecisions = (questions: DecisionQuestions, { answers }: OpenAiDecisionsResponse): Record<string, DecisionAnswer> => {
	const ids = Object.keys(questions);
	return Object.fromEntries(
		answers.flatMap((answer): [string, DecisionAnswer][] => {
			const id = ids[Number(/^q(\d+)$/.exec(answer.name)?.[1])];
			if (id === undefined) return [];
			switch (answer.type) {
				case "predicate":
					return [[id, { type: "noul", noul: answer.probability }]];
				case "choice": {
					const probabilities = Object.fromEntries(answer.probabilities.map(({ value, probability }) => [value, probability]));
					return [[id, { type: "choice", choice: answer.choice, probabilities }]];
				}
				case "score": {
					// The format does not say how it numbers levels, so the score is taken from the labels, which are ours: 0 and up.
					const probabilities = Object.fromEntries(answer.probabilities.map(({ label, probability }) => [label, probability]));
					const score = answer.probabilities.reduce((sum, { label, probability }) => sum + Number(label) * probability, 0);
					return [[id, { type: "score", score, probabilities }]];
				}
				case "refusal":
					return [];
				default: {
					const _exhaustive: never = answer;
					throw new Error(`Unhandled decision: ${JSON.stringify(_exhaustive)}`);
				}
			}
		}),
	);
};
