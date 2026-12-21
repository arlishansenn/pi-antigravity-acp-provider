import { describe, expect, it } from "vitest";

import { decodeSessionState, findSessionSelector, sessionModels, sessionModes, splitSessionModelId } from "../src/acp/session-state.js";

function splitState(id = "thinking_level") {
	return decodeSessionState({ configOptions: [
		{ id: "model", name: "Model", type: "select", currentValue: "gemini-a", options: [{ value: "gemini-a", name: "Gemini A" }] },
		{ id, name: "Thinking", ...(id === "custom-thinking" ? { category: "thought_level" } : {}), type: "select", currentValue: "high",
			options: [{ group: "levels", name: "Levels", options: ["off", "low", "medium", "high"].map((value) => ({ value, name: value })) }] },
	] });
}

const modelSelector = {
	id: "model", name: "Model", type: "select", currentValue: "modern",
	options: [{ value: "modern", name: "Modern" }],
};

describe("ACP session compatibility", () => {
	it("prefers stable config options over legacy fields, including selectors without categories", () => {
		const state = decodeSessionState({
			models: { currentModelId: "legacy", availableModels: [{ modelId: "legacy", name: "Legacy" }] },
			configOptions: [modelSelector, { id: "mode", name: "Mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }],
		});
		expect(sessionModels(state)).toEqual({ currentModelId: "modern", availableModels: [{ modelId: "modern", name: "Modern" }] });
		expect(sessionModes(state)?.currentModeId).toBe("default");
	});

	it("retains valid legacy metadata and tolerates absent optional state", () => {
		const models = { currentModelId: "old", availableModels: [{ modelId: "old", name: "Old" }] };
		expect(sessionModels(decodeSessionState({ models }))).toEqual(models);
		expect(sessionModels(decodeSessionState({}))).toBeUndefined();
	});

	it("synthesizes effort-qualified models when model and thought_level selectors are split", () => {
		const state = decodeSessionState({
			configOptions: [
				{
					id: "model",
					name: "Model",
					category: "model",
					type: "select",
					currentValue: "gemini-3.8-flash",
					options: [{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }],
				},
				{
					id: "thinking_level",
					name: "Thinking Level",
					category: "thought_level",
					type: "select",
					currentValue: "medium",
					options: [
						{ value: "low", name: "Low" },
						{ value: "medium", name: "Medium" },
						{ value: "high", name: "High" },
					],
				},
			],
		});
		expect(sessionModels(state)).toEqual({
			currentModelId: "gemini-3.8-flash-medium",
			availableModels: [
				{ modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
				{ modelId: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
				{ modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
			],
		});
	});

	it.each([
		{
			label: "base-only legacy models",
			models: {
				currentModelId: "gemini-3.8-flash",
				availableModels: [{ modelId: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }],
			},
		},
		{
			label: "stale legacy models",
			models: {
				currentModelId: "gemini-3.7-flash-low",
				availableModels: [{ modelId: "gemini-3.7-flash-low", name: "Gemini 3.7 Flash (Low)" }],
			},
		},
	])("ignores $label when split model and thought_level selectors are present", ({ models }) => {
		const state = decodeSessionState({
			models,
			configOptions: [
				{
					id: "model",
					name: "Model",
					category: "model",
					type: "select",
					currentValue: "gemini-3.8-flash",
					options: [{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }],
				},
				{
					id: "thinking_level",
					name: "Thinking Level",
					category: "thought_level",
					type: "select",
					currentValue: "medium",
					options: [
						{ value: "low", name: "Low" },
						{ value: "medium", name: "Medium" },
						{ value: "high", name: "High" },
					],
				},
			],
		});
		expect(sessionModels(state)).toEqual({
			currentModelId: "gemini-3.8-flash-medium",
			availableModels: [
				{ modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
				{ modelId: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
				{ modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
			],
		});
	});

	it.each(["thinking_level", "thought_level", "custom-thinking"])("uses one lookup for discovery and selection (%s)", (id) => {
		const state = splitState(id);
		expect(findSessionSelector(state, "thought_level")?.id).toBe(id);
		expect(sessionModels(state)?.currentModelId).toBe("gemini-a-high");
		for (const model of sessionModels(state)!.availableModels) {
			expect(splitSessionModelId(state, model.modelId)).toEqual({ base: "gemini-a", effort: model.modelId.slice("gemini-a-".length) });
		}
		expect(splitSessionModelId(state, "gemini-a-off")).toEqual({ base: "gemini-a", effort: "off" });
		expect(splitSessionModelId(state, "gemini-a-unknown")).toBeUndefined();
	});

	it("rejects duplicate legacy IDs even when the list length matches the live inventory", () => {
		const state = splitState();
		state.models = { currentModelId: "gemini-a-high", availableModels: Array.from({ length: 4 }, () => ({ modelId: "gemini-a-high", name: "Gemini A (High)" })) };
		expect(sessionModels(state)?.availableModels.map((model) => model.modelId)).toEqual(["gemini-a-off", "gemini-a-low", "gemini-a-medium", "gemini-a-high"]);
	});

	it("retains legacy labels only for a complete compatible inventory", () => {
		const state = splitState();
		const legacy = sessionModels(state)!.availableModels.map((model) => ({ ...model, name: `Legacy ${model.name}` })).reverse();
		state.models = { currentModelId: "stale", availableModels: legacy };
		expect(sessionModels(state)?.availableModels).toEqual(legacy);
		expect(sessionModels(state)?.currentModelId).toBe("gemini-a-high");
	});

	it("preserves native qualified IDs and gives exact IDs precedence over splitting", () => {
		const state = splitState();
		const selector = findSessionSelector(state, "model")!;
		selector.options = [{ value: "gemini-a", name: "Gemini A" }, { value: "gemini-a-off", name: "Native Off" }];
		selector.currentValue = "gemini-a-off";
		expect(sessionModels(state)?.currentModelId).toBe("gemini-a-off");
		expect(sessionModels(state)?.availableModels.some((model) => model.modelId === "gemini-a-off-high")).toBe(false);
		expect(splitSessionModelId(state, "gemini-a-off")).toBeUndefined();
	});

	it("retains a per-model legacy subset when live selectors only describe the active model's tiers (21 vs 24)", () => {
		const modelOptions = [
			{ value: "gemini-4-neon", name: "Gemini Neon" },
			{ value: "gemini-4-carbon", name: "Gemini Carbon" },
			{ value: "gemini-helium", name: "Gemini Helium" },
			{ value: "gemini-4-hydrogen", name: "Gemini Hydrogen" },
			{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
			{ value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
		];
		const fourTier = ["low", "medium", "high", "xhigh"] as const;
		const threeTier = ["low", "medium", "high"] as const;
		const legacy = [
			...["gemini-4-neon", "gemini-helium", "gemini-4-hydrogen"].flatMap((base) =>
				fourTier.map((effort) => ({ modelId: `${base}-${effort}`, name: `${base} (${effort})` })),
			),
			...["gemini-4-carbon", "claude-opus-5-5", "claude-sonnet-5-5"].flatMap((base) =>
				threeTier.map((effort) => ({ modelId: `${base}-${effort}`, name: `${base} (${effort})` })),
			),
		];
		expect(legacy).toHaveLength(21);

		const neonActive = decodeSessionState({
			configOptions: [
				{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: modelOptions },
				{
					id: "thinking_level",
					name: "Thinking Level",
					category: "thought_level",
					type: "select",
					currentValue: "high",
					options: [
						{ value: "low", name: "Low" },
						{ value: "medium", name: "Medium" },
						{ value: "high", name: "High" },
						{ value: "xhigh", name: "Extra" },
					],
				},
			],
			models: { currentModelId: "gemini-4-neon-high", availableModels: legacy },
		});
		expect(sessionModels(neonActive)).toEqual({
			currentModelId: "gemini-4-neon-high",
			availableModels: legacy,
		});

		const carbonActive = decodeSessionState({
			configOptions: [
				{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-carbon", options: modelOptions },
				{
					id: "thinking_level",
					name: "Thinking Level",
					category: "thought_level",
					type: "select",
					currentValue: "high",
					options: [
						{ value: "low", name: "Low" },
						{ value: "medium", name: "Medium" },
						{ value: "high", name: "High" },
					],
				},
			],
			models: { currentModelId: "gemini-4-neon-high", availableModels: legacy },
		});
		expect(sessionModels(carbonActive)).toEqual({
			currentModelId: "gemini-4-carbon-high",
			availableModels: legacy,
		});
		expect(splitSessionModelId(carbonActive, "gemini-4-neon-xhigh")).toEqual({
			base: "gemini-4-neon",
			effort: "xhigh",
		});
		expect(splitSessionModelId(carbonActive, "gemini-4-carbon-xhigh")).toBeUndefined();
	});

	it("rejects legacy models that omit a live model option or a live tier of the active model", () => {
		const missingModel = decodeSessionState({
			configOptions: [
				{
					id: "model",
					name: "Model",
					category: "model",
					type: "select",
					currentValue: "gemini-a",
					options: [
						{ value: "gemini-a", name: "Gemini A" },
						{ value: "gemini-b", name: "Gemini B" },
					],
				},
				{
					id: "thinking_level",
					name: "Thinking Level",
					category: "thought_level",
					type: "select",
					currentValue: "high",
					options: [
						{ value: "low", name: "Low" },
						{ value: "high", name: "High" },
					],
				},
			],
			models: {
				currentModelId: "gemini-a-high",
				availableModels: [
					{ modelId: "gemini-a-low", name: "Gemini A (Low)" },
					{ modelId: "gemini-a-high", name: "Gemini A (High)" },
				],
			},
		});
		expect(sessionModels(missingModel)?.availableModels.map((model) => model.modelId)).toEqual([
			"gemini-a-low",
			"gemini-a-high",
			"gemini-b-low",
			"gemini-b-high",
		]);

		const missingActiveTier = decodeSessionState({
			configOptions: [
				{
					id: "model",
					name: "Model",
					category: "model",
					type: "select",
					currentValue: "gemini-a",
					options: [{ value: "gemini-a", name: "Gemini A" }],
				},
				{
					id: "thinking_level",
					name: "Thinking Level",
					category: "thought_level",
					type: "select",
					currentValue: "high",
					options: [
						{ value: "low", name: "Low" },
						{ value: "high", name: "High" },
					],
				},
			],
			models: {
				currentModelId: "gemini-a-high",
				availableModels: [{ modelId: "gemini-a-high", name: "Gemini A (High)" }],
			},
		});
		expect(sessionModels(missingActiveTier)?.availableModels.map((model) => model.modelId)).toEqual([
			"gemini-a-low",
			"gemini-a-high",
		]);
	});

	it.each([
		null,
		{ models: { currentModelId: "bad", availableModels: [{ modelId: 123, name: "Bad" }] } },
		{ configOptions: [{ ...modelSelector, currentValue: false }] },
		{ configOptions: [{ ...modelSelector, options: [{ value: 123, name: "Bad" }] }] },
	])("rejects malformed session state without leaking server data: %j", (state) => {
		expect(() => decodeSessionState(state)).toThrow("Invalid ACP session configuration");
	});
});
