import { createContext, useEffect, useState, useSyncExternalStore } from "react";
import { modelSelectionClient } from "./model-selection-client";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "./lib/eden";
import { requestData } from "./lib/request-outcome";
import { requestOutcome } from "./lib/request-route-outcome";
import {
	illustrationsResponse,
	galleryResponse,
	paintingCommandResponse,
	type PaintingCommand,
	type IllustrationsRead,
	type ReferenceSet,
} from "../shared/contract/painting";
import { followsChanges } from "./server-changes";

export const illustrationsKey = (conversationId: number | null) => ["illustrations", conversationId] as const;
export const useIllustrations = (conversationId: number | null, variantId?: number) =>
	useQuery({
		queryKey: illustrationsKey(conversationId),
		enabled: conversationId !== null,
		meta: followsChanges,
		refetchOnMount: variantId === undefined,
		select: (read: IllustrationsRead) =>
			variantId === undefined ? read : { ...read, paintings: read.paintings.filter((painting) => painting.variantId === variantId) },
		queryFn: () => {
			if (conversationId === null) throw new Error("No Chat selected.");
			return requestData(api.api.conversations({ id: conversationId }).illustrations.get(), illustrationsResponse[200]);
		},
	});
export const useGallery = (conversationId: number) =>
	useQuery({
		queryKey: ["gallery", conversationId],
		meta: followsChanges,
		queryFn: () => requestData(api.api.conversations({ id: conversationId }).gallery.get(), galleryResponse[200]),
	});

const commandPainting = (conversationId: number, command: PaintingCommand) =>
	requestOutcome(api.api.conversations({ id: conversationId }).illustrations.commands.post(command), paintingCommandResponse);

export function usePaintingCommand(conversationId: number) {
	const client = useQueryClient();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const submit = async (command: PaintingCommand) => {
		setPending(true);
		setError(null);
		try {
			const result = await commandPainting(conversationId, command);
			if (result.outcome === "available") await client.invalidateQueries({ queryKey: illustrationsKey(conversationId) });
			else
				setError(
					result.outcome === "invalid" || result.outcome === "unusable" ? result.reason : "The painting could not be updated. Try again.",
				);
			return result.outcome === "available";
		} finally {
			setPending(false);
		}
	};
	return { submit, pending, error };
}

export type PaintTarget = { variantId: number; brief: string; ask: string; requestId: string };

type ReferenceSaves = {
	pending: ReadonlyMap<string, string>;
	locked: boolean;
	timer?: ReturnType<typeof setTimeout>;
	saving: Promise<string | null>;
	listeners: Set<() => void>;
};
const referenceSaves = new Map<number, ReferenceSaves>();
const savesOf = (conversationId: number) => {
	const saves: ReferenceSaves = referenceSaves.get(conversationId) ?? {
		pending: new Map(),
		locked: false,
		saving: Promise.resolve(null),
		listeners: new Set(),
	};
	referenceSaves.set(conversationId, saves);
	return saves;
};
const notify = (saves: ReferenceSaves) => {
	for (const listener of saves.listeners) listener();
};
/** Runs one action that changes the selected set; any other started meanwhile is refused. */
const exclusively = async (conversationId: number, action: () => Promise<boolean>) => {
	const saves = savesOf(conversationId);
	if (saves.locked) return false;
	saves.locked = true;
	notify(saves);
	try {
		return await action();
	} finally {
		saves.locked = false;
		notify(saves);
	}
};
const setPending = (saves: ReferenceSaves, id: string, references: string | undefined) => {
	const pending = new Map(saves.pending);
	if (references === undefined) pending.delete(id);
	else pending.set(id, references);
	saves.pending = pending;
	notify(saves);
};

