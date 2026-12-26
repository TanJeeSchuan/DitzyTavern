import { Switch } from "@/components/ui/switch";
import { ChevronDown, ChevronUp, Copy, GripVertical, Pencil, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useSortable } from "@dnd-kit/react/sortable";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { validateMacroText } from "../../../shared/prompt-macro-engine";
import {
	isBoxSlot,
	isAuthoredTextSlot,
	isSingleUseReference,
	type PromptAuthoredTextReference,
	type PromptOutgoingRole,
	type ResolvedPromptPresetSlot,
} from "../../../shared/contract/prompt-preset";
import { boxIdOf, boxMetadata, isBoxReference } from "../../../shared/contract/box";
import {
	duplicatePromptPresetBlock,
	movePromptPresetBlock,
	removePromptPresetBlock,
	type PromptPresetOperationOutcome,
} from "../../prompt-preset-library";
import { outgoingRoleLabels, isPromptOutgoingRole, promptPresetSelectClass, slotTitle } from "../../prompt-preset-presentation";
import { draftIsDirty, type BlockDraft } from "../../prompt-preset-editor-state";
import { AppSelect } from "@/components/ui/select";

const nameInputClass = "field-input font-normal";
const textInputClass = "field-input min-h-56 max-h-[55vh] resize-y overflow-y-auto leading-relaxed [field-sizing:content]";

const unknownMacrosOf = (text: string, label: string): string[] => {
	const warnings = validateMacroText(text, label);
	return [...new Set(warnings.map((warning) => warning.macro))];
};

// @approved
//  One typed preset select: the canonical guard decides which vocabulary entries
// are offered and which change values are accepted, so no caller hand-rolls its own
// narrowing and every select renders with the shared styling.
const OutgoingRoleSelect = ({
	id,
	value,
	disabled,
	onChange,
}: {
	id: string;
	value: PromptOutgoingRole;
	disabled: boolean;
	onChange: (role: PromptOutgoingRole) => void;
}) => (
	<AppSelect
		id={id}
		className={promptPresetSelectClass}
		value={value}
		options={Object.entries(outgoingRoleLabels).map(([value, label]) => ({ value, label }))}
		disabled={disabled}
		onValueChange={(role) => {
			if (isPromptOutgoingRole(role)) onChange(role);
		}}
	/>
);

type ReferenceSlot = Exclude<ResolvedPromptPresetSlot, { reference: "instruction" }>;
interface ReferenceBlockCopy {
	description: string;
	source: string;
}

const referenceBlockCopy = (slot: ReferenceSlot, title: string): ReferenceBlockCopy => {
	if (slot.reference === "history") {
		return {
			description: "Uses Messages from the selected narrative path.",
			source: "This Chat",
		};
	}
	if (slot.reference === "cast-appearance")
		return { description: "Uses the Appearance of Cast members in the scene, only when writing a Brief.", source: "This Chat’s Cast" };
	if (slot.reference === "lore") {
		return {
			description: "Uses Lore Entries admitted when a Generation is assembled.",
			source: "Attached lorebooks",
		};
	}
	if ("sourceName" in slot)
		return slot.sourceName === null
			? { description: `No participant is assigned to the ${title}.`, source: "No participant assigned" }
			: { description: `Uses the ${title} from ${slot.sourceName}.`, source: slot.sourceName };
	if (!isBoxReference(slot.reference))
		return { description: `The ${title} Box is not loaded, so this block sends nothing.`, source: "No Box loaded" };
	return (
		boxMetadata(boxIdOf(slot.reference)).block ?? {
			description: `Uses the ${title} Box when it is enabled in this Chat.`,
			source: "This Chat",
		}
	);
};

type TextSlot = Extract<ResolvedPromptPresetSlot, { reference: PromptAuthoredTextReference }>;
type TextFields = { name?: string; content: string; role: PromptOutgoingRole };

