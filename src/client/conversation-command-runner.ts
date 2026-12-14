// @approved
//  One runner for the revisioned Conversation command lifecycle: read the
// authoritative revision, send, and classify the outcome; pending state and
// success work stay with the owning surface.

import { applyConversationCommand, type CommandOutcome, type ConversationAction } from "./conversation";
import type { ConversationSummary } from "../shared/contract/conversation-schema";

// @approved
//  Refused before the send: the client never substitutes a fabricated revision.
export const CONVERSATION_REVISION_UNAVAILABLE_NOTICE = "The Conversation revision is not available yet.";

export const CONVERSATION_UNREACHABLE_NOTICE = "The Conversation could not be reached.";
export const CONVERSATION_CONFLICT_RELOAD_NOTICE = "The Conversation changed elsewhere; the current Cast was loaded.";

// @approved
//  The owning surface: revision null refuses the send, and `isCurrent` is the
//  latest-wins guard evaluated before every effect.
export interface ConversationCommandSurface {
	conversationId: number;
	revision: (previous: number | null, queued: boolean) => number | null | Promise<number | null>;
	/** @approved A draft's save sends its own base revision, not one a command queued ahead produced. */
	exact?: boolean;
	onConversationChange: (conversation: ConversationSummary) => void;
	setNotice: (notice: string) => void;
	isCurrent?: () => boolean;
}

// @approved
//  The command family's notice wording: the runner owns when, the surface what.
interface ConversationCommandNotices {
	conflict: string;
	notFound: string;
	unreachable: string;
}

// @approved
//  `onNotPlayable` and `onNotRemovable` default to the surface notice;
//  `onOperation` receives extra outcomes untouched.
export interface ConversationCommandRunOptions<TOperation = never> {
	notices?: Partial<ConversationCommandNotices>;
	onApplied?: (conversation: ConversationSummary) => void;
	onConflict?: (current: ConversationSummary) => void;
	onNotPlayable?: (reason: string) => void;
	onNotRemovable?: (reason: string) => void;
	onOperation?: (operation: TOperation) => void;
}

// @approved
//  A surface's own send seam for command families whose results exceed the common set.
export type ConversationCommandSend<TOperation = never> = (
	expectedRevision: number,
) => Promise<CommandOutcome | { outcome: "operation"; operation: TOperation }>;

// What a settled command leaves for the next one queued behind it: the revision it produced when known,
// null when it succeeded without reporting one, false when it failed.
type Settled = number | null | false;
const queues = new Map<number, Promise<number | null>>();

/**
 * Runs `command` after every command this client already queued for the Conversation. It receives the revision
 * the last of them produced. A failed command leaves that revision available to the next command.
 */
export function queueConversationCommand(
	conversationId: number,
	command: (revision: number | null, queued: boolean) => Promise<Settled>,
): Promise<Settled> {
	const preceding = queues.get(conversationId);
	const previous = preceding ?? Promise.resolve(null);
	const settled = previous.then((revision) => command(revision, preceding !== undefined)).catch(() => false as const);
	const revision = settled.then((result) => (result === false ? previous : result));
	queues.set(conversationId, revision);
	void revision.then(() => {
		if (queues.get(conversationId) === revision) queues.delete(conversationId);
	});
	return settled;
}

/** @approved
 * Runs one Conversation command against `surface` through the Conversation's command queue: an action goes
 * through the Conversation command route, a function is the surface's own send seam. Resolves whether it applied.
 */
export async function runConversationCommand<TOperation = never>(
	surface: ConversationCommandSurface,
	command: ConversationAction | ConversationCommandSend<TOperation>,
	options: ConversationCommandRunOptions<TOperation> = {},
): Promise<boolean> {
	let send: ConversationCommandSend<TOperation>;
	if ("type" in command) {
		const conversationId = surface.conversationId;
		send = (revision) => applyConversationCommand(conversationId, revision, command);
	} else send = command;
	const run = (previous: number | null, queued: boolean) => executeConversationCommand(surface, send, options, previous, queued);
	return (await queueConversationCommand(surface.conversationId, run)) !== false;
}

async function executeConversationCommand<TOperation>(
	surface: ConversationCommandSurface,
	command: ConversationCommandSend<TOperation>,
	options: ConversationCommandRunOptions<TOperation>,
	previous: number | null,
	queued: boolean,
): Promise<Settled> {
	if (surface.isCurrent?.() === false) return false;
	const effect = (apply: () => void) => {
		if (surface.isCurrent?.() !== false) apply();
	};
	const revision = surface.revision(previous, queued);
	const known = revision instanceof Promise ? await revision : revision;
	if (surface.isCurrent?.() === false) return false;
	const expectedRevision = surface.exact === true || previous === null ? known : known === null ? previous : Math.max(known, previous);
	if (expectedRevision === null) {
		effect(() => surface.setNotice(CONVERSATION_REVISION_UNAVAILABLE_NOTICE));
		return false;
	}
	let outcome: CommandOutcome | { outcome: "operation"; operation: TOperation };
	try {
		outcome = await command(expectedRevision);
	} catch {
		outcome = { outcome: "network" };
	}
	const notices = {
		conflict: CONVERSATION_CONFLICT_RELOAD_NOTICE,
		notFound: CONVERSATION_UNREACHABLE_NOTICE,
		unreachable: CONVERSATION_UNREACHABLE_NOTICE,
		...options.notices,
	};
	switch (outcome.outcome) {
		case "operation":
			effect(() => options.onOperation?.(outcome.operation));
			return null;
		case "available":
			effect(() => {
				surface.onConversationChange(outcome.value.conversation);
				options.onApplied?.(outcome.value.conversation);
			});
			return outcome.value.conversation.revision;
		case "conflict":
			effect(() => {
				surface.onConversationChange(outcome.current);
				surface.setNotice(notices.conflict);
				options.onConflict?.(outcome.current);
			});
			return false;
		case "invalid":
		case "unusable":
			effect(() => surface.setNotice(outcome.reason));
			return false;
		case "not-found":
			effect(() => surface.setNotice(notices.notFound));
			return false;
		case "not-playable":
			effect(() => (options.onNotPlayable ?? surface.setNotice)(outcome.reason));
			return false;
		case "not-removable":
			effect(() => (options.onNotRemovable ?? surface.setNotice)(outcome.reason));
			return false;
		case "network":
			effect(() => surface.setNotice(notices.unreachable));
			return false;
	}
}
