import { expect, test } from "bun:test";
import { blankConnectionProfileDraft } from "../../shared/contract/connection-settings";
import { formatImageReference } from "../../shared/image-reference";
import { pngFixture, jpegFixture } from "../image/image-fixtures";
import { paintImage } from "./painting";

test("painting sends anchors, ordered reference Images and the chosen shape to OpenRouter", async () => {
	const map = pngFixture();
	const coat = jpegFixture();
	const pictures = new Map([
		["a".repeat(64), { bytes: map, mediaType: "image/png" }],
		["b".repeat(64), { bytes: coat, mediaType: "image/jpeg" }],
	]);
	const result = await paintImage({
		profile: { ...blankConnectionProfileDraft, apiFormat: "images", adapter: "openrouter", requestUrl: "https://example.com/api/v1/" },
		modelId: "test/painter",
		secrets: { credential: "secret", headers: { "X-Custom": "yes" } },
		brief: `Paint ${formatImageReference("coat", "b".repeat(64))} beside ${formatImageReference("map", "a".repeat(64))} and ${formatImageReference("coat again", "b".repeat(64))}.`,
		aspectRatio: "3:4",
		loadImage: (hash) => pictures.get(hash),
		fetch: async (url, init) => {
			expect(String(url)).toBe("https://example.com/api/v1/images");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
			expect(new Headers(init?.headers).get("x-custom")).toBe("yes");
			expect(init?.redirect).toBe("error");
			expect(JSON.parse(String(init?.body))).toEqual({
				model: "test/painter",
				prompt: "Paint [Image: coat] beside [Image: map] and [Image: coat again].",
				n: 1,
				aspect_ratio: "3:4",
				input_references: [
					{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${coat.toString("base64")}` } },
					{ type: "image_url", image_url: { url: `data:image/png;base64,${map.toString("base64")}` } },
				],
			});
			return Response.json({ data: [{ b64_json: map.toString("base64") }] });
		},
	});
	expect(Buffer.from(result)).toEqual(map);
});

test.each(["without references", "with references"])("OpenAI-compatible painting sends aspect_ratio %s", async (scenario) => {
	const reference = scenario === "with references";
	const picture = pngFixture();
	await paintImage({
		profile: { ...blankConnectionProfileDraft, apiFormat: "images", requestUrl: "https://example.com/v1/" },
		modelId: "painter",
		secrets: null,
		brief: reference ? `Paint ${formatImageReference("map", "a".repeat(64))}` : "Paint a map",
		aspectRatio: "16:9",
		loadImage: () => ({ bytes: picture, mediaType: "image/png" }),
		fetch: async (url, init) => {
			expect(String(url)).toBe(`https://example.com/v1/images/${reference ? "edits" : "generations"}`);
			if (reference) {
				const form = await new Request(String(url), init).formData();
				expect(form.get("aspect_ratio")).toBe("16:9");
				expect(form.get("prompt")).toBe("Paint [Image: map]");
				const image = form.get("image");
				if (!(image instanceof Blob)) throw new Error("Missing reference Image");
				expect(Buffer.from(await image.arrayBuffer())).toEqual(picture);
				expect(form.has("size")).toBe(false);
			} else expect(JSON.parse(String(init?.body))).toEqual({ model: "painter", prompt: "Paint a map", n: 1, aspect_ratio: "16:9" });
			return Response.json({ data: [{ b64_json: picture.toString("base64") }] });
		},
	});
});

test("OpenAI-compatible reference edits send named multipart parts for single and multiple Images", async () => {
	const map = pngFixture();
	const coat = jpegFixture();
	const pictures = new Map([
		["a".repeat(64), { bytes: map, mediaType: "image/png" }],
		["b".repeat(64), { bytes: coat, mediaType: "image/jpeg" }],
	]);
	const paint = (brief: string, inspect: (raw: string, form: FormData) => Promise<void>) =>
		paintImage({
			profile: { ...blankConnectionProfileDraft, apiFormat: "images", requestUrl: "https://example.com/v1/" },
			modelId: "painter",
			secrets: null,
			brief,
			aspectRatio: "16:9",
			loadImage: (hash) => pictures.get(hash),
			fetch: async (url, init) => {
				expect(String(url)).toBe("https://example.com/v1/images/edits");
				const request = new Request(String(url), init);
				await inspect(await request.clone().text(), await request.formData());
				return Response.json({ data: [{ b64_json: map.toString("base64") }] });
			},
		});
	await paint(`Paint ${formatImageReference("map", "a".repeat(64))}`, async (raw, form) => {
		expect(raw).toContain('name="image"; filename="image-1.png"');
		expect(raw).not.toContain('filename=""');
		const image = form.get("image");
		if (!(image instanceof Blob)) throw new Error("Missing reference Image");
		expect(image.type).toBe("image/png");
		expect(Buffer.from(await image.arrayBuffer())).toEqual(map);
	});
	await paint(
		`Paint ${formatImageReference("coat", "b".repeat(64))} beside ${formatImageReference("map", "a".repeat(64))}`,
		async (raw, form) => {
			expect(raw).toContain('name="image[]"; filename="image-1.jpg"');
			expect(raw).toContain('name="image[]"; filename="image-2.png"');
			expect(raw).not.toContain('filename=""');
			const images = form.getAll("image[]");
			expect(images).toHaveLength(2);
			expect(
				await Promise.all(
					images.map(async (entry) => (entry instanceof Blob ? { type: entry.type, bytes: Buffer.from(await entry.arrayBuffer()) } : null)),
				),
			).toEqual([
				{ type: "image/jpeg", bytes: coat },
				{ type: "image/png", bytes: map },
			]);
		},
	);
});

test.each(["openrouter", "openai-compatible"] as const)("%s reports the status of an empty binary-labelled HTTP reply", async (adapter) => {
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			new Response(null, {
				status: 503,
				headers: { "content-type": "application/octet-stream", "content-length": "0" },
			}),
	});
	await expect(
		paintImage({
			profile: { ...blankConnectionProfileDraft, apiFormat: "images", adapter, requestUrl: new URL("/v1/?version=503", server.url).href },
			modelId: "painter",
			secrets: null,
			brief: "A map",
			aspectRatio: "1:1",
			loadImage: () => undefined,
		}),
	).rejects.toThrow("HTTP 503");
});

test.each(["openrouter", "openai-compatible"] as const)("%s redacts a URL query value from provider failures", async (adapter) => {
	const code = "illustration-code x/y";
	const encoded = encodeURIComponent(code);
	await expect(
		paintImage({
			profile: { ...blankConnectionProfileDraft, apiFormat: "images", adapter, requestUrl: `https://example.com/images?access=${encoded}` },
			modelId: "painter",
			secrets: null,
			brief: "A map",
			aspectRatio: "1:1",
			loadImage: () => undefined,
			fetch: async () => new Response(`Rejected ${code} and ${encoded}.`, { status: 403 }),
		}),
	).rejects.toThrow("Rejected [REDACTED] and [REDACTED].");
});

test.each(["openrouter", "openai-compatible"] as const)(
	"%s redacts a query credential as spelled in the URL and leaves short query values in the message",
	async (adapter) => {
		await expect(
			paintImage({
				profile: {
					...blankConnectionProfileDraft,
					apiFormat: "images",
					adapter,
					requestUrl: "https://example.com/images?access=illustration-code%2fxyz9&version=1",
				},
				modelId: "painter",
				secrets: null,
				brief: "A map",
				aspectRatio: "1:1",
				loadImage: () => undefined,
				fetch: async () =>
					new Response("Rejected illustration-code%2fxyz9: maximum of 1 image allowed, the request sent 10.", { status: 403 }),
			}),
		).rejects.toThrow(/^Rejected \[REDACTED\]: maximum of 1 image allowed, the request sent 10\.$/);
	},
);

test.each(["openrouter", "openai-compatible"] as const)(
	"%s reports HTTP status when a short custom header collides with provider details",
	async (adapter) => {
		const paint = (response: Response) =>
			paintImage({
				profile: { ...blankConnectionProfileDraft, apiFormat: "images", adapter, requestUrl: "https://example.com/images" },
				modelId: "painter",
				secrets: { credential: "abc", headers: { "X-Api-Version": "1", "X-Flag": "true", "X-Pin": "9876", "X-Custom": "custom-secret" } },
				brief: "A map",
				aspectRatio: "1:1",
				loadImage: () => undefined,
				fetch: async () => response,
			});
		for (const failure of [
			new Response("Maximum of 1 image allowed, the request sent 10.", { status: 403 }),
			new Response("Wrong PIN: 9876.", { status: 403 }),
			Response.json({ error: { message: "Invalid model", strict: true } }, { status: 403 }),
		]) {
			await expect(paint(failure)).rejects.toThrow(
				/^The provider request failed with HTTP 403\. Response omitted to protect a custom header\.$/,
			);
		}
		await expect(paint(new Response("Invalid abc and custom-secret.", { status: 403 }))).rejects.toThrow(
			"Invalid [REDACTED] and [REDACTED].",
		);
	},
);
