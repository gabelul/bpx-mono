import { describe, expect, it } from "vitest";
import {
  applyCustomOverrideDelta,
  applyManagedApiOverrideDelta,
  batchSourceOptions,
  effectiveFieldValue,
  effectiveModelWithOverride,
  editableOverrideFields,
  fieldIsOverridden,
  findBatchSourceCandidate,
  resolveInheritedModel,
  resetEditableOverrideFields,
  setEditableOverrideField,
} from "../src/model-editor.js";
import { MODEL_OVERRIDE_WILDCARD } from "../src/overrides.js";
import type { CachedModel, EndpointProfile, ModelConfig, ModelsConfig } from "../src/types.js";

function model(id: string, overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
    contextWindow: 128000,
    maxTokens: 8192,
    ...overrides,
  };
}

function cached(id: string, candidates: CachedModel["candidates"]): CachedModel {
  return { id, name: id, available: true, candidates };
}

function profile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "p",
    enabled: true,
    name: "Profile",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m"] },
    modelPolicy: { mode: "includeAll", exclude: [] },
    ...overrides,
  };
}

function candidate(sourceId: string, sourceType: "pi-built-in" | "models.dev" | "endpoint-metadata", provider: string | undefined, base: ModelConfig) {
  return { sourceId, sourceType, ...(provider ? { provider } : {}), modelId: base.id, match: "exact" as const, model: base };
}

describe("model editor inherited values", () => {
  it("applies selected candidate, managed layers and custom wildcard but not the exact override", () => {
    const base = model("m", { contextWindow: 64000, maxTokens: 4096 });
    const cache = cached("m", [
      candidate("pi:test:m", "pi-built-in", "test", base),
      candidate("models-dev:deepseek:m", "models.dev", "deepseek", model("m", { contextWindow: 100000 })),
    ]);
    const p = profile({
      parameterSourceSelections: { m: "models-dev:deepseek:m" },
      modelOverrides: {
        [MODEL_OVERRIDE_WILDCARD]: { maxTokens: 6000, inputLimits: { maxRequestBytes: 1000 } },
        m: { reasoning: true, contextWindow: 90000, api: "openai-responses" },
      },
    });
    const inherited = resolveInheritedModel({
      profile: p,
      cacheModel: cache,
      sourceId: "models-dev:deepseek:m",
      globalModelOverrides: { [MODEL_OVERRIDE_WILDCARD]: { maxTokens: 7000 } },
      customWildcard: { maxTokens: 5000, cost: { input: 0.2 } } as Partial<ModelConfig>,
    });
    // mangled layering order: global wildcard -> profile wildcard -> global exact -> profile exact -> custom wildcard
    expect(inherited.contextWindow).toBe(90000);
    expect(inherited.maxTokens).toBe(5000);
    expect(inherited.reasoning).toBe(true);
    expect(inherited.cost.input).toBe(0.2);
    expect(inherited.api).toBe("openai-responses");

    const exact = { contextWindow: 150000, cost: { input: 3 } } as Partial<ModelConfig>;
    const effective = effectiveModelWithOverride(inherited, exact);
    expect(effective.contextWindow).toBe(150000);
    expect(effective.cost.input).toBe(3);
    expect(effective.cost.output).toBe(2);
    expect(effectiveFieldValue(inherited, "costInput")).toBe(0.2);
    expect(effectiveFieldValue(effective, "costInput")).toBe(3);
  });

  it("detects and clears editable fields while preserving advanced override keys", () => {
    const override: Partial<ModelConfig> = {
      contextWindow: 90000,
      maxTokens: 4000,
      reasoning: true,
      input: ["text", "image"],
      api: "openai-responses",
      cost: { input: 1, output: 2, cacheRead: 9, cacheWrite: 8 } as ModelConfig["cost"],
      compat: { supportsStore: false },
      thinkingLevelMap: { high: "high" },
      inputLimits: { maxRequestBytes: 1000 },
    };
    expect(fieldIsOverridden(override, "contextWindow")).toBe(true);
    expect(fieldIsOverridden(override, "costOutput")).toBe(true);
    expect(editableOverrideFields(override)).toEqual(["contextWindow", "maxTokens", "costInput", "costOutput", "reasoning", "imageInput", "api"]);

    let next = setEditableOverrideField(override, "contextWindow", undefined);
    expect(next?.contextWindow).toBeUndefined();
    expect(next?.maxTokens).toBe(4000);
    next = setEditableOverrideField(next, "costInput", undefined);
    expect(next?.cost?.input).toBeUndefined();
    expect(next?.cost?.output).toBe(2);
    expect(next?.cost?.cacheRead).toBe(9);

    const reset = resetEditableOverrideFields(override)!;
    expect(reset.contextWindow).toBeUndefined();
    expect(reset.maxTokens).toBeUndefined();
    expect(reset.reasoning).toBeUndefined();
    expect(reset.input).toBeUndefined();
    expect(reset.api).toBeUndefined();
    expect(reset.cost).toEqual({ cacheRead: 9, cacheWrite: 8 });
    expect(reset.compat).toEqual({ supportsStore: false });
    expect(reset.thinkingLevelMap).toEqual({ high: "high" });
    expect(reset.inputLimits).toEqual({ maxRequestBytes: 1000 });
  });
});

