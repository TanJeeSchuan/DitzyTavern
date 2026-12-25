import { emptyPromptChannels } from "../../shared/definition";
import { createCharacterLibraryModule } from "../character-library";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openInitializedDatabase } from "../database/database";
import { Elysia } from "elysia";
import { createContract } from ".";
import { contentValidators } from "./content-validators";

let database: Database;
beforeEach(() => {
	database = openInitializedDatabase({ path: ":memory:" });
});
afterEach(() => {
	database.close();
});

const get = (path: string, etag?: string) =>
	createContract(database).handle(new Request(`http://localhost${path}`, { headers: etag === undefined ? {} : { "if-none-match": etag } }));

test("a read answers its own validator with an empty 304, and a changed read with its new bytes", async () => {
	const first = await get("/api/characters");
	const etag = first.headers.get("etag")!;
	expect(first.headers.get("cache-control")).toBe("no-cache");
	const repeated = await get("/api/characters", etag.replace(/^W\//, ""));
	expect(repeated.status).toBe(304);
	expect(await repeated.text()).toBe("");
	createCharacterLibraryModule(database).execute({
		type: "create",
		definition: { name: "Maren", prompt: emptyPromptChannels(), sendAppearanceImages: true, openings: [] },
	});
	const changed = await get("/api/characters", etag);
	expect(changed.status).toBe(200);
	expect(changed.headers.get("etag")).not.toBe(etag);
	expect((await changed.json()).characters).toEqual([expect.objectContaining({ name: "Maren" })]);
});

test("an error answer carries no validator", async () => {
	const missing = await get("/api/conversations/404");
	expect(missing.status).toBe(404);
	expect(missing.headers.get("etag")).toBeNull();
});

test("a validated answer keeps repeated headers apart", async () => {
	const app = new Elysia().use(contentValidators).get("/api/boxes/jar/visit", ({ set }) => {
		Object.assign(set.headers, { "set-cookie": ["a=1; Path=/", "b=2; Path=/"] });
		return { visited: true };
	});
	const answer = await app.handle(new Request("http://localhost/api/boxes/jar/visit"));
	expect(answer.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
	expect(answer.headers.get("etag")).not.toBeNull();
});

test("text answers compress for a client that accepts gzip, while Images and event streams stay as they are", async () => {
	const css = "a{color:red}".repeat(500);
	const app = new Elysia()
		.use(contentValidators)
		.get("/json", () => ({ css }))
		.get("/file", ({ set }) => {
			set.headers.etag = "kept";
			return new Blob([css], { type: "text/css" });
		})
		.get("/image", () => new Response(css, { headers: { "content-type": "image/png" } }))
		.get("/events", () => new Response(css, { headers: { "content-type": "text/event-stream" } }));
	const read = (path: string, encoding = "gzip, br") =>
		app.handle(new Request(`http://localhost${path}`, { headers: { "accept-encoding": encoding } }));
	const unzip = async (response: Response) => new TextDecoder().decode(Bun.gunzipSync(await response.arrayBuffer()));

	const json = await read("/json");
	expect([json.headers.get("content-encoding"), json.headers.get("vary")]).toEqual(["gzip", "accept-encoding"]);
	expect(json.headers.get("etag")).toBe((await read("/json", "identity")).headers.get("etag"));
	expect(JSON.parse(await unzip(json))).toEqual({ css });
	const file = await read("/file");
	expect([file.headers.get("etag"), file.headers.get("content-type")]).toEqual(["kept", expect.stringContaining("text/css")]);
	expect(await unzip(file)).toBe(css);
	for (const plain of [await read("/image"), await read("/events"), await read("/file", "identity")]) {
		expect(plain.headers.get("content-encoding")).toBeNull();
		expect(await plain.text()).toBe(css);
	}
});
