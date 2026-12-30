import { describe, expect, it } from "vitest";
import { generateModelsConfig } from "../src/generator.js";
import { CANONICAL_THINKING_LEVEL_MAP } from "../src/reasoning.js";
import type { BuiltInModelRecord, CachedModel, CachedProfile, DiscoveryCache, EndpointProfile, ManagedConfig, ModelConfig, ReasoningProbeResult, RuntimeCapabilities } from "../src/types.js";

const REASONING_SOURCE_MAP = { off: null, minimal: null, low: "low", medium: "medium", high: null, xhigh: "xhigh", max: null };

function profile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "endpoint-1",
    enabled: true,
    name: "E1",
    api: "openai-completions",
    baseUrl: "http://localhost:1234/v1",
    discovery: { mode: "endpoint", modelsPath: "/models" },
    modelPolicy: { mode: "includeAll", exclude: [] },
    ...overrides,
  };
}

function builtInModel(id: string, overrides: Partial<BuiltInModelRecord> = {}): BuiltInModelRecord {
  return {
    id,
    name: id,
    provider: "qwen",
    api: "openai-completions",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
    ...overrides,
  };
}

function cachedModel(id: string, model: BuiltInModelRecord): CachedModel {
  return {
    id,
    name: id,
    available: true,
    candidates: [
      {
        sourceId: `pi:${model.provider}:${id}`,
        sourceType: "pi-built-in",
        provider: model.provider,
        modelId: id,
        match: "exact",
        model,
      },
    ],
  };
}

function cachedProfile(models: Record<string, CachedModel>, reasoning?: Record<string, ReasoningProbeResult>): CachedProfile {
  return {
    refreshedAt: "2026-08-29T00:00:00.000Z",
    endpointModels: Object.keys(models).map((id) => ({ id })),
    models,
    warnings: [],
    reasoning,
  };
}

function cache(profiles: Record<string, CachedProfile>): DiscoveryCache {
  return { version: 1, profiles };
}

function runtime(builtIn: BuiltInModelRecord[]): RuntimeCapabilities {
  return { adapters: ["openai-completions"], builtInModels: builtIn };
}

function reasoningProbe(accepted: string[], rejected: ReasoningProbeResult["rejected"] = []): ReasoningProbeResult {
  return {
    probedAt: new Date().toISOString(),
    modelId: "qwen-27b",
    accepted,
    rejected,
    endpointIdentity: { api: "openai-completions", baseUrl: "http://localhost:1234/v1" },
  };
}

const config: ManagedConfig = { version: 1, profiles: { "endpoint-1": profile() } };

function firstModel(result: ReturnType<typeof generateModelsConfig>): ModelConfig {
  return result.config.providers["endpoint-1"]!.models![0]!;
}

