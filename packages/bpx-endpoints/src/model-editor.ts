import { baseModelForCandidate } from "./candidates.js";
import { applyModelOverride, applyReasoningPolicy } from "./generator.js";
import { MODEL_OVERRIDE_WILDCARD, managedModelOverrideLayers, sanitizeWildcardOverride } from "./overrides.js";
import type {
  CachedModel,
  EndpointProfile,
  ModelConfig,
  ModelsConfig,
  ParameterSourceCandidate,
  ParameterSourceType,
  ReasoningProbeResult,
} from "./types.js";

export type ModelEditableField = "contextWindow" | "maxTokens" | "costInput" | "costOutput" | "reasoning" | "imageInput" | "api";
export type ModelEditableCustomField = Exclude<ModelEditableField, "api">;
export const MODEL_EDITABLE_FIELDS: ModelEditableField[] = [
  "contextWindow",
  "maxTokens",
  "costInput",
  "costOutput",
  "reasoning",
  "imageInput",
  "api",
];
export const MODEL_EDITABLE_CUSTOM_FIELDS: ModelEditableCustomField[] = [
  "contextWindow",
  "maxTokens",
  "costInput",
  "costOutput",
  "reasoning",
  "imageInput",
];

export function cloneJson<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqualJson(item, b[index]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const aKeys = Object.keys(aRecord);
    const bKeys = Object.keys(bRecord);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(bRecord, key) && deepEqualJson(aRecord[key], bRecord[key]));
  }
  return false;
}

export function selectedSourceId(profile: EndpointProfile, modelId: string, pendingSources?: Record<string, string>, clearedSources?: Set<string>): string | undefined {
  if (pendingSources && Object.prototype.hasOwnProperty.call(pendingSources, modelId)) return pendingSources[modelId];
  if (clearedSources?.has(modelId)) return undefined;
  const saved = profile.parameterSourceSelections?.[modelId];
  if (!saved) return undefined;
  return saved;
}

/**
 * Build the model as it would be without the editable exact override:
 * chosen parameter source/default -> managed wildcard/exact layers -> custom wildcard ->
 * the reasoning policy (same evidence-driven promotion/demotion the generator applies).
 * The editable custom exact override is applied later by the caller.
 */
export function resolveInheritedModel(input: {
  profile: EndpointProfile;
  cacheModel: CachedModel;
  sourceId?: string;
  globalModelOverrides?: Record<string, Partial<ModelConfig>>;
  customWildcard?: Partial<ModelConfig>;
  reasoningEvidence?: Record<string, ReasoningProbeResult>;
}): ModelConfig {
  const { profile, cacheModel, sourceId, globalModelOverrides, customWildcard, reasoningEvidence } = input;
  const base = baseModelForCandidate(cacheModel, sourceId);
  const managedLayers = managedModelOverrideLayers(globalModelOverrides, profile, cacheModel.id);
  const sanitizedCustomWildcard = sanitizeWildcardOverride(customWildcard);
  const layered = applyModelOverride(
    { ...base, id: cacheModel.id, api: profile.api },
    ...managedLayers,
    sanitizedCustomWildcard,
  );
  // Authored intent is read from the managed layers only, like the generator:
  // the editable custom exact override is applied after this.
  const overrideAuthoredMap = managedLayers.some((layer) => "thinkingLevelMap" in layer);
  const reasoningAuthored = managedLayers.some((layer) => "reasoning" in layer)
    || (sanitizedCustomWildcard !== undefined && "reasoning" in sanitizedCustomWildcard);
  const evidence = reasoningEvidence?.[cacheModel.id];
  return applyReasoningPolicy(layered, profile, overrideAuthoredMap, evidence, {
    reasoningAuthored,
    candidateReasoning: cacheModel.candidates.some((candidate) => candidate.match !== "fuzzy" && candidate.model.reasoning === true),
    endpointRejectsEfforts: evidence?.rejected.some((item) => item.effortRelated) ?? false,
  }).model;
}

export function effectiveModelWithOverride(inherited: ModelConfig, override: Partial<ModelConfig> | undefined): ModelConfig {
  return override ? applyModelOverride(inherited, override) : inherited;
}

