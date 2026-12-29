import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { StoryMessage } from "../story";
import { store } from "../lib/store";

type StoryViewportOptions = {
	messages: readonly StoryMessage[];
	conversationId: number | null;
	hasNewer: boolean;
};

const FOLLOW_DISTANCE = 48;

const smooth = (): ScrollBehavior => (matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth");

const nearBottom = (root: HTMLElement) => root.scrollHeight - root.scrollTop - root.clientHeight < FOLLOW_DISTANCE;

const messageTop = (root: HTMLElement, messageId: number) => {
	const message = root.querySelector(`.story-message[data-message-id="${messageId}"]`);
	return message === null ? null : message.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
};

/** @approved
 * Owns the reading surface's scroll state. The story is bottom-pinned when a
 * Chat opens, stays anchored while older pages are prepended, and moves to a
 * switched Message when a Swipe changes. Detached windows never follow the
 * bottom; appending newer pages preserves the reading position.
 */
export function useStoryViewport({ messages, conversationId, hasNewer }: StoryViewportOptions) {
	const storyScrollRef = useRef<HTMLDivElement>(null);
	const followingRef = useRef(true);
	const detachedRef = useRef(hasNewer);
	// @approved
	// A store rather than state: crossing the bottom while scrolling re-renders
	// only the composer that recedes, not every Message on the stage.
	const [atLatest] = useState(() => store(!hasNewer));
	const lastScrollTopRef = useRef(0);
	const anchoredRef = useRef<{ firstId: number; lastId: number; firstTop: number | null } | null>(null);
	const swipeScrollTargetRef = useRef<number | null>(null);
	const readingAnchorRef = useRef<{ element: Element; top: number } | null>(null);
	const anchorReadingPosition = (root: HTMLElement) => {
		const top = root.getBoundingClientRect().top;
		const element = [...root.querySelectorAll(".story-message")].find((message) => message.getBoundingClientRect().bottom > top);
		readingAnchorRef.current = element === undefined ? null : { element, top: element.getBoundingClientRect().top };
	};

	const follow = (following: boolean) => {
		followingRef.current = following && !hasNewer;
		atLatest.set(following && !hasNewer);
	};

	// @approved
	// Scrolling up stops following new content; returning near the bottom resumes it.
	const onStoryScroll = () => {
		const root = storyScrollRef.current;
		if (!root) return;
		if (nearBottom(root)) follow(true);
		else if (root.scrollTop < lastScrollTopRef.current - 1) follow(false);
		lastScrollTopRef.current = root.scrollTop;
		anchorReadingPosition(root);
	};

	useLayoutEffect(() => {
		detachedRef.current = hasNewer;
		if (hasNewer) {
			followingRef.current = false;
			atLatest.set(false);
		}
	}, [atLatest, hasNewer]);

	useEffect(() => {
		const root = storyScrollRef.current;
		const content = root?.firstElementChild;
		if (!root || !content) return;
		const observer = new ResizeObserver(() => {
			if (!detachedRef.current && followingRef.current) root.scrollTo({ top: root.scrollHeight, behavior: smooth() });
			else {
				const anchor = readingAnchorRef.current;
				if (anchor?.element.isConnected) {
					const shift = anchor.element.getBoundingClientRect().top - anchor.top;
					if (shift !== 0) root.scrollTo({ top: root.scrollTop + shift, behavior: "instant" });
				}
			}
			anchorReadingPosition(root);
		});
		// Its bottom padding follows the composer's height, which only the border box reports.
		observer.observe(content, { box: "border-box" });
		return () => observer.disconnect();
	}, [conversationId]);

	useLayoutEffect(() => {
		const root = storyScrollRef.current;
		const first = messages[0];
		const last = messages.at(-1);
		if (!root) return;
		const previous = anchoredRef.current;
		if (first && last && previous?.firstId === first.id && previous.lastId === last.id) return;
		anchoredRef.current = first && last ? { firstId: first.id, lastId: last.id, firstTop: messageTop(root, first.id) } : null;
		if (!first || !last) return;
		if (hasNewer && (previous === null || !messages.some((message) => message.id === previous.lastId))) {
			follow(false);
			return;
		}

		if (previous === null || !messages.some((message) => message.id === previous.lastId)) {
			root.scrollTo({ top: root.scrollHeight, behavior: "instant" });
			follow(true);
		} else if (previous.lastId !== last.id && followingRef.current && !hasNewer) {
			follow(true);
			root.scrollTo({ top: root.scrollHeight, behavior: smooth() });
		} else if (previous.firstId !== first.id && previous.firstTop !== null) {
			// @approved
			// Prepended pages push the Message that was first down; scroll by exactly that, since content below can change size between renders.
			// Off the very top the browser's own scroll anchoring has already moved part or all of it. Scrolling even when nothing
			// remains stops a smooth scroll still in flight, which would otherwise carry on to its old target.
			const shift = (messageTop(root, previous.firstId) ?? previous.firstTop) - previous.firstTop;
			const remaining = shift - (root.scrollTop - lastScrollTopRef.current);
			if (shift > 0) root.scrollTo({ top: root.scrollTop + remaining, behavior: "instant" });
		}
	}, [messages, conversationId, hasNewer]);

	useLayoutEffect(() => {
		const target = swipeScrollTargetRef.current;
		swipeScrollTargetRef.current = null;
		const root = storyScrollRef.current;
		if (target === null || !root) return;
		root.querySelector(`.story-message[data-message-id="${target}"]`)?.scrollIntoView({ block: "start" });
		follow(nearBottom(root));
	});

	const queueSwipeScroll = (messageId: number) => {
		swipeScrollTargetRef.current = messageId;
	};

	const followLatest = (messageId: number) => {
		const root = storyScrollRef.current;
		if (!root || hasNewer || messageId !== messages.at(-1)?.id) return;
		follow(true);
		root.scrollTo({ top: root.scrollHeight, behavior: smooth() });
	};

	return {
		storyScrollRef,
		onStoryScroll,
		atLatest,
		queueSwipeScroll,
		followLatest,
	};
}
