import type { GenerationFormattingContext } from "../../shared/contract/conversation-schema";

export type FormattingContext = Pick<Required<GenerationFormattingContext>, "timeZone" | "locale">;

export const clientFormattingContext = (): FormattingContext => {
	const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
	return { timeZone, locale };
};