describe("generateModelsConfig reasoning policy", () => {
  it("completes a null-leaking source map into the canonical map (the bug)", () => {
    const model = builtInModel("qwen-27b", { thinkingLevelMap: REASONING_SOURCE_MAP });
    const result = generateModelsConfig(config, cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }) }), runtime([model]));
    const generated = firstModel(result);
    expect(generated.reasoning).toBe(true);
    expect(generated.thinkingLevelMap).toEqual({ off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" });
    for (const level of Object.keys(generated.thinkingLevelMap!)) expect(typeof generated.thinkingLevelMap![level]).toBe("string");
  });

  it("maps to the endpoint's accepted efforts when probe data exists (low/medium server)", () => {
    const model = builtInModel("qwen-27b", { thinkingLevelMap: REASONING_SOURCE_MAP });
    const probe = reasoningProbe(["low", "medium"], [{ value: "high", status: 400, detail: "Unexpected reasoning effort high.", effortRelated: true }]);
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    const generated = firstModel(result);
    expect(generated.thinkingLevelMap).toEqual({ off: "low", minimal: "low", low: "low", medium: "medium", high: "medium", xhigh: "medium", max: "medium" });
  });

  it("an EMPTY manual reasoningEfforts list means cleared: evidence governs, not non-reasoning", () => {
    const model = builtInModel("qwen-27b");
    const probe = reasoningProbe(["low", "medium"]);
    const configCleared: ManagedConfig = { version: 1, profiles: { "endpoint-1": profile({ reasoningEfforts: [] }) } };
    const result = generateModelsConfig(
      configCleared,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    const generated = firstModel(result);
    expect(generated.reasoning).toBe(true);
    expect(generated.thinkingLevelMap).toEqual({ off: "low", minimal: "low", low: "low", medium: "medium", high: "medium", xhigh: "medium", max: "medium" });
  });

  it("manual reasoningEfforts win over probe results", () => {
    const model = builtInModel("qwen-27b");
    const probe = reasoningProbe(["low", "medium"]);
    const configWithManual: ManagedConfig = { version: 1, profiles: { "endpoint-1": profile({ reasoningEfforts: ["medium"] }) } };
    const result = generateModelsConfig(
      configWithManual,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    const generated = firstModel(result);
    for (const level of Object.keys(generated.thinkingLevelMap!)) expect(generated.thinkingLevelMap![level]).toBe("medium");
  });

  it("registers reasoning models as non-reasoning when the endpoint accepted nothing cleanly, with a warning", () => {
    const model = builtInModel("qwen-27b");
    const probe = reasoningProbe(
      [],
      ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map((value) => ({
        value,
        status: 400,
        detail: "Unexpected reasoning effort low.",
        effortRelated: true,
      })),
    );
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    const generated = firstModel(result);
    expect(generated.reasoning).toBe(false);
    expect(generated.thinkingLevelMap).toBeUndefined();
    expect(result.issues.some((issue) => issue.code === "reasoning_policy")).toBe(true);
  });

  it("keeps reasoning with canonical map when the probe was inconclusive", () => {
    const model = builtInModel("qwen-27b");
    const probe = reasoningProbe([], [{ value: "low", status: 400, detail: "model not found", effortRelated: false }]);
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    const generated = firstModel(result);
    expect(generated.reasoning).toBe(true);
    expect(generated.thinkingLevelMap).toEqual({ off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" });
  });

  it("preserves an explicit complete custom map when there is no probe/manual ground truth", () => {
    const customMap = { off: "off", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "max", max: "max" };
    const model = builtInModel("qwen-27b", { thinkingLevelMap: customMap });
    const result = generateModelsConfig(config, cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }) }), runtime([model]));
    expect(firstModel(result).thinkingLevelMap).toEqual(customMap);
  });

  it("leaves non-reasoning models untouched", () => {
    const model = builtInModel("plain-model", { reasoning: false });
    const result = generateModelsConfig(config, cache({ "endpoint-1": cachedProfile({ "plain-model": cachedModel("plain-model", model) }) }), runtime([model]));
    expect(firstModel(result).reasoning).toBe(false);
    expect(firstModel(result).thinkingLevelMap).toBeUndefined();
  });

  it("does not touch non-openai-completions profiles", () => {
    const model: BuiltInModelRecord = builtInModel("qwen-27b", { thinkingLevelMap: REASONING_SOURCE_MAP });
    const otherConfig: ManagedConfig = { version: 1, profiles: { "endpoint-1": profile({ api: "anthropic-messages" }) } };
    const otherRuntime: RuntimeCapabilities = { adapters: ["anthropic-messages"], builtInModels: [model] };
    const result = generateModelsConfig(otherConfig, cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }) }), otherRuntime);
    const generated = firstModel(result);
    expect(generated.thinkingLevelMap).toEqual(REASONING_SOURCE_MAP);
  });
});

