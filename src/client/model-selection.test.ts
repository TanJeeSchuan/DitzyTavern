import { describe, expect, test } from "bun:test";
import { commitModelId, matchModelOptions, modelSuggestions, togglePinnedModel } from "./model-selection";

describe("model selection state", () => {
	test("shows pins in star order before a query and appends an exact custom override when searching", () => {
		const input = {
			query: "",
			pinnedModels: ["custom-model", "Alpha"],
			discoveryCatalog: ["Alpha", "beta", "custom-model", "zeta"],
			textOnlyModels: [],
		};
		expect(modelSuggestions(input)).toEqual(["custom-model", "Alpha"]);
		expect(modelSuggestions({ ...input, query: "BE" })).toEqual(["beta", "BE"]);
		expect(modelSuggestions({ ...input, query: "custom" })).toEqual(["custom-model", "custom"]);
		expect(modelSuggestions({ ...input, query: "custom-model" })).toEqual(["custom-model"]);
		expect(modelSuggestions({ ...input, query: "alpha" })).toEqual(["Alpha", "alpha"]);
		expect(modelSuggestions({ ...input, query: "  local/model  " })).toEqual(["local/model"]);
	});

	test("keeps a typed model ID selectable even when prefixed catalog IDs match it as a substring", () => {
		const input = {
			query: "gemini-4-argon",
			pinnedModels: [],
			discoveryCatalog: ["google/gemini-4-argon", "models/gemini-4-argon"],
			textOnlyModels: [],
		};
		expect(modelSuggestions(input)).toEqual([
			"google/gemini-4-argon",
			"models/gemini-4-argon",
			"gemini-4-argon",
		]);
		expect(matchModelOptions(["gpt-4o", "gpt-4o-mini"], "gpt-4")).toEqual([
			"gpt-4o",
			"gpt-4o-mini",
			"gpt-4",
		]);
		expect(matchModelOptions(["gpt-4", "gpt-4o"], "gpt-4")).toEqual(["gpt-4", "gpt-4o"]);
		expect(matchModelOptions(["gpt-4o", "gpt-4o"], "")).toEqual(["gpt-4o"]);
	});

	test("keeps text-only marks listed after the pins, even when discovery no longer knows them", () => {
		const input = { query: "", pinnedModels: ["Alpha"], discoveryCatalog: ["Alpha"], textOnlyModels: ["Alpha", "gone-model"] };
		expect(modelSuggestions(input)).toEqual(["Alpha", "gone-model"]);
		expect(modelSuggestions({ ...input, query: "gone" })).toEqual(["gone-model", "gone"]);
		expect(modelSuggestions({ ...input, query: "gone-model" })).toEqual(["gone-model"]);
	});

	test("keeps arbitrary free text separate from pinning and re-starring appends", () => {
		expect(commitModelId("  local/model  ")).toBe("local/model");
		expect(commitModelId("   ")).toBeNull();
		expect(togglePinnedModel(["first", "second"], "second")).toEqual(["first"]);
		expect(togglePinnedModel(["first"], "second")).toEqual(["first", "second"]);
		expect(togglePinnedModel(["second"], "first")).toEqual(["second", "first"]);
	});
});