export function inheritedApiWithoutManagedExact(input: {
  profile: EndpointProfile;
  cacheModel: CachedModel;
  sourceId?: string;
}): string {
  const { profile, cacheModel, sourceId } = input;
  const candidate = sourceId ? cacheModel.candidates.find((item) => item.sourceId === sourceId) : cacheModel.candidates[0];
  return candidate?.model.api ?? profile.api;
}

export function customWildcardOverride(overrides: Record<string, Partial<ModelConfig>> | undefined): Partial<ModelConfig> | undefined {
  return sanitizeWildcardOverride(overrides?.[MODEL_OVERRIDE_WILDCARD]);
}

export function fieldIsOverridden(override: Partial<ModelConfig> | undefined, field: ModelEditableField): boolean {
  if (!override) return false;
  if (field === "costInput") return override.cost?.input !== undefined;
  if (field === "costOutput") return override.cost?.output !== undefined;
  if (field === "imageInput") return override.input !== undefined;
  return (override as Record<string, unknown>)[field] !== undefined;
}

export function effectiveFieldValue(model: ModelConfig, field: ModelEditableField): number | boolean | string {
  if (field === "contextWindow") return model.contextWindow;
  if (field === "maxTokens") return model.maxTokens;
  if (field === "costInput") return model.cost?.input ?? 0;
  if (field === "costOutput") return model.cost?.output ?? 0;
  if (field === "reasoning") return model.reasoning;
  if (field === "imageInput") return model.input.includes("image");
  return model.api ?? "";
}

export function setEditableOverrideField(
  override: Partial<ModelConfig> | undefined,
  field: ModelEditableCustomField,
  value: unknown | undefined,
): Partial<ModelConfig> | undefined {
  const next = cloneJson(override ?? {}) as Record<string, unknown>;
  if (field === "costInput" || field === "costOutput") {
    const costKey = field === "costInput" ? "input" : "output";
    const cost = { ...((next.cost ?? {}) as Record<string, unknown>) };
    if (value === undefined) delete cost[costKey];
    else cost[costKey] = value;
    if (Object.keys(cost).length === 0) delete next.cost;
    else next.cost = cost;
  } else if (field === "imageInput") {
    if (value === undefined) delete next.input;
    else next.input = value ? ["text", "image"] : ["text"];
  } else if (value === undefined) {
    delete next[field];
  } else {
    next[field] = value;
  }
  cleanupCost(next);
  return Object.keys(next).length > 0 ? (next as Partial<ModelConfig>) : undefined;
}

function cleanupCost(override: Record<string, unknown>): void {
  if (!override.cost) return;
  const cost = override.cost as Record<string, unknown>;
  for (const key of Object.keys(cost)) {
    if (cost[key] === undefined) delete cost[key];
  }
  if (Object.keys(cost).length === 0) delete override.cost;
}

/** Clear editable fields for display; advanced keys (compat, thinkingLevelMap, inputLimits, cache costs) survive. */
export function resetEditableOverrideFields(override: Partial<ModelConfig> | undefined): Partial<ModelConfig> | undefined {
  if (!override) return undefined;
  const next = cloneJson(override) as Record<string, unknown>;
  delete next.contextWindow;
  delete next.maxTokens;
  delete next.reasoning;
  delete next.input;
  delete next.api;
  if (next.cost) {
    const cost = { ...(next.cost as Record<string, unknown>) };
    delete cost.input;
    delete cost.output;
    if (Object.keys(cost).length === 0) delete next.cost;
    else next.cost = cost;
  }
  return Object.keys(next).length > 0 ? (next as Partial<ModelConfig>) : undefined;
}

export function editableOverrideFields(override: Partial<ModelConfig> | undefined): ModelEditableField[] {
  return MODEL_EDITABLE_FIELDS.filter((field) => fieldIsOverridden(override, field));
}

export interface ModelOverrideChanges {
  overrideChanges?: Record<string, Partial<ModelConfig> | null>;
  overridePrevious?: Record<string, Partial<ModelConfig> | null>;
}

export interface ApiOverrideChanges {
  apiChanges?: Record<string, string | null>;
}