describe("v0.3.0 policy: per-model evidence, responses coverage, null precedence", () => {
  const hyperqwenMap = { off: "low", minimal: "low", low: "low", medium: "medium", high: "medium", xhigh: "xhigh", max: "xhigh" };

  function probeEvidence(modelId: string, accepted: string[]): ReasoningProbeResult {
    return {
      probedAt: new Date().toISOString(),
      modelId,
      accepted,
      rejected: [],
      endpointIdentity: { api: "openai-completions", baseUrl: "http://localhost:1234/v1" },
    };
  }

  it("evidence is per-model: a sibling's accepted set is never reused", () => {
    const modelA = builtInModel("model-a");
    const modelB = builtInModel("model-b");
    const evidence = { "model-a": probeEvidence("model-a", ["xhigh", "medium", "low"]) };
    const result = generateModelsConfig(
      config,
      cache({
        "endpoint-1": cachedProfile({
          "model-a": cachedModel("model-a", modelA),
          "model-b": cachedModel("model-b", modelB),
        }, evidence),
      }),
      runtime([modelA, modelB]),
    );
    const provider = result.config.providers["endpoint-1"] as { models: Array<{ id: string; thinkingLevelMap?: Record<string, string | null> }> };
    const byId = Object.fromEntries(provider.models.map((m) => [m.id, m] as const));
    // model-a got the nearest-effort map from its own evidence
    expect(byId["model-a"]?.thinkingLevelMap).toEqual(hyperqwenMap);
    // model-b has NO evidence — canonical, not its sibling's
    expect(byId["model-b"]?.thinkingLevelMap).toEqual({
      off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high",
    });
  });

  it("applies evidence-derived maps on openai-responses profiles too", () => {
    const model = builtInModel("qwen-27b");
    const responsesConfig: ManagedConfig = { version: 1, profiles: { "endpoint-1": profile({ api: "openai-responses" }) } };
    const responsesRuntime: RuntimeCapabilities = { adapters: ["openai-responses"], builtInModels: [model] };
    const evidence = {
      "qwen-27b": {
        ...probeEvidence("qwen-27b", ["xhigh", "medium", "low", "none"]),
        endpointIdentity: { api: "openai-responses", baseUrl: "http://localhost:1234/v1" },
      },
    };
    const result = generateModelsConfig(
      responsesConfig,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, evidence) }),
      responsesRuntime,
    );
    const generated = firstModel(result);
    // "none" in the accepted set gives pi's off a true off (true-off via wire value)
    expect(generated.thinkingLevelMap?.off).toBe("none");
    expect(generated.thinkingLevelMap?.high).toBe("medium");
  });

  it("a partial user-authored map keeps its nulls; only missing keys are filled", () => {
    const partialMap = { off: null, xhigh: "xhigh" };
    const model = builtInModel("qwen-27b");
    const overridden: ManagedConfig = { version: 1, profiles: { "endpoint-1": profile({ modelOverrides: { "qwen-27b": { thinkingLevelMap: { ...partialMap } } } }) } };
    const result = generateModelsConfig(
      overridden,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }) }),
      runtime([model]),
    );
    const map = firstModel(result).thinkingLevelMap;
    expect(map?.off).toBeNull(); // authored null survives
    expect(map?.xhigh).toBe("xhigh"); // authored value survives
    expect(map?.low).toBe("low"); // missing key filled from canonical
    expect(map?.high).toBe("high"); // missing key filled from canonical
  });

  it("a partial authored map fills missing keys from evidence when it exists", () => {
    const partialMap = { off: null, xhigh: "xhigh" };
    const model = builtInModel("qwen-27b");
    const overridden: ManagedConfig = { version: 1, profiles: { "endpoint-1": profile({ modelOverrides: { "qwen-27b": { thinkingLevelMap: { ...partialMap } } } }) } };
    const evidence = { "qwen-27b": probeEvidence("qwen-27b", ["xhigh", "medium", "low"]) };
    const result = generateModelsConfig(
      overridden,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, evidence) }),
      runtime([model]),
    );
    const map = firstModel(result).thinkingLevelMap;
    expect(map?.off).toBeNull(); // authored null still wins over evidence
    expect(map?.high).toBe("medium"); // missing key filled from evidence
    expect(map?.medium).toBe("medium");
  });

  it("advertised values union into the map even when not probe-accepted", () => {
    const model = builtInModel("qwen-27b");
    const evidence: Record<string, ReasoningProbeResult> = {
      "qwen-27b": {
        probedAt: new Date().toISOString(),
        modelId: "qwen-27b",
        accepted: ["low"],
        rejected: [{ value: "minimal", status: 400, detail: HYPERQWEN_LIKE, effortRelated: true }],
        advertised: ["low", "medium", "xhigh"],
        endpointIdentity: { api: "openai-completions", baseUrl: "http://localhost:1234/v1" },
      },
    };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, evidence) }),
      runtime([model]),
    );
    const map = firstModel(result).thinkingLevelMap;
    expect(map?.xhigh).toBe("xhigh"); // advertised, never 200'd, still safe to send
    expect(map?.off).toBe("low");
  });

  it("evidence with a fatal error is ignored — canonical map, no crash", () => {
    const model = builtInModel("qwen-27b");
    const evidence: Record<string, ReasoningProbeResult> = {
      "qwen-27b": { probedAt: "2026-09-25T00:00:00.000Z", modelId: "qwen-27b", accepted: [], rejected: [], error: "HTTP 401" },
    };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", model) }, evidence) }),
      runtime([model]),
    );
    expect(firstModel(result).thinkingLevelMap).toEqual({
      off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high",
    });
  });

  it("uses partial evidence when one effort timed out — accepted values still map max to max", () => {
    const model = builtInModel("glm-5.3");
    const probe: ReasoningProbeResult = {
      probedAt: new Date().toISOString(),
      modelId: "glm-5.3",
      accepted: ["minimal", "low", "medium", "high", "xhigh", "max"],
      rejected: [],
      timedOut: ["none"],
      endpointIdentity: { api: "openai-completions", baseUrl: "http://localhost:1234/v1" },
    };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "glm-5.3": cachedModel("glm-5.3", model) }, { "glm-5.3": probe }) }),
      runtime([model]),
    );
    const map = firstModel(result).thinkingLevelMap;
    expect(map?.max).toBe("max");
    expect(map?.xhigh).toBe("xhigh");
  });
});

