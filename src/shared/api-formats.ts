import { blankConnectionProfileDraft, type ConnectionProfileDraftPayload } from "./contract/connection-settings";

export type ApiFormat = ConnectionProfileDraftPayload["apiFormat"];

// What a connection's models can do. A feature asks for the ability it
// needs; code that sends a request, or works with one format only, checks the format.
interface AbilityFacts {
	readonly label: string;
	/** The connection as a sentence names it: "Choose …". */
	readonly connection: string;
	/** How long a new connection waits, in milliseconds. */
	readonly timeoutMs: number;
	/** Whether a connection may wait without a limit. */
	readonly mayWaitForever: boolean;
	/** Whether Test connection can try one. */
	readonly testable: boolean;
}
const ABILITIES = {
	chat: { label: "Chat", connection: "a chat connection", timeoutMs: 120_000, mayWaitForever: true, testable: true },
	embeddings: { label: "Embeddings", connection: "an Embeddings connection", timeoutMs: 5_000, mayWaitForever: false, testable: true },
	images: { label: "Images", connection: "an Images connection", timeoutMs: 120_000, mayWaitForever: false, testable: false },
	decisions: { label: "Decisions", connection: "a Decision Model connection", timeoutMs: 15_000, mayWaitForever: false, testable: true },
} as const satisfies Record<string, AbilityFacts>;
export type Ability = keyof typeof ABILITIES;
export const abilities = /* SAFETY: the keys are exactly those of the table above. */ Object.keys(ABILITIES) as Ability[];

// How a request is written. To add a format, add it to the contract's
// `apiFormat` and here, and send it where its ability is sent. `path` is what a
// request URL ending in "/" gets; an Images request may add to it.
interface FormatFacts {
	readonly ability: Ability;
	readonly label: string;
	readonly path: string;
	/** Whether a connection can be made with it. */
	readonly offered: boolean;
}
const FORMATS = {
	"chat-completions": { ability: "chat", label: "Chat Completions", path: "chat/completions", offered: true },
	responses: { ability: "chat", label: "Responses", path: "responses", offered: false },
	"anthropic-messages": { ability: "chat", label: "Anthropic Messages", path: "messages", offered: false },
	embeddings: { ability: "embeddings", label: "Embeddings", path: "embeddings", offered: true },
	images: { ability: "images", label: "Images", path: "images", offered: true },
	"system-one": { ability: "decisions", label: "System One", path: "systemone", offered: true },
	"openai-decisions": { ability: "decisions", label: "OpenAI Decisions", path: "decisions", offered: true },
} as const satisfies Record<ApiFormat, FormatFacts>;

/** The formats that provide `A`. */
export type FormatFor<A extends Ability> = { [F in ApiFormat]: (typeof FORMATS)[F]["ability"] extends A ? F : never }[ApiFormat];

export const formatFacts = (format: ApiFormat): FormatFacts => FORMATS[format];
export const abilityFacts = (ability: Ability): AbilityFacts => ABILITIES[ability];
export const abilityOf = (format: ApiFormat): Ability => FORMATS[format].ability;
export const provides = <A extends Ability>(format: ApiFormat, ability: A): format is FormatFor<A> => abilityOf(format) === ability;

// SAFETY: the keys are exactly the formats that `satisfies` checked above.
const formats = Object.keys(FORMATS) as ApiFormat[];
/** The formats a connection can be made with, in the order they are offered. */
export const offeredFormats = formats.filter((format) => FORMATS[format].offered);
/** The formats that provide `ability`. */
export const formatsFor = <A extends Ability>(ability: A): FormatFor<A>[] => formats.filter((format) => provides(format, ability));

/** An empty Connection Profile for `apiFormat`. */
export const blankProfileFor = (apiFormat: ApiFormat): ConnectionProfileDraftPayload => ({
	...blankConnectionProfileDraft,
	apiFormat,
	timeoutMs: abilityFacts(abilityOf(apiFormat)).timeoutMs,
});
