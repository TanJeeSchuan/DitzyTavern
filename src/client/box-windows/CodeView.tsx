import { syntaxHighlighting } from "@codemirror/language";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import { useEffect, useRef } from "react";
import type { languages } from "./code-languages";

export type CodeLanguage = keyof typeof languages | "text";

// @approved
//  Code the agent wrote or read, highlighted and read-only. Guest code is only
// ever this editor's text, never markup in the page; the highlighter's token
// classes take the app's theme colours from the stylesheet.
export function CodeView({ text, language, label }: { text: string; language: CodeLanguage; label: string }) {
	const host = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (host.current === null) return;
		const view = new EditorView({
			parent: host.current,
			state: EditorState.create({
				doc: text,
				extensions: [
					EditorState.readOnly.of(true),
					EditorView.editable.of(false),
					EditorView.lineWrapping,
					lineNumbers(),
					syntaxHighlighting(classHighlighter),
					EditorView.contentAttributes.of({ "aria-label": label }),
				],
			}),
		});
		// The Box SDK loads before the Chat. Only an open code view needs a
		// parser, and the text stays readable even if its chunk never arrives.
		if (language !== "text")
			void import("./code-languages").then(
				({ languages }) => {
					if (view.dom.parentNode) view.dispatch({ effects: StateEffect.appendConfig.of(languages[language]) });
				},
				() => undefined,
			);
		return () => view.destroy();
	}, [text, language, label]);
	return <div ref={host} className="create-box-code" />;
}
