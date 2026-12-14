import type { BoxDescriptor } from "@/box-sdk/shared";
import { thoughtInstructions } from "./shared";

export default {
	id: "thought",
	sdk: 2,
	label: "Thoughts",
	summary: "Collects the unspoken thoughts characters have in the prose.",
	role: "system",
	startsEnabled: false,
	instructions: thoughtInstructions,
	alwaysRender: true,
	lens: "thought",
} satisfies BoxDescriptor;
