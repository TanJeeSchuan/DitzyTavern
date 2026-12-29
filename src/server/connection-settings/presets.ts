import { blankProfileFor } from "../../shared/api-formats";
import type { ConnectionProfileDraft } from "./types";
import type { ConnectionPresetPayload } from "../../shared/contract/connection-settings";

const deepSeekProfile: ConnectionProfileDraft = {
	displayName: "DeepSeek",
	apiFormat: "chat-completions",
	requestUrl: "https://api.deepseek.com/",
	modelsUrl: "https://api.deepseek.com/models",
	modelBackend: "automatic",
	adapter: "deepseek",
	outputTokenRepresentation: "automatic",
	systemPlacement: "strict",
	timeoutMs: 120000,
	pinnedModels: ["deepseek-flash", "deepseek-v4-pro"],
};

export const connectionPresets: readonly ConnectionPresetPayload[] = [
	{
		id: "openrouter-images",
		label: "OpenRouter Images",
		description: "Paint Illustrations through OpenRouter’s Image API.",
		profile: {
			...blankProfileFor("images"),
			displayName: "OpenRouter Images",
			adapter: "openrouter",
			requestUrl: "https://openrouter.ai/api/v1/",
			modelsUrl: "https://openrouter.ai/api/v1/models?output_modalities=image",
		},
	},
	{
		id: "openai-compatible-images",
		label: "OpenAI-compatible Images",
		description: "An OpenAI-shaped image endpoint.",
		profile: blankProfileFor("images"),
	},
	{
		id: "openrouter-decisions",
		label: "OpenRouter Decisions",
		description: "Decision Models through OpenRouter.",
		profile: {
			...blankProfileFor("system-one"),
			displayName: "OpenRouter Decisions",
			requestUrl: "https://openrouter.ai/api/v1/",
			modelsUrl: "https://openrouter.ai/api/v1/models?output_modalities=decisions",
			pinnedModels: ["typesafe/jev-1.13", "cloudflare/clef", "cloudflare/clef-flash"],
		},
	},
	{
		id: "typesafe",
		label: "TypeSafe",
		description: "Jev through TypeSafe.",
		profile: {
			...blankProfileFor("system-one"),
			displayName: "TypeSafe",
			requestUrl: "https://api.typesafe.ai/v1/",
			pinnedModels: ["jev-1.13.0"],
		},
	},
	{
		id: "system-one",
		label: "System One endpoint",
		description: "A blank System One profile for local or proxied endpoints.",
		profile: blankProfileFor("system-one"),
	},
	{
		id: "openai-decisions",
		label: "OpenAI Decisions",
		description: "OpenAI, or a gateway that serves its Decisions format.",
		profile: {
			...blankProfileFor("openai-decisions"),
			displayName: "OpenAI Decisions",
			// No Models URL: a gateway's Request URL put in its place would leave refreshing models to send the gateway's key to OpenAI.
			requestUrl: "https://api.openai.com/v1/",
			pinnedModels: ["gpt-6-luna"],
		},
	},
	{
		id: "deepseek",
		label: "DeepSeek",
		description: "DeepSeek Chat Completions with the official adapter.",
		profile: deepSeekProfile,
	},
	{
		id: "openrouter",
		label: "OpenRouter",
		description: "OpenRouter Chat Completions with its official adapter.",
		profile: {
			displayName: "OpenRouter",
			apiFormat: "chat-completions",
			requestUrl: "https://openrouter.ai/api/v1/",
			modelsUrl: "https://openrouter.ai/api/v1/models",
			modelBackend: "automatic",
			adapter: "openrouter",
			outputTokenRepresentation: "automatic",
			systemPlacement: "strict",
			timeoutMs: 120000,
			pinnedModels: ["deepseek/deepseek-v4-flash", "google/gemma-4-31b-it", "z-ai/glm-5.3"],
		},
	},
	{
		id: "generic-openai-compatible",
		label: "OpenAI Compatible",
		description: "A blank Chat Completions profile for local or proxied endpoints.",
		profile: blankProfileFor("chat-completions"),
	},
	{
		id: "openrouter-embeddings",
		label: "OpenRouter Embeddings",
		description: "Embedding models through OpenRouter.",
		profile: {
			...blankProfileFor("embeddings"),
			displayName: "OpenRouter Embeddings",
			requestUrl: "https://openrouter.ai/api/v1/",
			modelsUrl: "https://openrouter.ai/api/v1/embeddings/models",
		},
	},
	{
		id: "openai-compatible-embeddings",
		label: "Embeddings",
		description: "An OpenAI-compatible embeddings endpoint for Boxes that find related text.",
		profile: blankProfileFor("embeddings"),
	},
];
