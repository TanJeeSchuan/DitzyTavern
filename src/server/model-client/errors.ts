import type { ModelClientFailureKind } from "./types";

/** A failure the same request may not meet again: a rate limit, a provider fault, a lost connection or a timeout. */
export interface TransientFailure {
	readonly rateLimited: boolean;
	/** The wait the provider asked for in `Retry-After`. */
	readonly retryAfterMs?: number | undefined;
}

export const UNAVAILABLE: TransientFailure = { rateLimited: false };

export function transientResponse({ status, headers }: Pick<Response, "status" | "headers">): TransientFailure | undefined {
	if (status !== 408 && status !== 429 && status < 500) return undefined;
	return { rateLimited: status === 429, retryAfterMs: retryAfter(headers.get("retry-after")) };
}

// `Retry-After` holds whole seconds or an HTTP date.
const retryAfter = (value: string | null): number | undefined => {
	if (value === null) return undefined;
	const ms = /^\s*\d+\s*$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
	return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
};

/** `fetch` rejects a redirect it was told not to follow, which another attempt would meet again. */
export const isRefusedRedirect = (error: Error): boolean => "code" in error && error.code === "UnexpectedRedirect";

export class ModelClientTransportError extends Error {
	readonly kind: ModelClientFailureKind;
	readonly responseBody?: string;
	readonly transient: TransientFailure | undefined;

	constructor(
		message: string,
		kind: ModelClientFailureKind = "transport",
		options?: ErrorOptions & { responseBody?: string; transient?: TransientFailure | undefined },
	) {
		super(message, options);
		this.name = "ModelClientTransportError";
		this.kind = kind;
		this.transient = options?.transient;
		if (options?.responseBody !== undefined) {
			Object.defineProperty(this, "responseBody", { value: options.responseBody });
		}
	}
}

export function toModelClientTransportError(
	error: ErrorOptions["cause"],
	transient: TransientFailure | undefined,
): ModelClientTransportError {
	let message = "The provider request failed.";
	if (error instanceof Error) {
		if (error.name === "AbortError") {
			message = "The provider did not respond before the Connection Profile timeout.";
		} else if (error.message.trim().length > 0) {
			message = "The provider request failed: an adapter error occurred.";
		}
	}
	return new ModelClientTransportError(message, "transport", { cause: error, transient });
}
