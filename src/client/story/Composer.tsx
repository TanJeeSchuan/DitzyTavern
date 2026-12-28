import { PenLine, Send, Square } from "lucide-react";
import {
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type FormEvent,
	type ReactNode,
	type RefObject,
} from "react";
import { ProseEditor, type ProseEditorHandle } from "../editor/ProseEditor";
import type { BoxMoves } from "../../shared/contract/box-generation";
import { MoveChips } from "./MoveChips";
import type { Store } from "../lib/store";

export type ComposerHandle = Pick<ProseEditorHandle, "insertReference">;

export function Composer({
	ref,
	draft,
	moves,
	onMovesChange,
	isGenerating,
	canWrite,
	atLatest,
	controlSelectors,
	onSubmit,
	onCancel,
	stopPending = false,
	writerName,
}: {
	ref: RefObject<ComposerHandle | null>;
	draft: Store<string>;
	moves: BoxMoves;
	onMovesChange: (moves: BoxMoves) => void;
	isGenerating: boolean;
	canWrite: boolean;
	atLatest: Store<boolean>;
	controlSelectors?: ReactNode;
	onSubmit: (event: FormEvent) => void;
	onCancel?: () => void;
	stopPending?: boolean;
	writerName?: string;
}) {
	const editorRef = useRef<ProseEditorHandle>(null);
	const formRef = useRef<HTMLFormElement>(null);
	const [focused, setFocused] = useState(false);
	const pendingReveal = useRef<((editor: ProseEditorHandle) => void) | null>(null);
	const revealEditor = (action: (editor: ProseEditorHandle) => void) => {
		const editor = editorRef.current;
		if (editor === null) return;
		if (formRef.current?.closest("[inert]") === null) action(editor);
		else {
			pendingReveal.current = action;
			setFocused(true);
		}
	};
	useLayoutEffect(() => {
		const action = pendingReveal.current;
		const editor = editorRef.current;
		if (action === null || editor === null || formRef.current?.closest("[inert]") !== null) return;
		pendingReveal.current = null;
		action(editor);
	});
	useImperativeHandle(ref, () => ({ insertReference: (name, hash) => revealEditor((editor) => editor.insertReference(name, hash)) }), []);
	// @approved
	// Disabling or swapping the focused control drops focus without a blur event, so read focus again when they change.
	useEffect(() => setFocused(formRef.current?.contains(document.activeElement) ?? false), [isGenerating, canWrite, stopPending]);
	// The story keeps clear of the composer however tall its draft grows; a receded composer keeps its height, so receding moves nothing.
	useLayoutEffect(() => {
		const form = formRef.current;
		const stage = form?.closest<HTMLElement>(".story-stage");
		if (!form || !stage) return;
		const observer = new ResizeObserver(() => stage.style.setProperty("--composer-height", `${form.offsetHeight}px`));
		observer.observe(form);
		return () => observer.disconnect();
	}, []);
	const value = useSyncExternalStore(draft.subscribe, draft.get);
	const isReceded = !useSyncExternalStore(atLatest.subscribe, atLatest.get) && !focused && !isGenerating;

	return (
		<>
			<button
				className="composer-pill"
				type="button"
				data-visible={isReceded}
				tabIndex={isReceded ? 0 : -1}
				aria-hidden={!isReceded}
				onClick={() => revealEditor((editor) => editor.focus())}
			>
				<PenLine aria-hidden="true" />
				Write
				{writerName !== undefined && <small className="max-sm:sr-only">as {writerName}</small>}
			</button>
			<form
				ref={formRef}
				className="composer"
				data-disabled={!canWrite}
				data-receded={isReceded}
				inert={isReceded}
				onSubmit={onSubmit}
				onFocus={() => setFocused(true)}
				onBlur={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget)) {
						setFocused(false);
					}
				}}
			>
				{controlSelectors !== undefined && <div className="composer-controls-row">{controlSelectors}</div>}
				<MoveChips moves={moves} onChange={onMovesChange} disabled={!canWrite} />
				<ProseEditor
					ref={editorRef}
					value={value}
					onChange={draft.set}
					ariaLabel="Message draft"
					placeholder={writerName !== undefined ? `What does ${writerName} do next?` : "Write the next part of the story…"}
					disabled={!canWrite}
				/>
				{isGenerating ? (
					<button className="send-button" type="button" onClick={onCancel} disabled={stopPending} aria-label="Stop Generation">
						<Square aria-hidden="true" />
					</button>
				) : (
					<button className="send-button" type="submit" disabled={!canWrite} aria-label="Generate Variant">
						<Send aria-hidden="true" />
					</button>
				)}
			</form>
		</>
	);
}
