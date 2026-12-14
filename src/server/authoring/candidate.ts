import type { Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { authoredDescriptor, authoredFileName, authoringLogEntry, type ScenarioInput } from "../../shared/contract/authoring";
import { replaceFile } from "../box/sandboxed-folder";

/** @approved The files a candidate's write tools set, each with the most bytes one write may hold. Packages, the lock and bundles are only written by the host's build. */
export const AUTHORED_FILES = {
	"descriptor.json": 64 * 1024,
	"logic.js": 512 * 1024,
	"ui.js": 512 * 1024,
	"ui.css": 64 * 1024,
} as const satisfies Record<Static<typeof authoredFileName>, number>;
export type AuthoredFile = keyof typeof AUTHORED_FILES;

/** @approved Where candidates live, outside the plugin folder, so no candidate is ever discovered as a plugin. */
export const defaultAuthoringFolder = (): string => join(process.cwd(), "data", "authoring");

// @approved
//  One authoring session's candidate: a folder the host creates at
// `<root>/<session>/<id>/`, named for the Box id the host chose, so the agent
// names no path and no id. A saved session reopens its own folder. Its writes set one fixed file's content, refused
// past that file's cap before anything is written: the cap is checked on the
// agent's text and again on the exact text written, and `descriptor.json` is
// written compactly with the candidate's id. Writes and checks take turns:
// a check (a scenario or Install) holds the candidate until it ends, so it
// reads, builds and publishes bytes no write can change under it. Work whose
// signal aborted while it waited is dropped when its turn comes. `renew`
// gives the candidate a new id, for Install as a new Box: its folder moves
// to the new name and its descriptor takes the new id, in its turn.
export const createCandidate = async (root: string, saved?: { readonly session: string; readonly id: string }) => {
	const session = saved?.session ?? crypto.randomUUID();
	let id = saved?.id ?? newId();
	let folder = join(root, session, id);
	await mkdir(folder, { recursive: true });
	let queue: Promise<unknown> = Promise.resolve();
	const exclusive = <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		const next = queue.then(() => {
			signal?.throwIfAborted();
			return run();
		});
		queue = next.catch(() => undefined);
		return next;
	};
	const capped = (file: AuthoredFile, text: string) => {
		const bytes = Buffer.byteLength(text);
		if (bytes > AUTHORED_FILES[file])
			throw new Error(`${file} may hold at most ${AUTHORED_FILES[file] / 1024} KiB; this is ${Math.ceil(bytes / 1024)} KiB.`);
		return bytes;
	};
	const write = (file: AuthoredFile, content: string, signal?: AbortSignal) => {
		capped(file, content);
		return exclusive(async () => {
			const text = file === "descriptor.json" ? withId(content, id) : content;
			const bytes = capped(file, text);
			await replaceFile(join(folder, file), text);
			return { written: file, bytes };
		}, signal);
	};
	const files = async () =>
		(
			await Promise.all(
				Object.keys(AUTHORED_FILES).map(async (name) => {
					const file = Bun.file(join(folder, name));
					return (await file.exists()) ? [{ name, content: await file.text() }] : [];
				}),
			)
		).flat();
	const renew = () =>
		exclusive(async () => {
			const next = newId();
			const target = join(root, session, next);
			await rename(folder, target);
			[id, folder] = [next, target];
			const descriptor = Bun.file(join(folder, "descriptor.json"));
			if (await descriptor.exists()) await replaceFile(join(folder, "descriptor.json"), withId(await descriptor.text(), id));
			return id;
		});
	return {
		session,
		get id() {
			return id;
		},
		get folder() {
			return folder;
		},
		write,
		files,
		check: exclusive,
		renew,
	};
};
export const newId = () => `authored-${crypto.randomUUID().slice(0, 8)}`;
/** @approved Every id a candidate takes, and so every versioned Box's id, since only Install makes one. */
export const AUTHORED_ID = /^authored-[0-9a-f]{8}$/;
export type Candidate = Awaited<ReturnType<typeof createCandidate>>;

/** @approved A descriptor's JSON with the candidate's id in place of any the agent wrote. */
export const withId = (content: string, id: string) => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch (error) {
		throw new Error(`descriptor.json is not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!Value.Check(authoredDescriptor, parsed)) throw new Error("descriptor.json must be one JSON object.");
	return JSON.stringify({ ...parsed, id });
};

/** @approved The file whose presence makes a session folder a saved session. */
export const SESSION_META = "meta.json";
export const SESSION_LOG = "log.ndjson";
/** @approved Every scenario a session's log saved whole, oldest first. */
export const loggedScenarios = (log: string): ScenarioInput[] =>
	log.split("\n").flatMap((line) => {
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			return [];
		}
		return Value.Check(authoringLogEntry, entry) && entry.type === "scenario-input" ? [entry.input] : [];
	});
/** @approved Removes every session folder a stopped server left without its meta.json, a session that never finished starting; saved sessions stay. */
export const sweepCandidates = async (root: string) => {
	const folders = await readdir(root).catch(() => []);
	await Promise.all(
		folders
			.filter((folder) => !existsSync(join(root, folder, SESSION_META)))
			.map((folder) => rm(join(root, folder), { recursive: true, force: true })),
	);
};