const HYPERQWEN_LIKE = "Unexpected reasoning effort minimal. Supported types are xhigh (default), medium, and low.";

describe("evidence trust at generate time (advisor regressions)", () => {
  const identity = { api: "openai-completions", baseUrl: "http://localhost:1234/v1" };

  function evidenceWith(overrides: Partial<ReasoningProbeResult>): ReasoningProbeResult {
    return {
      probedAt: new Date().toISOString(),
      modelId: "qwen-27b",
      accepted: ["xhigh", "medium", "low"],
      rejected: [],
      endpointIdentity: identity,
      ...overrides,
    };
  }

  it("ignores expired evidence — freshness applies when generating, not just refreshing", () => {
    const stale = evidenceWith({ probedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", builtInModel("qwen-27b")) }, { [stale.modelId]: stale }) }),
      runtime([builtInModel("qwen-27b")]),
    );
    // expired -> canonical map, not the probed xhigh/medium/low set
    expect(firstModel(result).thinkingLevelMap).toEqual(CANONICAL_THINKING_LEVEL_MAP);
  });

  it("ignores future-dated evidence (invalid timestamps)", () => {
    const future = evidenceWith({ probedAt: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString() });
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", builtInModel("qwen-27b")) }, { [future.modelId]: future }) }),
      runtime([builtInModel("qwen-27b")]),
    );
    expect(firstModel(result).thinkingLevelMap).toEqual(CANONICAL_THINKING_LEVEL_MAP);
  });

  it("ignores degraded (migrated v0.2.x) evidence", () => {
    const degraded = evidenceWith({ degraded: true });
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", builtInModel("qwen-27b")) }, { [degraded.modelId]: degraded }) }),
      runtime([builtInModel("qwen-27b")]),
    );
    expect(firstModel(result).thinkingLevelMap).toEqual(CANONICAL_THINKING_LEVEL_MAP);
  });

  it("ignores evidence captured from a different baseUrl (profile repointed)", () => {
    const foreign = evidenceWith({ endpointIdentity: { api: "openai-completions", baseUrl: "http://other-host:9/v1" } });
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "qwen-27b": cachedModel("qwen-27b", builtInModel("qwen-27b")) }, { [foreign.modelId]: foreign }) }),
      runtime([builtInModel("qwen-27b")]),
    );
    expect(firstModel(result).thinkingLevelMap).toEqual(CANONICAL_THINKING_LEVEL_MAP);
  });

  it("legacy-shaped caches (no identity) normalize to no evidence, not a crash", () => {
    const legacySingle: ReasoningProbeResult = {
      probedAt: new Date().toISOString(),
      modelId: "qwen-27b",
      accepted: ["low"],
      rejected: [],
    };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": { refreshedAt: new Date().toISOString(), endpointModels: [], warnings: [], models: { "qwen-27b": cachedModel("qwen-27b", builtInModel("qwen-27b")) }, reasoning: legacySingle as unknown as Record<string, ReasoningProbeResult> } }),
      runtime([builtInModel("qwen-27b")]),
    );
    expect(firstModel(result).reasoning).toBe(true);
  });
});