describe("model override delta persistence", () => {
  const custom: ModelsConfig = {
    providers: {
      p: {
        headers: { "x-custom": "1" },
        modelOverrides: {
          "*": { maxTokens: 1111 },
          m: { contextWindow: 12000, compat: { x: true } },
          other: { contextWindow: 13000 },
        },
      },
      q: { modelOverrides: { x: { maxTokens: 5 } } },
    },
  };

  it("applies deltas, preserves wildcards and unknown fields, and rejects stale entries", () => {
    const previous = custom.providers.p!.modelOverrides!.m!;
    const nextM = { contextWindow: 14000, compat: { x: true }, cost: { input: 9 } } as unknown as Partial<ModelConfig>;
    const result = applyCustomOverrideDelta({
      custom,
      profileId: "p",
      previous: { m: previous, other: custom.providers.p!.modelOverrides!.other! },
      changes: { m: nextM, other: null },
    });
    expect(result.changed).toBe(true);
    expect(result.config.providers.p!.headers).toEqual({ "x-custom": "1" });
    expect(result.config.providers.p!.modelOverrides!["*"]).toEqual({ maxTokens: 1111 });
    expect(result.config.providers.p!.modelOverrides!.m).toEqual(nextM);
    expect(result.config.providers.p!.modelOverrides!.other).toBeUndefined();
    expect(result.config.providers.q!.modelOverrides!.x).toEqual({ maxTokens: 5 });
    expect(custom.providers.p!.modelOverrides!.m!.contextWindow).toBe(12000);

    expect(() =>
      applyCustomOverrideDelta({
        custom,
        profileId: "p",
        previous: { m: { contextWindow: 99999 } },
        changes: { m: { contextWindow: 15000 } },
      }),
    ).toThrow(/changed for p\/m/);
  });

  it("removes empty modelOverrides and provider entries cleanly", () => {
    const only: ModelsConfig = { providers: { p: { modelOverrides: { m: { maxTokens: 1 } } } } };
    const result = applyCustomOverrideDelta({
      custom: only,
      profileId: "p",
      previous: { m: { maxTokens: 1 } },
      changes: { m: null },
    });
    expect(result.changed).toBe(true);
    expect(result.config).toEqual({ providers: {} });
  });

  it("updates managed api overrides without clobbering other keys or wildcard", () => {
    const p = profile({
      modelOverrides: {
        "*": { maxTokens: 1000 },
        m: { contextWindow: 2000, api: "openai-responses" },
        other: { api: "openai-responses" },
      },
    });
    let result = applyManagedApiOverrideDelta(p, { m: null, other: "anthropic-messages", n: "openai-completions" });
    expect(result.changed).toBe(true);
    expect(result.profile.modelOverrides!["*"]).toEqual({ maxTokens: 1000 });
    expect(result.profile.modelOverrides!.m).toEqual({ contextWindow: 2000 });
    expect(result.profile.modelOverrides!.other).toEqual({ api: "anthropic-messages" });
    expect(result.profile.modelOverrides!.n).toEqual({ api: "openai-completions" });

    result = applyManagedApiOverrideDelta(
      profile({ modelOverrides: { m: { api: "x" } } }),
      { m: null },
    );
    expect(result.changed).toBe(true);
    expect(result.profile.modelOverrides).toBeUndefined();
  });
});

describe("batch source grouping", () => {
  it("groups by source type and provider and resolves each model's own source id", () => {
    const first = cached("a", [
      candidate("pi:openai:a", "pi-built-in", "openai", model("a")),
      candidate("models-dev:deepseek:a", "models.dev", "deepseek", model("a")),
    ]);
    const second = cached("b", [
      candidate("pi:openai:b", "pi-built-in", "openai", model("b")),
      candidate("models-dev:deepseek:b", "models.dev", "deepseek", model("b")),
    ]);
    const third = cached("c", [candidate("pi:anthropic:c", "pi-built-in", "anthropic", model("c"))]);
    const options = batchSourceOptions([first, second, third]);
    expect(options.map((option) => option.label)).toEqual(["models.dev / deepseek", "Pi built-in / anthropic", "Pi built-in / openai"]);
    const piOpenAi = options.find((option) => option.key === "pi-built-in\u0000openai")!;
    expect(findBatchSourceCandidate(first, piOpenAi)?.sourceId).toBe("pi:openai:a");
    expect(findBatchSourceCandidate(second, piOpenAi)?.sourceId).toBe("pi:openai:b");
    expect(findBatchSourceCandidate(third, piOpenAi)).toBeUndefined();
  });
});

describe("model editor reasoning agreement with the generator", () => {
  it("shows a non-reasoning metadata model as reasoning when live evidence accepted efforts", () => {
    const base = model("m", { reasoning: false });
    // Same tie-break case as the generator: the chosen row says non-reasoning,
    // a sibling declares reasoning.
    const cache = cached("m", [
      candidate("pi:aaa:m", "pi-built-in", "aaa", base),
      candidate("pi:zzz:m", "pi-built-in", "zzz", model("m", { reasoning: true })),
    ]);
    const p = profile();
    const inherited = resolveInheritedModel({
      profile: p,
      cacheModel: cache,
      reasoningEvidence: {
        m: {
          probedAt: new Date().toISOString(),
          modelId: "m",
          accepted: ["low", "high"],
          rejected: [],
          endpointIdentity: { api: "openai-completions", baseUrl: p.baseUrl },
        },
      },
    });
    expect(inherited.reasoning).toBe(true);
    expect(inherited.thinkingLevelMap?.off).toBe("low");
    expect(inherited.thinkingLevelMap?.medium).toBe("low");
  });

  it("keeps the inherited non-reasoning value when there is no evidence", () => {
    const base = model("m", { reasoning: false });
    const cache = cached("m", [candidate("pi:aaa:m", "pi-built-in", "aaa", base)]);
    const inherited = resolveInheritedModel({ profile: profile(), cacheModel: cache });
    expect(inherited.reasoning).toBe(false);
    expect(inherited.thinkingLevelMap).toBeUndefined();
  });
});
