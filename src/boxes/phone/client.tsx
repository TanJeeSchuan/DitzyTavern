import "./client.css";
import { describePhoneTexts, phoneNames, stripPhoneTexts } from "./shared";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { Smartphone } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
	createBoxLens,
	Button,
	SegmentedControl,
	Textarea,
	useBoxRead,
	type BoxClientDefinition,
	type ConversationSummary,
	type MoveStaging,
} from "@/box-sdk/client";
import { boxMovesOf } from "@/box-sdk/shared";
import { MAX_PHONE_MOVES, phoneMove, phoneRead, type PhoneRead } from "./contract";
import descriptor from "./shared-descriptor";

const usePhone = (conversation: ConversationSummary) => useBoxRead(conversation, "phone", phoneRead);

// @approved
//  Unread counts are client view state, never in the prompt: the keys of the
//  incoming texts this Chat's Phone has shown, kept per Chat in local storage.
const seenKeys = Type.Array(Type.String());
const seenStorageKey = (conversationId: number) => `ditzytavern.phone-seen.${conversationId}`;
const seenChanged = "ditzytavern.phone-seen";
const subscribeSeen = (listener: () => void) => {
	window.addEventListener(seenChanged, listener);
	window.addEventListener("storage", listener);
	return () => {
		window.removeEventListener(seenChanged, listener);
		window.removeEventListener("storage", listener);
	};
};
const useSeen = (conversationId: number): Set<string> => {
	const stored = useSyncExternalStore(subscribeSeen, () => window.localStorage.getItem(seenStorageKey(conversationId)));
	return useMemo(() => {
		try {
			const parsed: unknown = JSON.parse(stored ?? "[]");
			return new Set(Value.Check(seenKeys, parsed) ? parsed : []);
		} catch {
			return new Set<string>();
		}
	}, [stored]);
};
const unread = (thread: PhoneRead["threads"][number], seen: Set<string>) =>
	thread.texts.filter(({ from, key }) => from === thread.contact && !seen.has(key)).length;

function PhoneStatus({ conversation }: { conversation: ConversationSummary }) {
	const read = usePhone(conversation);
	const seen = useSeen(conversation.id);
	if (read.isPending) return <span>Loading…</span>;
	const count = read.data?.threads.reduce((total, thread) => total + unread(thread, seen), 0) ?? 0;
	return <span>{read.isError ? "Unavailable" : count === 0 ? "No unread texts" : `${count} unread`}</span>;
}

function PhonePanel({
	visible,
	conversation,
	disabled,
	staging,
}: {
	visible: boolean;
	conversation: ConversationSummary;
	disabled: boolean;
	staging: MoveStaging | null;
}) {
	const read = usePhone(conversation);
	const seen = useSeen(conversation.id);
	const [picked, setPicked] = useState<string | null>(null);
	const [draft, setDraft] = useState("");
	const threads = read.data?.threads ?? [];
	const thread =
		threads.find(({ contact }) => contact === picked) ?? threads.find((candidate) => unread(candidate, seen) > 0) ?? threads[0];
	const staged = staging === null ? [] : boxMovesOf(staging.moves, "phone", phoneMove);
	const locked = disabled || staging === null;
	// @approved
	//  An open thread is a read thread, including texts that arrive while it
	//  is showing. The thread opened by default stays open once read.
	useEffect(() => {
		if (!visible || thread === undefined) return;
		if (picked !== thread.contact) setPicked(thread.contact);
		if (unread(thread, seen) === 0) return;
		const next = new Set([...seen, ...thread.texts.map(({ key }) => key)]);
		window.localStorage.setItem(seenStorageKey(conversation.id), JSON.stringify([...next]));
		window.dispatchEvent(new Event(seenChanged));
	}, [visible, conversation.id, thread, seen, picked]);

	if (read.isError) return <p className="phone-note">The Phone could not be loaded.</p>;
	if (read.data === undefined || read.data === null) return null;
	const human = read.data.human;
	if (human === null) return <p className="phone-note">Choose who the writer plays to use the Phone.</p>;
	if (thread === undefined) return <p className="phone-note">Add another Cast member to text them.</p>;
	const pending = staged.filter(({ to }) => to === thread.contact);
	const stage = () => {
		const text = draft.trim();
		if (staging === null || text === "" || staged.length >= MAX_PHONE_MOVES) return;
		staging.onChange({ ...staging.moves, phone: [...staged, { to: thread.contact, text }] });
		setDraft("");
	};
	return (
		<div className="phone-window">
			{threads.length === 1 ? (
				<h3 className="phone-contact">{thread.contact}</h3>
			) : (
				<SegmentedControl
					label="Contacts"
					value={thread.contact}
					onValueChange={setPicked}
					options={threads.map((candidate) => {
						const count = candidate === thread ? 0 : unread(candidate, seen);
						return {
							value: candidate.contact,
							label: (
								<>
									{candidate.contact}
									{count > 0 && <small> {count} new</small>}
								</>
							),
						};
					})}
				/>
			)}
			<ol className="phone-thread" aria-label={`Texts with ${thread.contact}`}>
				{thread.texts.map(({ key, from, text }) => (
					<li key={key} data-outgoing={from === human || undefined}>
						{text}
					</li>
				))}
				{pending.map(({ text }, index) => (
					<li key={`staged:${index}`} data-outgoing data-staged>
						{text}
						<small>Staged</small>
					</li>
				))}
				{thread.texts.length + pending.length === 0 && <li className="phone-note">No texts with {thread.contact} yet.</li>}
			</ol>
			<form
				className="phone-compose"
				onSubmit={(event) => {
					event.preventDefault();
					stage();
				}}
			>
				<Textarea
					aria-label={`Text ${thread.contact}`}
					placeholder={`Text ${thread.contact}`}
					value={draft}
					maxLength={phoneMove.properties.text.maxLength}
					disabled={locked}
					rows={2}
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && !event.nativeEvent.isComposing && !event.shiftKey) {
							event.preventDefault();
							stage();
						}
					}}
				/>
				<Button type="submit" size="sm" disabled={locked || draft.trim() === "" || staged.length >= MAX_PHONE_MOVES}>
					Stage text
				</Button>
			</form>
		</div>
	);
}

const phoneLens = createBoxLens(
	"sms",
	({ cast, control }) => {
		const human = cast.find(({ id }) => id === control.humanParticipantId);
		return human === undefined ? undefined : phoneNames(cast, human);
	},
	stripPhoneTexts,
	describePhoneTexts,
);

export default {
	descriptor,
	icon: Smartphone,
	Status: PhoneStatus,
	Window: { size: { width: 22, height: 30 }, Panel: PhonePanel, lens: phoneLens },
} satisfies BoxClientDefinition;
