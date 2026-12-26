import { projectImageAnchors } from "../../shared/image-reference";
import type { LoreScanMessage } from "./matching";

/** @approved The scan source is selected narrative text only. Definitions,
 * instructions, and reasoning are excluded before this seam is called. */
export interface LoreScanSourceMessage {
	readonly id: number;
	readonly content: string;
}

export interface LoreScanWindowInput {
	readonly messages: readonly LoreScanSourceMessage[];
	/** @approved The human text submitted by a Send, before it exists as a Message. */
	readonly pendingHumanText?: string;
	/** @approved Number of individual Messages, regardless of author. */
	readonly depth: number;
}

/** @approved Capture once for an attempt; budgeting must consume this result without rescanning. */
export const captureLoreScanWindow = ({ messages, pendingHumanText, depth }: LoreScanWindowInput): readonly LoreScanMessage[] => {
	if (depth === 0) return [];
	const start = Math.max(0, messages.length - depth + (pendingHumanText ? 1 : 0));
	const window: LoreScanMessage[] = messages.slice(start).map(({ id, content }) => ({ id, content: projectImageAnchors(content) }));
	if (pendingHumanText) window.push({ id: null, content: projectImageAnchors(pendingHumanText) });
	return window;
};
