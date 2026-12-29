import { formatFacts, type ApiFormat } from "./api-formats";
import type { ConnectionProfileDraftPayload } from "./contract/connection-settings";

type ImageRequest = { adapter: ConnectionProfileDraftPayload["adapter"]; references: boolean };

/** Whether each Ability can add its own path to `url`. */
export const isBaseUrl = (url: string): boolean => URL.canParse(url) && new URL(url).pathname.endsWith("/");

export function resolveRequestUrl(
	requestUrl: string,
	...[apiFormat, imageRequest]:
		[apiFormat: Exclude<ApiFormat, "images">, imageRequest?: ImageRequest] | [apiFormat: "images", imageRequest: ImageRequest]
): string {
	const parsed = new URL(requestUrl.trim());
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("The request URL must use HTTP or HTTPS.");
	}
	if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.hash.length > 0) {
		throw new Error("The request URL must not contain user information or a fragment.");
	}
	if (parsed.pathname.endsWith("/")) {
		// OpenRouter takes every Images request at one path.
		const images =
			apiFormat !== "images" || imageRequest.adapter === "openrouter" ? "" : imageRequest.references ? "/edits" : "/generations";
		parsed.pathname += `${formatFacts(apiFormat).path}${images}`;
	}
	return parsed.toString();
}
