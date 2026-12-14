import { describe, expect, test } from "bun:test";
import {
	CUSTOM_OVERRIDE_KEYWORDS,
	commitModelId,
	customModelOverride,
	orderProfileModelGroups,
	rankComboboxOption,
	togglePinnedModel,
} from "./model-selection";

const single = (profile: { discoveryCatalog: string[]; pinnedModels: string[]; textOnlyModels: string[] }, query: string) =>
	orderProfileModelGroups([{ name: "One", ...profile }], query)[0];

describe("model selection state", () => {
	test("shows pins in star order before a query and separates known matches from exact custom overrides while searching", () => {
		const profile = {
			pinnedModels: ["custom-model", "Alpha"],
			discoveryCatalog: ["Alpha", "beta", "custom-model", "zeta"],
			textOnlyModels: [],
		};
		expect(single(profile, "")).toMatchObject({ known: ["custom-model", "Alpha"], custom: null });
		expect(single(profile, "BE")).toMatchObject({ known: ["beta"], custom: "BE" });
		expect(single(profile, "custom")).toMatchObject({ known: ["custom-model"], custom: "custom" });
		expect(single(profile, "custom-model")).toMatchObject({ known: ["custom-model"], custom: null });
		expect(single(profile, "alpha")).toMatchObject({ known: ["Alpha"], custom: "alpha" });
		expect(single(profile, "  local/model  ")).toMatchObject({ known: [], custom: "local/model" });
	});

	test("prioritizes exact matches within and across profiles ahead of substring and custom-only connections", () => {
		const profiles = [
			{ name: "Local", pinnedModels: [], discoveryCatalog: ["llama-3"], textOnlyModels: [] },
			{ name: "OpenRouter", pinnedModels: [], discoveryCatalog: ["azure/gpt-4o", "google/gemini-4-carbon"], textOnlyModels: [] },
			{ name: "Google AI Studio", pinnedModels: [], discoveryCatalog: ["azure/gpt-4o", "gpt-4o", "gemini-4-carbon"], textOnlyModels: [] },
		];

		expect(
			orderProfileModelGroups(profiles, "gpt-4o").map(({ profile, known, custom }) => ({
				name: profile.name,
				known,
				custom,
			})),
		).toEqual([
			{ name: "Google AI Studio", known: ["gpt-4o", "azure/gpt-4o"], custom: null },
			{ name: "OpenRouter", known: ["azure/gpt-4o"], custom: "gpt-4o" },
			{ name: "Local", known: [], custom: "gpt-4o" },
		]);

		expect(
			orderProfileModelGroups(profiles, "gemini-4").map(({ profile, known, custom }) => ({
				name: profile.name,
				known,
				custom,
			})),
		).toEqual([
			{ name: "Google AI Studio", known: ["gemini-4-carbon"], custom: "gemini-4" },
			{ name: "OpenRouter", known: ["google/gemini-4-carbon"], custom: "gemini-4" },
			{ name: "Local", known: [], custom: "gemini-4" },
		]);

		expect(
			orderProfileModelGroups(profiles, "gemini4c").map(({ profile, known, custom }) => ({
				name: profile.name,
				known,
				custom,
			})),
		).toEqual([
			{ name: "Google AI Studio", known: ["gemini-4-carbon"], custom: "gemini4c" },
			{ name: "OpenRouter", known: ["google/gemini-4-carbon"], custom: "gemini4c" },
			{ name: "Local", known: [], custom: "gemini4c" },
		]);
	});

	test("keeps text-only marks listed after the pins, even when discovery no longer knows them", () => {
		const profile = { pinnedModels: ["Alpha"], discoveryCatalog: ["Alpha"], textOnlyModels: ["Alpha", "gone-model"] };
		expect(single(profile, "")).toMatchObject({ known: ["Alpha", "gone-model"], custom: null });
		expect(single(profile, "gone")).toMatchObject({ known: ["gone-model"], custom: "gone" });
		expect(single(profile, "gone-model")).toMatchObject({ known: ["gone-model"], custom: null });
	});

	test("keeps arbitrary free text separate from pinning and re-starring appends", () => {
		expect(commitModelId("  local/model  ")).toBe("local/model");
		expect(commitModelId("   ")).toBeNull();
		expect(togglePinnedModel(["first", "second"], "second")).toEqual(["first"]);
		expect(togglePinnedModel(["first"], "second")).toEqual(["first", "second"]);
		expect(togglePinnedModel(["second"], "first")).toEqual(["second", "first"]);
	});

	test("shares custom-override eligibility and ranks every positive fuzzy match above the custom row", () => {
		expect(customModelOverride(["Alpha"], "  ")).toBeNull();
		expect(customModelOverride(["Alpha"], "Alpha")).toBeNull();
		expect(customModelOverride(["Alpha"], "alpha")).toBe("alpha");

		const customScore = rankComboboxOption("mtlm3bnsrc", "mtlm3bnsrc", CUSTOM_OVERRIDE_KEYWORDS);
		expect(customScore).toBeGreaterThan(0);
		expect(rankComboboxOption("meta-llama/llama-3.3-70b-instruct", "mtlm3bnsrc")).toBeGreaterThan(customScore);
		expect(rankComboboxOption("gpt-4o", "gpt4o")).toBeGreaterThan(customScore);
		expect(rankComboboxOption("gpt-4o", "gpt-4o")).toBeGreaterThan(rankComboboxOption("azure/gpt-4o", "gpt-4o"));
		expect(rankComboboxOption("gpt-4o", "  gpt-4o  ")).toBeGreaterThan(rankComboboxOption("azure/gpt-4o", "  gpt-4o  "));
		expect(rankComboboxOption("gpt-4o", "   ")).toBe(1);
	});
});