export function applyCustomOverrideDelta(input: {
  custom: ModelsConfig;
  profileId: string;
  changes: Record<string, Partial<ModelConfig> | null>;
  previous?: Record<string, Partial<ModelConfig> | null>;
}): { config: ModelsConfig; changed: boolean } {
  const config = cloneJson(input.custom);
  let changed = false;
  const provider = config.providers[input.profileId] ? cloneJson(config.providers[input.profileId]!) : {};
  let overrides = provider.modelOverrides ? cloneJson(provider.modelOverrides) : {};
  for (const [modelId, next] of Object.entries(input.changes)) {
    const expected = input.previous && Object.prototype.hasOwnProperty.call(input.previous, modelId)
      ? input.previous[modelId] ?? null
      : null;
    const current = overrides[modelId] ?? null;
    if (!deepEqualJson(current, expected)) {
      throw new Error(`models.custom.json changed for ${input.profileId}/${modelId} since it was loaded; reopen the model editor and retry.`);
    }
    if (next === null) {
      if (Object.prototype.hasOwnProperty.call(overrides, modelId)) {
        delete overrides[modelId];
        changed = true;
      }
    } else if (!deepEqualJson(current, next)) {
      overrides[modelId] = cloneJson(next);
      changed = true;
    }
  }
  if (changed) {
    if (Object.keys(overrides).length === 0) delete provider.modelOverrides;
    else provider.modelOverrides = overrides;
    if (Object.keys(provider).length === 0) delete config.providers[input.profileId];
    else config.providers[input.profileId] = provider;
  }
  return { config, changed };
}

export function applyManagedApiOverrideDelta(profile: EndpointProfile, changes: Record<string, string | null>): { profile: EndpointProfile; changed: boolean } {
  const next = cloneJson(profile);
  let overrides = next.modelOverrides ? cloneJson(next.modelOverrides) : undefined;
  let changed = false;
  for (const [modelId, api] of Object.entries(changes)) {
    const existing = overrides?.[modelId] ? cloneJson(overrides[modelId]!) : undefined;
    if (api === null) {
      if (existing && Object.prototype.hasOwnProperty.call(existing, "api")) {
        delete existing.api;
        overrides = overrides ?? {};
        if (Object.keys(existing).length === 0) delete overrides[modelId];
        else overrides[modelId] = existing;
        changed = true;
      }
    } else {
      overrides = overrides ?? {};
      if (existing?.api !== api) {
        overrides[modelId] = { ...(existing ?? {}), api };
        changed = true;
      }
    }
  }
  if (changed) {
    if (overrides && Object.keys(overrides).length === 0) delete next.modelOverrides;
    else if (overrides) next.modelOverrides = overrides;
  }
  return { profile: next, changed };
}

export interface BatchSourceOption {
  key: string;
  sourceType: ParameterSourceType;
  provider?: string;
  label: string;
}

function sourceTypeLabel(sourceType: ParameterSourceType): string {
  if (sourceType === "pi-built-in") return "Pi built-in";
  if (sourceType === "models.dev") return "models.dev";
  if (sourceType === "endpoint-metadata") return "Endpoint metadata";
  return "Generated default";
}

export function batchSourceOptions(models: CachedModel[]): BatchSourceOption[] {
  const options = new Map<string, BatchSourceOption>();
  for (const model of models) {
    for (const candidate of model.candidates) {
      if (candidate.sourceType === "generated-default") continue;
      const key = `${candidate.sourceType}\u0000${candidate.provider ?? ""}`;
      if (options.has(key)) continue;
      const provider = candidate.provider;
      options.set(key, {
        key,
        sourceType: candidate.sourceType,
        ...(provider ? { provider } : {}),
        label: provider ? `${sourceTypeLabel(candidate.sourceType)} / ${provider}` : sourceTypeLabel(candidate.sourceType),
      });
    }
  }
  return [...options.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function findBatchSourceCandidate(model: CachedModel, option: BatchSourceOption): ParameterSourceCandidate | undefined {
  return model.candidates.find(
    (candidate) =>
      candidate.sourceType === option.sourceType &&
      (candidate.provider ?? "") === (option.provider ?? "") &&
      candidate.sourceType !== "generated-default",
  );
}
