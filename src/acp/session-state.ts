import type {
	NewSessionResponse,
	SessionConfigOption,
	SessionConfigSelectOption,
	SessionModeState,
} from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";

import { splitEffortSuffix } from "../models.js";
import { AntigravityAcpError } from "./errors.js";

/** Antigravity's pre-config-option model metadata remains on older ACP v1 servers. */
export interface AcpModelInfo {
	modelId: string;
	name: string;
}

export interface SessionState {
	modes?: SessionModeState | null;
	configOptions?: SessionConfigOption[] | null;
	models?: { currentModelId: string; availableModels: AcpModelInfo[] } | null;
}

export type AcpNewSessionResponse = NewSessionResponse & SessionState;
type SelectOption = Extract<SessionConfigOption, { type: "select" }>;
const valueSchema = z.object({ value: z.string(), name: z.string() });
const selectorBase = { id: z.string(), name: z.string(), category: z.string().nullish() };
const stateSchema = z.object({
	modes: z.object({ currentModeId: z.string(), availableModes: z.array(z.object({ id: z.string(), name: z.string() })) }).nullish(),
	configOptions: z.array(z.discriminatedUnion("type", [
		z.object({ ...selectorBase, type: z.literal("select"), currentValue: z.string(), options: z.union([
			z.array(valueSchema),
			z.array(z.object({ group: z.string(), name: z.string(), options: z.array(valueSchema) })),
		]) }),
		z.object({ ...selectorBase, type: z.literal("boolean"), currentValue: z.boolean() }),
	])).nullish(),
	models: z.object({ currentModelId: z.string(), availableModels: z.array(z.object({ modelId: z.string(), name: z.string() })) }).nullish(),
});

/** Validate the state we use explicitly, preserving Antigravity's legacy model
 * metadata even when it is absent from the SDK's generated response types. */
export function decodeSessionState(response: unknown): SessionState {
	const parsed = stateSchema.safeParse(response);
	if (!parsed.success) throw new AntigravityAcpError("protocol", "Invalid ACP session configuration");
	// JSON responses cannot contain explicit undefined properties; Zod's optional
	// property inference is broader than the SDK's exact-optional declarations.
	return parsed.data as SessionState;
}

export type SessionSelectorCategory = "model" | "mode" | "thought_level";

export function findSessionSelector(state: SessionState, category: SessionSelectorCategory): SelectOption | undefined {
	return state.configOptions?.find((option): option is SelectOption =>
		option.type === "select" &&
		(option.category === category ||
			option.id === category ||
			(category === "thought_level" && option.id === "thinking_level")),
	);
}

export function selectorValues(option: SelectOption): SessionConfigSelectOption[] {
	return option.options.flatMap((entry) => "options" in entry ? entry.options : [entry]);
}

/** Reverse the selector cross-product used by discovery, including unknown
 * thought levels, without misinterpreting an exact native model ID. */
export function splitSessionModelId(state: SessionState, modelId: string): { base: string; effort: string } | undefined {
	const model = findSessionSelector(state, "model");
	const thought = findSessionSelector(state, "thought_level");
	if (!model || !thought) return undefined;
	const models = selectorValues(model);
	if (models.some((option) => option.value === modelId)) return undefined;
	const levels = selectorValues(thought);
	for (const base of models) {
		const level = levels.find((option) => `${base.value}-${option.value}` === modelId);
		if (level) return { base: base.value, effort: level.value };
	}
	// Switching base models can change the available thought_level options
	// (for example moving from a 3-tier model to a 4-tier model that adds xhigh).
	const known = splitEffortSuffix(modelId);
	if (known && known.base !== model.currentValue && models.some((option) => option.value === known.base)) {
		return known;
	}
	return undefined;
}

