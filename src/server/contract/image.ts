import { presentDomainError } from "./domain-error";
import type { Database } from "bun:sqlite";
import { Elysia, status } from "elysia";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readImage, readThumbnail, uploadImage } from "../image";
import { imageParams, imageUploadBody, imageUploadResponse } from "../../shared/contract/image";
import { invalidOutcome, notFoundOutcome } from "../../shared/contract/outcomes";

const uploadResponse = { 200: imageUploadResponse, 422: invalidOutcome };

const imageRead = { params: imageParams, response: { 404: notFoundOutcome } };
const answerImage = (image: { bytes: Uint8Array; media_type: string } | undefined) =>
	image === undefined
		? status(404, { outcome: "not-found" as const })
		: new Response(new Uint8Array(image.bytes), {
				headers: { "content-type": image.media_type, "cache-control": "public, max-age=31536000, immutable" },
			});

export const createImageRoutes = (database: Database) =>
	new Elysia({ tags: ["Images"] })
		.post(
			"/api/images",
			async ({ body }) => {
				try {
					return await uploadImage(database, Buffer.from(body.data, "base64"));
				} catch (error) {
					return presentDomainError(error, uploadResponse);
				}
			},
			{ body: imageUploadBody, response: uploadResponse },
		)
		.get("/api/images/:hash", ({ params }) => answerImage(readImage(drizzle(database), params.hash)), imageRead)
		.get("/api/images/:hash/thumbnail", async ({ params }) => answerImage(await readThumbnail(drizzle(database), params.hash)), imageRead);
