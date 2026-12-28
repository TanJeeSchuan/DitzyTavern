import { provides } from "../../shared/api-formats";
import { createImageModelAdapter } from "./adapter";
import { APICallError, generateImage } from "ai";
import type { ConnectionProfileDraft, ConnectionProfileSecretSnapshot } from "../connection-settings";
import { parseImageReferences, projectImageAnchors } from "../../shared/image-reference";
import { resolveRequestUrl } from "../../shared/connection-url";
import { authenticatedHeaders } from "./authenticated-headers";
import { HEADER_OMITTED, readProviderDiagnostic, redactProviderDiagnostic } from "./diagnostics";
import { formatProviderError, isTextualContentType, providerErrorFields, snapshotProviderError } from "./provider-errors";
import type { ModelFetch } from "./model-fetch";

const imageExtensions = new Map([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/webp", "webp"],
	["image/gif", "gif"],
]);
const isUnnamedBlob = (value: FormDataEntryValue): value is File => typeof value !== "string" && !value.name;

function nameMultipartImages(source: FormData): FormData {
	const result = new FormData();
	let index = 0;
	for (const [key, value] of source.entries()) {
		if (isUnnamedBlob(value)) {
			const mediaType = value.type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
			result.append(key, value, `image-${++index}.${imageExtensions.get(mediaType) ?? "bin"}`);
		} else result.append(key, value);
	}
	return result;
}

export async function paintImage(input: {
	profile: ConnectionProfileDraft;
	modelId: string;
	secrets: ConnectionProfileSecretSnapshot | null;
	brief: string;
	aspectRatio: `${number}:${number}`;
	loadImage: (hash: string) => { bytes: Uint8Array; mediaType: string } | undefined;
	fetch?: ModelFetch;
	signal?: AbortSignal;
}) {
	const { profile, secrets } = input;
	if (!provides(profile.apiFormat, "images") || profile.adapter === "deepseek")
		throw new Error("Choose an Images connection with the OpenRouter or OpenAI-compatible adapter.");
	if (profile.timeoutMs === null || profile.timeoutMs <= 0) throw new Error("An Images connection needs a positive timeout.");
	const references = new Map<string, string>();
	for (const { hash, name } of parseImageReferences(input.brief)) if (!references.has(hash)) references.set(hash, name);
	const images = [...references].map(([hash, name]) => {
		const image = input.loadImage(hash);
		if (image === undefined) throw new Error(`The Image "${name}" is missing.`);
		return `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString("base64")}`;
	});
	const requestUrl = resolveRequestUrl(profile.requestUrl, "images", { adapter: profile.adapter, references: images.length > 0 });
	const credential = secrets?.credential ?? null;
	const headers = secrets?.headers ?? {};
	const querySecrets = new URL(requestUrl).search
		.slice(1)
		.split("&")
		.flatMap((pair) => {
			const value = [...new URLSearchParams(pair).values()][0] ?? "";
			return [
				pair.includes("=") ? pair.slice(pair.indexOf("=") + 1) : "",
				value,
				encodeURIComponent(value),
				new URLSearchParams({ "": value }).toString().slice(1),
			];
		})
		.filter((secret) => secret.length >= 8);
	const headerValues = Object.values(headers);
	const shortHeaders = headerValues.filter((value) => value.length > 0 && value.length < 8);
	const secretValues = [credential ?? "", ...headerValues, requestUrl, ...querySecrets];
	const model = createImageModelAdapter({
		adapter: profile.adapter,
		modelId: input.modelId,
		requestUrl,
		credential: credential ?? "",
		headers,
		fetch: async (_url, init) => {
			const body = init?.body instanceof FormData ? nameMultipartImages(init.body) : init?.body;
			const response = await (input.fetch ?? fetch)(requestUrl, {
				...init,
				body,
				headers: authenticatedHeaders(init?.headers, credential, headers),
				redirect: "error",
			});
			if (response.ok) return response;
			const contentType = response.headers.get("content-type");
			if (contentType !== null && !isTextualContentType(contentType)) {
				await response.body?.cancel();
				return new Response(null, { status: response.status });
			}
			const diagnostic = await readProviderDiagnostic(response, secretValues, shortHeaders);
			return new Response(diagnostic, { status: response.status, headers: { "content-type": contentType ?? "text/plain" } });
		},
	});
	const timeout = AbortSignal.timeout(profile.timeoutMs);
	const aspectRatioOptions =
		profile.adapter === "openrouter"
			? { aspectRatio: input.aspectRatio }
			: { providerOptions: { ditzytavernOpenaiCompatible: { aspect_ratio: input.aspectRatio } } };
	const prompt = images.length === 0 ? projectImageAnchors(input.brief) : { text: projectImageAnchors(input.brief), images };
	const abortSignal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
	try {
		return (await generateImage({ model, prompt, ...aspectRatioOptions, n: 1, maxRetries: 0, abortSignal })).image.uint8Array;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		if (APICallError.isInstance(error) && error.responseBody === HEADER_OMITTED) {
			throw new Error(`${formatProviderError({ status: error.statusCode, bodyBytes: 0 })} ${HEADER_OMITTED}`);
		}
		if (APICallError.isInstance(error) && !error.message.trim()) {
			const body = error.responseBody?.trim();
			const message = body
				? redactProviderDiagnostic(body, secretValues)
				: formatProviderError(snapshotProviderError(providerErrorFields(error)));
			throw new Error(message);
		}
		throw new Error(redactProviderDiagnostic(error.message, secretValues));
	}
}