// @approved
//  The editor for a block whose text the preset owns: an authored instruction's
//  name and text, or a Box block's instructions, which render before a marker
//  for the Box's own content and reset to the Box's default.
const TextFieldEditor = ({
	slot,
	title,
	draft,
	disabled,
	onChange,
}: {
	slot: TextSlot;
	title: string;
	draft: BlockDraft | undefined;
	disabled: boolean;
	onChange: (fields: TextFields) => void;
}) => {
	const box = isBoxReference(slot.reference) ? boxMetadata(boxIdOf(slot.reference)) : null;
	const fields: TextFields =
		draft?.kind === "content"
			? { name: draft.name, content: draft.content, role: draft.role }
			: { name: "name" in slot ? slot.name : undefined, content: slot.content, role: slot.role };
	const warnings = unknownMacrosOf(fields.content, title);
	return (
		<div className="flex flex-col gap-3">
			{slot.reference === "instruction" && (
				<label className="flex flex-col gap-1 text-xs text-muted-foreground">
					<span>Name</span>
					<input
						type="text"
						className={nameInputClass}
						value={fields.name ?? ""}
						disabled={disabled}
						onChange={(event) => onChange({ ...fields, name: event.target.value })}
					/>
				</label>
			)}
			<label className="flex flex-col gap-1 text-xs text-muted-foreground">
				<span>
					{slot.reference === "brief-instruction"
						? "Brief instruction text"
						: slot.reference === "instruction"
							? "Instruction text"
							: "Instructions"}
				</span>
				<textarea
					className={textInputClass}
					rows={8}
					spellCheck={false}
					value={fields.content}
					disabled={disabled}
					placeholder={slot.reference === "instruction" ? "Write the reusable instruction…" : "No instructions"}
					onChange={(event) => onChange({ ...fields, content: event.target.value })}
				/>
			</label>
			{box !== null && (
				<p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
					{box.label} content goes here
				</p>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<label className="text-xs text-muted-foreground" htmlFor={`slot-role-${slot.id}`}>
					Sent as
				</label>
				<OutgoingRoleSelect
					id={`slot-role-${slot.id}`}
					value={fields.role}
					disabled={disabled}
					onChange={(role) => onChange({ ...fields, role })}
				/>
				{box !== null && (
					<Button
						variant="outline"
						size="sm"
						className="ml-auto"
						disabled={disabled || fields.content === box.instructions}
						onClick={() => onChange({ ...fields, content: box.instructions })}
					>
						Reset to {box.label} default
					</Button>
				)}
			</div>
			{warnings.length > 0 && (
				<ul className="text-xs text-muted-foreground" role="note">
					{warnings.map((macro) => (
						<li key={macro}>Unknown macro {macro} stays literal.</li>
					))}
				</ul>
			)}
		</div>
	);
};

// @approved
//  The draft and operation callbacks a recipe row forwards to its owner; the
// editor section and the row share the contract so they cannot drift.
export interface RecipeOperationHandlers {
	onDraftChange: (blockId: number, draft: BlockDraft) => void;
	onEnabledChange: (blockId: number, enabled: boolean) => void;
	onDraftCancel: (blockId: number) => void;
	onOperation: (run: () => Promise<PromptPresetOperationOutcome>) => Promise<void>;
}

// @approved
//  One recipe row: the ordered slot header, immediate ordering and drafted toggle
// controls, and a focused modal editor. The draft it shows belongs
// to the occurrence it addresses, so no operation here infers identity from a
// reference.
export function PromptPresetRecipeRow({
	presetId,
	slot,
	index,
	slotCount,
	historyIndex,
	draft,
	pending,
	editingDisabled,
	autoOpenEditor,
	onAutoOpenEditorHandled,
	onDraftChange,
	onEnabledChange,
	onDraftCancel,
	onOperation,
}: {
	presetId: number;
	slot: ResolvedPromptPresetSlot;
	index: number;
	slotCount: number;
	historyIndex: number;
	draft: BlockDraft | undefined;
	pending: boolean;
	editingDisabled: boolean;
	autoOpenEditor: boolean;
	onAutoOpenEditorHandled: () => void;
} & RecipeOperationHandlers) {
	const [editing, setEditing] = useState(false);
	const [confirmingRemove, setConfirmingRemove] = useState(false);
	useEffect(() => {
		if (!autoOpenEditor) return;
		setConfirmingRemove(false);
		setEditing(true);
		onAutoOpenEditorHandled();
	}, [autoOpenEditor, onAutoOpenEditorHandled]);
	const { ref, handleRef, isDragging, isDropTarget } = useSortable({
		id: slot.id,
		index,
		group: presetId,
		disabled: pending,
	});
	const title = slotTitle(
		slot.reference === "instruction" && draft?.kind === "content" ? { ...slot, name: draft.name ?? slot.name } : slot,
	);
	const referenceCopy = isAuthoredTextSlot(slot) && !isBoxSlot(slot) ? null : referenceBlockCopy(slot, title);
	const roleDraft = draft?.kind === "role" ? draft : null;
	const dirty = draft !== undefined && draftIsDirty(slot, draft);
	const enabled = draft?.enabled ?? slot.enabled;
	// @approved
	//  Lore and Box items are rebuilt for every Generation, so above history they can change the prefix the provider cached.
	const breaksCache = enabled && index < historyIndex && (slot.reference === "lore" || isBoxReference(slot.reference));
	const closeAndDiscard = (): void => {
		onDraftCancel(slot.id);
		setEditing(false);
	};
	return (
		<li
			ref={ref}
			className={`relative py-2.5 pointer-coarse:py-0 transition-[background-color,box-shadow] motion-reduce:transition-none${
				isDragging ? " z-10 bg-background shadow-lg ring-1 ring-border" : isDropTarget ? " bg-muted/60" : ""
			}`}
		>
			<div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
				<div className="flex min-w-0 items-center gap-1 pointer-coarse:self-stretch">
					<button
						ref={handleRef}
						type="button"
						disabled={pending}
						className={[
							"grid size-7 pointer-coarse:h-auto pointer-coarse:w-11 pointer-coarse:self-stretch shrink-0 cursor-grab touch-none place-items-center rounded-md text-muted-foreground outline-none",
							"hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 active:cursor-grabbing",
						].join(" ")}
						aria-label={`Reorder ${title}`}
					>
						<GripVertical aria-hidden="true" className="size-4" />
					</button>
					<h3 className={`min-w-0 truncate font-medium leading-5${enabled ? "" : " text-muted-foreground"}`}>{title}</h3>
					{dirty && <span className="text-xs text-muted-foreground">Unsaved</span>}
					{breaksCache && <span className="shrink-0 text-xs text-muted-foreground">Breaks cache</span>}
				</div>
				<div className="flex items-center gap-1">
					<Button
						variant="ghost"
						size="icon-sm"
						className="border-0 text-muted-foreground"
						disabled={editingDisabled}
						title={`Edit ${title}`}
						aria-label={`Edit ${title}`}
						aria-haspopup="dialog"
						onClick={() => {
							setConfirmingRemove(false);
							setEditing(true);
						}}
					>
						<Pencil aria-hidden="true" />
					</Button>
					<Switch
						checked={enabled}
						aria-label={`${enabled ? "Disable" : "Enable"} ${title}`}
						disabled={pending}
						onCheckedChange={(next) => onEnabledChange(slot.id, next)}
					/>
				</div>
			</div>
			<Dialog open={editing} onOpenChange={setEditing}>
				<DialogContent className="max-h-[90vh] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-2xl">
					<DialogHeader>
						{referenceCopy === null ? (
							<>
								<DialogTitle>{slot.reference === "brief-instruction" ? "Brief instruction" : "Edit prompt block"}</DialogTitle>
								<DialogDescription>
									{slot.reference === "brief-instruction" ? "Sent only when writing a Brief. " : ""}Choose Save in the panel footer to apply
									these edits.
								</DialogDescription>
							</>
						) : (
							<>
								<p className="text-xs font-medium text-muted-foreground">Reference block</p>
								<DialogTitle>{title}</DialogTitle>
								<DialogDescription>{referenceCopy.description}</DialogDescription>
							</>
						)}
					</DialogHeader>
					<div className="min-h-0 overflow-y-auto pr-1">
						{isAuthoredTextSlot(slot) ? (
							<div className="flex flex-col gap-5">
								{isBoxSlot(slot) && (
									<dl>
										<dt className="text-xs text-muted-foreground">Source</dt>
										<dd className="mt-1 text-sm font-medium">{referenceCopy?.source}</dd>
									</dl>
								)}
								<TextFieldEditor
									slot={slot}
									title={title}
									draft={draft}
									disabled={editingDisabled}
									onChange={(fields) => onDraftChange(slot.id, { kind: "content", ...fields })}
								/>
							</div>
						) : (
							<div className="flex flex-col gap-5">
								<dl>
									<dt className="text-xs text-muted-foreground">Source</dt>
									<dd className="mt-1 text-sm font-medium">{referenceCopy?.source}</dd>
								</dl>
								{slot.reference !== "history" && (
									<div className="flex flex-wrap items-center gap-2">
										<label className="text-xs text-muted-foreground" htmlFor={`slot-role-${slot.id}`}>
											Sent as
										</label>
										<OutgoingRoleSelect
											id={`slot-role-${slot.id}`}
											value={roleDraft?.role ?? slot.role}
											disabled={pending}
											onChange={(role) => onDraftChange(slot.id, { kind: "role", role })}
										/>
									</div>
								)}
							</div>
						)}
						{breaksCache && (
							<div
								className="mt-5 flex flex-wrap items-center gap-3 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground"
								role="note"
							>
								<p className="min-w-0 flex-1">
									{title} can change between Sends. Above Chat history, each change makes the provider reprocess the whole history at full
									price.
								</p>
								<Button
									variant="outline"
									size="sm"
									disabled={pending}
									onClick={() => {
										setEditing(false);
										void onOperation(() => movePromptPresetBlock(presetId, slot.id, historyIndex + 1));
									}}
								>
									Move below Chat history
								</Button>
							</div>
						)}
					</div>
					<div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
						<div className="flex items-center gap-0.5" role="group" aria-label={`${title} structure actions`}>
							{confirmingRemove ? (
								<>
									<span className="mr-1 text-xs text-muted-foreground">Delete block?</span>
									<Button
										title="Keep block"
										variant="ghost"
										size="icon-sm"
										disabled={pending}
										aria-label="Keep block"
										onClick={() => setConfirmingRemove(false)}
									>
										<X aria-hidden="true" />
									</Button>
									<Button
										title="Confirm delete"
										variant="destructive"
										size="icon-sm"
										disabled={pending}
										aria-label={`Delete ${title}`}
										onClick={() => {
											setEditing(false);
											void onOperation(() => removePromptPresetBlock(presetId, slot.id));
										}}
									>
										<Trash2 aria-hidden="true" />
									</Button>
								</>
							) : (
								<>
									<Button
										title="Move up"
										variant="ghost"
										size="icon-sm"
										disabled={pending || index === 0}
										aria-label={`Move ${title} up`}
										onClick={() => void onOperation(() => movePromptPresetBlock(presetId, slot.id, index))}
									>
										<ChevronUp aria-hidden="true" />
									</Button>
									<Button
										title="Move down"
										variant="ghost"
										size="icon-sm"
										disabled={pending || index === slotCount - 1}
										aria-label={`Move ${title} down`}
										onClick={() => void onOperation(() => movePromptPresetBlock(presetId, slot.id, index + 2))}
									>
										<ChevronDown aria-hidden="true" />
									</Button>
									<Button
										title="Duplicate block"
										variant="ghost"
										size="icon-sm"
										disabled={pending || isSingleUseReference(slot.reference)}
										aria-label={`Duplicate ${title}`}
										onClick={() => void onOperation(() => duplicatePromptPresetBlock(presetId, slot.id))}
									>
										<Copy aria-hidden="true" />
									</Button>
									<Button
										title="Delete block"
										variant="destructive"
										size="icon-sm"
										disabled={pending}
										aria-label={`Delete ${title}`}
										onClick={() => setConfirmingRemove(true)}
									>
										<Trash2 aria-hidden="true" />
									</Button>
								</>
							)}
						</div>
						<div className="ml-auto flex items-center gap-2">
							<Button title="Cancel" variant="ghost" size="icon-sm" disabled={pending} aria-label="Cancel" onClick={closeAndDiscard}>
								<X aria-hidden="true" />
							</Button>
							<Button title="Done" size="sm" disabled={editingDisabled} onClick={() => setEditing(false)}>
								Done
							</Button>
						</div>
					</div>
				</DialogContent>
			</Dialog>
		</li>
	);
}