const flushReferences = (client: QueryClient, conversationId: number): Promise<string | null> => {
	const saves = savesOf(conversationId);
	clearTimeout(saves.timer);
	saves.saving = saves.saving.then(async () => {
		for (let next = saves.pending.entries().next(); !next.done; next = saves.pending.entries().next()) {
			const [id, references] = next.value;
			const result = await commandPainting(conversationId, { type: "save-reference-set", id, references });
			if (result.outcome !== "available")
				return result.outcome === "invalid" || result.outcome === "unusable" ? result.reason : "The References could not be saved.";
			client.setQueryData<IllustrationsRead>(
				illustrationsKey(conversationId),
				(read) => read && { ...read, referenceSets: read.referenceSets.map((set) => (set.id === id ? { ...set, references } : set)) },
			);
			if (saves.pending.get(id) === references) setPending(saves, id, undefined);
			await client.invalidateQueries({ queryKey: illustrationsKey(conversationId) });
		}
		return null;
	});
	return saves.saving;
};

export function useReferenceDraft(conversationId: number, selected: ReferenceSet | undefined) {
	const client = useQueryClient();
	const saves = savesOf(conversationId);
	const subscribe = (listener: () => void) => {
		saves.listeners.add(listener);
		return () => {
			saves.listeners.delete(listener);
		};
	};
	const pending = useSyncExternalStore(subscribe, () => saves.pending);
	const locked = useSyncExternalStore(subscribe, () => saves.locked);
	const [error, setError] = useState<string | null>(null);
	const flush = async () => {
		const failure = await flushReferences(client, conversationId);
		setError(failure);
		return failure === null;
	};
	useEffect(() => () => void flushReferences(client, conversationId), [client, conversationId]);
	return {
		references: (selected && pending.get(selected.id)) ?? selected?.references ?? "",
		error,
		locked,
		edit: (references: string) => {
			if (selected === undefined || saves.locked) return;
			setError(null);
			setPending(saves, selected.id, references);
			clearTimeout(saves.timer);
			saves.timer = setTimeout(() => void flush(), 600);
		},
		flush,
		exclusively: (action: () => Promise<boolean>) => exclusively(conversationId, action),
	};
}

export function useAdoptReferences(conversationId: number) {
	const client = useQueryClient();
	const { submit, error } = usePaintingCommand(conversationId);
	const [saveError, setSaveError] = useState<string | null>(null);
	const adopt = async (name: string, references: string) => {
		return exclusively(conversationId, async () => {
			if (!references.trim()) return true;
			const failure = await flushReferences(client, conversationId);
			setSaveError(failure);
			if (failure !== null || !(await submit({ type: "adopt-reference-set", name, references }))) return false;
			const read = client.getQueryData<IllustrationsRead>(illustrationsKey(conversationId));
			if (read?.referenceSets.find(({ id }) => id === read.referenceSetId)?.references === references) return true;
			setSaveError("The References could not be loaded. Try again.");
			return false;
		});
	};
	return { adopt, error: saveError ?? error };
}

const imageModelClient = modelSelectionClient("image-model");
export function useImageModel() {
	const client = useQueryClient();
	const read = useQuery({ queryKey: ["image-model"], meta: followsChanges, queryFn: imageModelClient.load });
	const [error, setError] = useState<string | null>(null);
	const select = async (profileId: number, model: string) => {
		if (read.data === undefined) return;
		setError(null);
		const result = await imageModelClient.save({ type: "apply", expectedRevision: read.data.revision, profileId, model });
		if (result.outcome === "available") client.setQueryData(["image-model"], result.value.settings);
		else if (result.outcome === "conflict") {
			client.setQueryData(["image-model"], result.current);
			setError("The Image Model changed elsewhere. Choose again.");
		} else setError(result.outcome === "invalid" || result.outcome === "unusable" ? result.reason : "The Image Model could not be saved.");
	};
	return { selected: read.data, select, error };
}

export const IllustrationActionsContext = createContext<{
	addToComposer: ((name: string, hash: string) => void) | null;
	editBrief: ((variantId: number, brief: string, ask: string, adopt: () => Promise<boolean>) => void) | null;
	editBriefDisabledReason: string | undefined;
} | null>(null);