describe("live evidence overrides a non-reasoning metadata candidate", () => {
  /** A cached model whose chosen candidate is non-reasoning but a sibling says reasoning — the tie-break case. */
  function ambiguousModel(id: string, chosenOverrides: Partial<ModelConfig> = {}): CachedModel {
    const chosen: ModelConfig = { id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384, ...chosenOverrides };
    const sibling: ModelConfig = { ...chosen, reasoning: true, contextWindow: 1000000, maxTokens: 384000 };
    return {
      id,
      name: id,
      available: true,
      candidates: [
        { sourceId: `pi:aaa:${id}`, sourceType: "pi-built-in", provider: "aaa", modelId: id, match: "exact", model: chosen },
        { sourceId: `pi:zzz:${id}`, sourceType: "pi-built-in", provider: "zzz", modelId: id, match: "exact", model: sibling },
      ],
    };
  }

  it("promotes the model and maps the accepted efforts", () => {
    const probe = { ...reasoningProbe(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]), modelId: "deepseek-v4.1-flash" };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "deepseek-v4.1-flash": ambiguousModel("deepseek-v4.1-flash") }, { [probe.modelId]: probe }) }),
      runtime([builtInModel("deepseek-v4.1-flash", { reasoning: false })]),
    );
    const generated = firstModel(result);
    expect(generated.reasoning).toBe(true);
    expect(generated.thinkingLevelMap).toEqual({ off: "none", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" });
    expect(result.issues.some((issue) => issue.code === "reasoning_policy" && /live evidence/i.test(issue.message))).toBe(true);
  });

  it("promotes when the endpoint rejected a value, even if no candidate declares reasoning", () => {
    const model = builtInModel("plain-model", { reasoning: false });
    const probe = {
      ...reasoningProbe(["low", "medium"], [{ value: "ultra", status: 400, detail: "Unexpected reasoning effort ultra.", effortRelated: true }]),
      modelId: "plain-model",
    };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "plain-model": cachedModel("plain-model", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    expect(firstModel(result).reasoning).toBe(true);
  });

  it("does NOT promote on acceptance alone: a server that ignores reasoning_effort looks identical", () => {
    const model = builtInModel("plain-model", { reasoning: false });
    const probe = { ...reasoningProbe(["none", "minimal", "low", "medium", "high", "xhigh", "max"]), modelId: "plain-model" };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "plain-model": cachedModel("plain-model", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    expect(firstModel(result).reasoning).toBe(false);
  });

  it("does not promote when only `none` was accepted", () => {
    const model = builtInModel("plain-model", { reasoning: false });
    const probe = { ...reasoningProbe(["none"]), modelId: "plain-model" };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "plain-model": cachedModel("plain-model", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    expect(firstModel(result).reasoning).toBe(false);
  });

  it("does not promote a model whose compat disables reasoning_effort", () => {
    // pi would never send the field the probe exercised, so the evidence cannot
    // be acted on.
    const probe = { ...reasoningProbe(["low", "medium", "high"]), modelId: "deepseek-x" };
    const result = generateModelsConfig(
      config,
      cache({
        "endpoint-1": cachedProfile(
          { "deepseek-x": ambiguousModel("deepseek-x", { compat: { supportsReasoningEffort: false } }) },
          { [probe.modelId]: probe },
        ),
      }),
      runtime([builtInModel("deepseek-x", { reasoning: false })]),
    );
    expect(firstModel(result).reasoning).toBe(false);
  });

  it("leaves the model non-reasoning when the endpoint cleanly rejected every effort value", () => {
    const model = builtInModel("plain-model", { reasoning: false });
    const probe = {
      ...reasoningProbe(
        [],
        ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map((value) => ({ value, status: 400, detail: "Unexpected reasoning effort low.", effortRelated: true })),
      ),
      modelId: "plain-model",
    };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "plain-model": cachedModel("plain-model", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    expect(firstModel(result).reasoning).toBe(false);
    expect(firstModel(result).thinkingLevelMap).toBeUndefined();
  });

  it("does not promote when the endpoint evidence is inconclusive", () => {
    const model = builtInModel("plain-model", { reasoning: false });
    const probe = { ...reasoningProbe([], [{ value: "low", status: 400, detail: "model not found", effortRelated: false }]), modelId: "plain-model" };
    const result = generateModelsConfig(
      config,
      cache({ "endpoint-1": cachedProfile({ "plain-model": cachedModel("plain-model", model) }, { [probe.modelId]: probe }) }),
      runtime([model]),
    );
    expect(firstModel(result).reasoning).toBe(false);
  });

  it("never overrides a user-authored reasoning:false", () => {
    const probe = { ...reasoningProbe(["low", "medium", "high"]), modelId: "deepseek-x" };
    const offConfig: ManagedConfig = {
      version: 1,
      profiles: { "endpoint-1": profile({ modelOverrides: { "deepseek-x": { reasoning: false } } }) },
    };
    const result = generateModelsConfig(
      offConfig,
      cache({ "endpoint-1": cachedProfile({ "deepseek-x": ambiguousModel("deepseek-x") }, { [probe.modelId]: probe }) }),
      runtime([builtInModel("deepseek-x", { reasoning: false })]),
    );
    expect(firstModel(result).reasoning).toBe(false);
    expect(firstModel(result).thinkingLevelMap).toBeUndefined();
  });

  it("an authored thinkingLevelMap survives promotion untouched", () => {
    const customMap = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" };
    const probe = { ...reasoningProbe(["low", "medium"]), modelId: "deepseek-x" };
    const mappedConfig: ManagedConfig = {
      version: 1,
      profiles: { "endpoint-1": profile({ modelOverrides: { "deepseek-x": { thinkingLevelMap: customMap } } }) },
    };
    const result = generateModelsConfig(
      mappedConfig,
      cache({ "endpoint-1": cachedProfile({ "deepseek-x": ambiguousModel("deepseek-x") }, { [probe.modelId]: probe }) }),
      runtime([builtInModel("deepseek-x", { reasoning: false })]),
    );
    expect(firstModel(result).thinkingLevelMap).toEqual(customMap);
  });

  it("manual reasoningEfforts win over promotion", () => {
    const probe = { ...reasoningProbe(["low", "medium", "high", "xhigh"]), modelId: "deepseek-x" };
    const manualConfig: ManagedConfig = {
      version: 1,
      profiles: { "endpoint-1": profile({ reasoningEfforts: ["low"] }) },
    };
    const result = generateModelsConfig(
      manualConfig,
      cache({ "endpoint-1": cachedProfile({ "deepseek-x": ambiguousModel("deepseek-x") }, { [probe.modelId]: probe }) }),
      runtime([builtInModel("deepseek-x", { reasoning: false })]),
    );
    const generated = firstModel(result);
    expect(generated.reasoning).toBe(true);
    for (const level of Object.keys(generated.thinkingLevelMap!)) expect(generated.thinkingLevelMap![level]).toBe("low");
  });
});
