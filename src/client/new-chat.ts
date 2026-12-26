import { api } from "./lib/eden";
import { requestOutcome } from "./lib/request-route-outcome";
import { clientFormattingContext } from "./lib/formatting-context";
import { nativeConversationResponse } from "../shared/contract/native-conversation";
import type { CharacterSummary } from "./character-library";
import type { PromptChannels } from "../shared/contract/prompt-schema";
import { emptyPromptChannels } from "../shared/definition";

// @approved
// Typed client for the native New Chat workflow. Outcomes mirror the
// server's typed results so setup problems (stale fork sources, invalid
// Definitions) surface without losing the user's draft.

export type SeatDraft =
	| {
			type: "character";
			characterId: number;
	  }
	| {
			type: "adhoc";
			definition: {
				name: string;
				prompt: PromptChannels;
				sendAppearanceImages: boolean;
				openings: string[];
			};
	  };

export const emptySeatDraft = (): Extract<SeatDraft, { type: "adhoc" }> => ({
	type: "adhoc",
	definition: { name: "", prompt: emptyPromptChannels(), sendAppearanceImages: true, openings: [] },
});

// A Character seat forks the revision the writer's Character list shows.
const seatBody = (seat: SeatDraft, characters: readonly CharacterSummary[]) =>
	seat.type === "adhoc" ? seat : { ...seat, expectedRevision: characters.find(({ id }) => id === seat.characterId)!.revision };

export async function createNativeConversation(input: {
	name: string;
	humanSeat: SeatDraft;
	modelSeat: SeatDraft;
	characters: readonly CharacterSummary[];
	timeZone?: string;
	locale?: string;
}) {
	const formatting = clientFormattingContext(input);
	return requestOutcome(
		api.api.conversations.native.post({
			name: input.name,
			humanSeat: seatBody(input.humanSeat, input.characters),
			modelSeat: seatBody(input.modelSeat, input.characters),
			...formatting,
		}),
		nativeConversationResponse,
	);
}