function isCompatibleLegacyInventory(
	legacy: readonly AcpModelInfo[] | undefined,
	modelOptions: readonly SessionConfigSelectOption[],
	thoughtOptions: readonly SessionConfigSelectOption[],
	currentBaseModel: string,
	qualified: (id: string) => boolean,
): legacy is AcpModelInfo[] {
	if (!legacy || legacy.length === 0) return false;
	const seen = new Set<string>();
	const thoughtValues = new Set(thoughtOptions.map((option) => option.value));
	const qualifiedModels = new Set(modelOptions.filter((option) => qualified(option.value)).map((option) => option.value));
	const unqualifiedModels = new Set(modelOptions.filter((option) => !qualified(option.value)).map((option) => option.value));
	const coveredModels = new Set<string>();
	const currentModelThoughts = new Set<string>();

	for (const entry of legacy) {
		const id = entry.modelId;
		if (seen.has(id)) return false;
		seen.add(id);

		if (qualifiedModels.has(id)) {
			coveredModels.add(id);
			if (unqualifiedModels.has(currentBaseModel) && id.startsWith(`${currentBaseModel}-`)) {
				const effort = id.slice(currentBaseModel.length + 1);
				if (thoughtValues.has(effort)) currentModelThoughts.add(effort);
			}
			continue;
		}
		// Match an unqualified base model plus an effort suffix. thoughtOptions is
		// authoritative for the active model; other models may advertise a strict
		// subset (or additional known tiers such as xhigh when a 3-tier model is active).
		let matchedBase: string | undefined;
		let matchedEffort: string | undefined;
		for (const base of unqualifiedModels) {
			if (!id.startsWith(`${base}-`)) continue;
			const effort = id.slice(base.length + 1);
			if (thoughtValues.has(effort) || (base !== currentBaseModel && splitEffortSuffix(id)?.base === base)) {
				matchedBase = base;
				matchedEffort = effort;
				break;
			}
		}
		if (!matchedBase || !matchedEffort) return false;
		coveredModels.add(matchedBase);
		if (matchedBase === currentBaseModel) currentModelThoughts.add(matchedEffort);
	}

	if (coveredModels.size !== qualifiedModels.size + unqualifiedModels.size) return false;
	if (unqualifiedModels.has(currentBaseModel) && currentModelThoughts.size !== thoughtValues.size) return false;
	return true;
}

export function sessionModels(state: SessionState): { currentModelId: string; availableModels: AcpModelInfo[] } | undefined {
	const selector = findSessionSelector(state, "model");
	if (!selector) return state.models ?? undefined;
	const thoughtSelector = findSessionSelector(state, "thought_level");
	const modelOptions = selectorValues(selector);
	if (thoughtSelector) {
		const thoughtOptions = selectorValues(thoughtSelector);
		const qualified = (id: string) => splitEffortSuffix(id) !== undefined ||
			thoughtOptions.some((option) => option.value.length > 0 && id.endsWith(`-${option.value}`));
		if (thoughtOptions.length > 0 && modelOptions.some((option) => !qualified(option.value))) {
			const currentModelId =
				qualified(selector.currentValue) || !thoughtSelector.currentValue
					? selector.currentValue
					: `${selector.currentValue}-${thoughtSelector.currentValue}`;
			// Live selectors only expose thought_level options for the active model.
			// Prefer the server's per-model legacy inventory whenever it is
			// duplicate-free, covers every live model option, and matches the active
			// model's live thought_level options without inventing unsupported tiers.
			const legacy = state.models?.availableModels;
			if (isCompatibleLegacyInventory(legacy, modelOptions, thoughtOptions, selector.currentValue, qualified)) {
				return { currentModelId, availableModels: legacy };
			}
			const synthesized = modelOptions.flatMap((modelOpt) =>
				qualified(modelOpt.value)
					? [{ modelId: modelOpt.value, name: modelOpt.name }]
					: thoughtOptions.map((thoughtOpt) => ({
							modelId: `${modelOpt.value}-${thoughtOpt.value}`,
							name: `${modelOpt.name} (${thoughtOpt.name})`,
						})),
			);
			return { currentModelId, availableModels: synthesized };
		}
	}
	return {
		currentModelId: selector.currentValue,
		availableModels: modelOptions.map((option) => ({ modelId: option.value, name: option.name })),
	};
}

export function sessionModes(state: SessionState): SessionModeState | null | undefined {
	const selector = findSessionSelector(state, "mode");
	if (!selector) return state.modes;
	return {
		currentModeId: selector.currentValue,
		availableModes: selectorValues(selector).map((option) => ({ id: option.value, name: option.name })),
	};
}

