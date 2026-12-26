import { describe, expect, it } from "vitest";
import { EndpointManagerSessionOverlay } from "../src/endpoint-manager.js";
import { normalizeQueueConfig } from "../src/queue-config.js";
import { overlayHeightBudget } from "../src/tui.js";
import type {
  CachedProfile,
  DiscoveryCache,
  DoctorIssue,
  EndpointManagerData,
  EndpointManagerOperations,
  EndpointProfile,
  EndpointSaveResult,
  ModelsConfig,
} from "../src/types.js";

const DOWN = "\x1b[B";

function editableProfile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "p",
    enabled: true,
    name: "Profile",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "unused",
    discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m"] },
    modelPolicy: { mode: "includeAll", exclude: [] },
    ...overrides,
  };
}

function cachedProfile(models: string[]): CachedProfile {
  return {
    refreshedAt: "2026-12-19T00:00:00.000Z",
    endpointModels: models.map((id) => ({ id, available: true })),
    models: Object.fromEntries(models.map((id) => [id, { id, name: id, available: true, candidates: [] }])),
    warnings: [],
  };
}

function makeOverlay(
  profile: EndpointProfile,
  onSave: (profile: EndpointProfile) => void,
  options: {
    profiles?: Record<string, EndpointProfile>;
    cacheProfiles?: Record<string, CachedProfile>;
    custom?: ModelsConfig;
    doctorIssues?: DoctorIssue[];
    registeredProviderModels?: Record<string, string[]>;
  } = {},
): EndpointManagerSessionOverlay {
  const configProfiles = { p: profile, ...options.profiles };
  const cache: DiscoveryCache = { version: 1, profiles: options.cacheProfiles ?? {} };
  const data: EndpointManagerData = {
    config: { version: 1, profiles: configProfiles },
    cache,
    ...(options.custom ? { custom: options.custom } : {}),
    ...(options.registeredProviderModels !== undefined ? { registeredProviderModels: options.registeredProviderModels } : {}),
    doctor: { issues: options.doctorIssues ?? [] } as never,
    runtimeApis: ["openai-completions", "openai-responses", "anthropic-messages"],
  };
  const operations = {
    saveProfile: async (next: EndpointProfile): Promise<EndpointSaveResult> => {
      onSave(next);
      return {
        data: { ...data, config: { version: 1, profiles: { ...configProfiles, [next.id]: next } } },
        profileId: next.id,
        modelCount: 1,
      };
    },
  } as unknown as EndpointManagerOperations;
  return new EndpointManagerSessionOverlay({
    tui: { requestRender: () => undefined } as never,
    data,
    operations,
    done: () => undefined,
  });
}

function openFallbackSubview(overlay: EndpointManagerSessionOverlay): void {
  overlay.handleInput("e");
  for (let step = 0; step < 40; step++) {
    if (overlay.render(110).join("\n").includes("→ Provider Fallback")) break;
    overlay.handleInput("j");
  }
  expect(overlay.render(110).join("\n")).toContain("→ Provider Fallback");
  overlay.handleInput("\r");
  expect(overlay.render(110).join("\n")).toContain("Provider Fallback · p");
}

function clearInput(overlay: EndpointManagerSessionOverlay, chars = 80): void {
  for (let i = 0; i < chars; i++) overlay.handleInput("\x7f");
}

describe("Endpoint Manager provider fallback editor", () => {
  it("adds targets from the provider and model pickers, edits with preselection, and preserves nested model ids", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile();
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; }, {
      profiles: {
        tokenrouter: editableProfile({
          id: "tokenrouter",
          name: "TokenRouter",
          discovery: { mode: "manual", modelsPath: "/models", modelIds: ["deepseek/deepseek-v4.1-flash"] },
        }),
        selfhosted: editableProfile({
          id: "selfhosted",
          name: "Self Hosted",
          discovery: { mode: "manual", modelsPath: "/models", modelIds: ["qwen3", "qwen3-coder"] },
        }),
      },
      cacheProfiles: {
        tokenrouter: cachedProfile(["deepseek/deepseek-v4.1-flash"]),
        selfhosted: cachedProfile(["qwen3", "qwen3-coder"]),
      },
      registeredProviderModels: {
        p: ["m"],
        tokenrouter: ["deepseek/deepseek-v4.1-flash"],
        selfhosted: ["qwen3", "qwen3-coder"],
      },
    });
    openFallbackSubview(overlay);
    expect(overlay.render(110).join("\n")).toContain("(no targets yet)");

    // Picker add: filter the provider list, choose TokenRouter, then its model.
    overlay.handleInput("a");
    let view = overlay.render(110).join("\n");
    expect(view).toContain("Select provider");
    expect(view).toContain("TokenRouter");
    expect(view).toContain("tokenrouter · 1 model");
    expect(view).toContain("Self Hosted");
    overlay.handleInput("tok");
    view = overlay.render(110).join("\n");
    expect(view).toContain("search: tok");
    expect(view).toContain("TokenRouter");
    expect(view).not.toContain("selfhosted · 2 models");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("Select model · TokenRouter");
    expect(view).toContain("deepseek/deepseek-v4.1-flash");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("Off · 1 saved target");
    expect(view).toContain("tokenrouter/deepseek/deepseek-v4.1-flash");

    // Second target from the picker; adding does not silently enable fallback.
    overlay.handleInput("a");
    overlay.handleInput("self");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Select model · Self Hosted");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Off · 2 saved targets");

    // Selection is on the second target after adding; move up to Enabled and toggle it on.
    overlay.handleInput("k");
    overlay.handleInput("k");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("On · 2 targets");

    // Select target 1 and move it below target 2.
    overlay.handleInput("j");
    overlay.handleInput("J");
    view = overlay.render(110).join("\n");
    expect(view.indexOf("selfhosted/qwen3")).toBeLessThan(view.indexOf("tokenrouter/deepseek/deepseek-v4.1-flash"));
    expect(view).toContain("→ 2.");
    expect(view).toContain("tokenrouter/deepseek/deepseek-v4.1-flash");

    // Edit the selfhosted target through the picker: provider and model are preselected.
    overlay.handleInput("k");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("Select provider");
    expect(view).toContain("→ Self Hosted");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("Select model · Self Hosted");
    expect(view).toContain("→ qwen3");
    overlay.handleInput(DOWN);
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("selfhosted/qwen3-coder");
    expect(view).not.toMatch(/selfhosted\/qwen3(?!-coder)/);

    // Open target 2 with preselection, then cancel both pickers without changing it.
    overlay.handleInput("j");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("Select provider");
    expect(view).toContain("→ TokenRouter");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("Select model · TokenRouter");
    expect(view).toContain("→ deepseek/deepseek-v4.1-flash");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x1b");
    view = overlay.render(110).join("\n");
    expect(view).toContain("tokenrouter/deepseek/deepseek-v4.1-flash");

    // Remove the first target, keeping the nested model id target.
    overlay.handleInput("k");
    overlay.handleInput("x");
    view = overlay.render(110).join("\n");
    expect(view).not.toContain("selfhosted/qwen3-coder");
    expect(view).toContain("tokenrouter/deepseek/deepseek-v4.1-flash");
    expect(view).toContain("On · 1 target");

    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.fallback).toEqual({
      enabled: true,
      targets: [{ provider: "tokenrouter", model: "deepseek/deepseek-v4.1-flash" }],
    });
  });

  it("keeps manual provider/model entry behind m for malformed and duplicate targets", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile({
      fallback: {
        enabled: true,
        targets: [
          { provider: "a", model: "m" },
          { provider: "b", model: "m" },
        ],
      },
    });
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    openFallbackSubview(overlay);
    expect(overlay.render(110).join("\n")).toContain("On · 2 targets");

    overlay.handleInput("a");
    let view = overlay.render(110).join("\n");
    expect(view).toContain("Select provider");
    expect(view).toContain("+ Manual provider/model entry…");
    overlay.handleInput("\r");
    overlay.handleInput("not-a-target");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("must use provider/model format");
    expect(view).toContain("1.   a/m");
    expect(view).toContain("2.   b/m");
    expect(view).not.toContain("+ Add target        not-a-target");

    overlay.handleInput("a");
    overlay.handleInput("\r");
    overlay.handleInput("a/m");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("duplicate fallback target");
    expect(view).toContain("1.   a/m");
    expect(view).toContain("2.   b/m");

    // Move to Enabled (selection stayed on the add row) and turn fallback off.
    overlay.handleInput("k");
    overlay.handleInput("k");
    overlay.handleInput("k");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Off · 2 saved targets");

    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.fallback).toEqual({
      enabled: false,
      targets: [
        { provider: "a", model: "m" },
        { provider: "b", model: "m" },
      ],
    });
  });

  it("lists only registered providers with enabled models and keeps disabled state when adding", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile();
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; }, {
      profiles: {
        backup: editableProfile({
          id: "backup",
          name: "Backup Provider",
          discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m1", "m2", "m3"] },
          modelPolicy: { mode: "includeAll", exclude: ["m3"] },
        }),
        stale: editableProfile({
          id: "stale",
          name: "Stale Cache Provider",
          discovery: { mode: "manual", modelsPath: "/models", modelIds: ["s1", "s2"] },
        }),
        only: editableProfile({
          id: "only",
          name: "Include Only Provider",
          discovery: { mode: "manual", modelsPath: "/models", modelIds: ["on", "off"] },
          modelPolicy: { mode: "includeOnly", include: ["on"] },
        }),
        off: editableProfile({
          id: "off",
          name: "Disabled Provider",
          enabled: false,
          discovery: { mode: "manual", modelsPath: "/models", modelIds: ["x"] },
        }),
      },
      cacheProfiles: {
        backup: cachedProfile(["m1", "m2", "m3"]),
        stale: cachedProfile(["s1", "s2"]),
        only: cachedProfile(["on", "off"]),
        off: cachedProfile(["x"]),
      },
      registeredProviderModels: {
        p: ["m"],
        backup: ["m1", "m2"],
        stale: ["s1"],
        only: ["on"],
        off: ["x"],
      },
    });
    openFallbackSubview(overlay);
    overlay.handleInput("a");
    let view = overlay.render(110).join("\n");
    expect(view).toContain("Backup Provider");
    expect(view).toContain("Include Only Provider");
    expect(view).toContain("Stale Cache Provider");
    expect(view).not.toContain("Disabled Provider");
    expect(view).not.toContain("Profile ·");
    expect(view).not.toContain("off · 1 model");

    // Excluded model m3 is hidden; the picker lists only enabled registered models.
    overlay.handleInput("backup");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("m1");
    expect(view).toContain("m2");
    expect(view).not.toContain("m3");
    expect(view).toContain("Only registered enabled models from saved config are listed");
    overlay.handleInput("\x1b");
    overlay.handleInput("stale");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("s1");
    expect(view).not.toContain("s2");
    overlay.handleInput("\x1b");
    overlay.handleInput("only");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("on");
    expect(view).not.toContain(" off");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x1b");
    expect(overlay.render(110).join("\n")).toContain("(no targets yet)");

    overlay.handleInput("a");
    overlay.handleInput("backup");
    overlay.handleInput("\r");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("Off · 1 saved target");
    expect(view).toContain("backup/m1");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.fallback).toEqual({ enabled: false, targets: [{ provider: "backup", model: "m1" }] });
  });

  it("groups queued mixed-API aliases under one provider and saves each model's physical provider id", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile();
    const queued = editableProfile({
      id: "queued",
      name: "Queued Provider",
      api: "openai-completions",
      queue: normalizeQueueConfig({ enabled: true }, "queued"),
      modelOverrides: { m2: { api: "openai-responses" } },
      discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m1", "m2"] },
    });
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; }, {
      profiles: { queued },
      cacheProfiles: { queued: cachedProfile(["m1", "m2"]) },
      registeredProviderModels: { p: ["m"], queued: ["m1"], "queued--openai-responses": ["m2"] },
    });
    openFallbackSubview(overlay);
    overlay.handleInput("a");
    let view = overlay.render(110).join("\n");
    expect(view.match(/Queued Provider/g)).toHaveLength(1);
    expect(view).toContain("queued · 2 models");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Select model · Queued Provider");
    overlay.handleInput(DOWN);
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("queued--openai-responses/m2");

    overlay.handleInput("a");
    overlay.handleInput("\r");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("queued/m1");

    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.fallback).toEqual({
      enabled: false,
      targets: [
        { provider: "queued--openai-responses", model: "m2" },
        { provider: "queued", model: "m1" },
      ],
    });
  });

  it("enforces the 16-target limit", () => {
    const targets = Array.from({ length: 16 }, (_, index) => ({ provider: `p${index}`, model: "m" }));
    const overlay = makeOverlay(editableProfile({ fallback: { enabled: true, targets } }), () => undefined);
    openFallbackSubview(overlay);
    expect(overlay.render(110).join("\n")).toContain("On · 16 targets");
    overlay.handleInput("a");
    let view = overlay.render(110).join("\n");
    expect(view).toContain("fallback.targets supports at most 16 targets");
    // Clear the notice and confirm the target count and summary are unchanged.
    overlay.handleInput("j");
    view = overlay.render(110).join("\n");
    expect(view).toContain("On · 16 targets");
  });

  it("keeps the 16-target fallback editor within a 20-row terminal", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", { value: 20, configurable: true });
    try {
      const targets = Array.from({ length: 16 }, (_, index) => ({ provider: `p${index}`, model: "m" }));
      const overlay = makeOverlay(editableProfile({ fallback: { enabled: true, targets } }), () => undefined);
      openFallbackSubview(overlay);
      const lines = overlay.render(110);
      expect(lines.length).toBeLessThanOrEqual(17);
      const view = lines.join("\n");
      expect(view).toContain("→ Enabled");
      expect(view).toContain("1-7 of 18");
      expect(view).toContain("esc back");
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, "rows", descriptor);
      else delete (process.stdout as { rows?: number }).rows;
    }
  });

  it("keeps the provider and model pickers within a 60x20 terminal", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", { value: 20, configurable: true });
    try {
      const models = Array.from({ length: 18 }, (_, index) => `model-${index + 1}`);
      const overlay = makeOverlay(editableProfile(), () => undefined, {
        profiles: {
          backup: editableProfile({
            id: "backup",
            name: "Backup",
            discovery: { mode: "manual", modelsPath: "/models", modelIds: models },
          }),
        },
        cacheProfiles: { backup: cachedProfile(models) },
        registeredProviderModels: { p: ["m"], backup: models },
      });
      openFallbackSubview(overlay);
      overlay.handleInput("a");
      let lines = overlay.render(60);
      expect(lines.length).toBeLessThanOrEqual(overlayHeightBudget(20));
      let view = lines.join("\n");
      expect(view).toContain("→ Backup");
      expect(view).toContain("esc back");
      overlay.handleInput("\r");
      lines = overlay.render(60);
      expect(lines.length).toBeLessThanOrEqual(overlayHeightBudget(20));
      view = lines.join("\n");
      expect(view).toContain("→ model-1");
      expect(view).toContain("esc back");
      overlay.handleInput("x");
      lines = overlay.render(60);
      expect(lines.length).toBeLessThanOrEqual(overlayHeightBudget(20));
      expect(lines.join("\n")).toContain("esc back");
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, "rows", descriptor);
      else delete (process.stdout as { rows?: number }).rows;
    }
  });

  it("filters providers and models character by character without hijacking m for manual entry", () => {
    let savedProfile: EndpointProfile | undefined;
    const overlay = makeOverlay(editableProfile(), (profile) => { savedProfile = profile; }, {
      profiles: {
        mistral: editableProfile({
          id: "mistral",
          name: "Mistral Proxy",
          discovery: { mode: "manual", modelsPath: "/models", modelIds: ["mistral-large", "mistral-small"] },
        }),
      },
      cacheProfiles: { mistral: cachedProfile(["mistral-large", "mistral-small"]) },
      registeredProviderModels: { p: ["m"], mistral: ["mistral-large", "mistral-small"] },
    });
    openFallbackSubview(overlay);
    overlay.handleInput("a");
    for (const char of "mistral") overlay.handleInput(char);
    let view = overlay.render(110).join("\n");
    expect(view).toContain("Select provider");
    expect(view).toContain("search: mistral");
    expect(view).toContain("Mistral Proxy");
    expect(view).not.toContain("+ Manual provider/model entry");
    overlay.handleInput("\r");
    for (const char of "large") overlay.handleInput(char);
    view = overlay.render(110).join("\n");
    expect(view).toContain("Select model · Mistral Proxy");
    expect(view).toContain("search: large");
    expect(view).toContain("mistral-large");
    expect(view).not.toContain("mistral-small");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("mistral/mistral-large");
    overlay.handleInput("\x13");
    return new Promise<void>((resolve) => setTimeout(() => {
      expect(savedProfile?.fallback).toEqual({ enabled: false, targets: [{ provider: "mistral", model: "mistral-large" }] });
      resolve();
    }, 0));
  });

  it("treats a missing Pi registry snapshot differently from an empty snapshot", () => {
    const profiles = {
      backup: editableProfile({
        id: "backup",
        name: "Backup Provider",
        discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m1"] },
      }),
    };
    const cacheProfiles = { backup: cachedProfile(["m1"]) };

    const emptyOverlay = makeOverlay(editableProfile(), () => undefined, {
      profiles,
      cacheProfiles,
      registeredProviderModels: {},
    });
    openFallbackSubview(emptyOverlay);
    emptyOverlay.handleInput("a");
    let view = emptyOverlay.render(110).join("\n");
    expect(view).toContain("No registered fallback providers");
    expect(view).toContain("+ Manual provider/model entry…");
    expect(view).not.toContain("Backup Provider");

    const unavailableOverlay = makeOverlay(editableProfile(), () => undefined, { profiles, cacheProfiles });
    openFallbackSubview(unavailableOverlay);
    unavailableOverlay.handleInput("a");
    view = unavailableOverlay.render(110).join("\n");
    expect(view).toContain("Backup Provider");
    expect(view).toContain("backup · 1 model");
  });

  it("treats logical and physical alias references to the same queued model as duplicates", async () => {
    let savedProfile: EndpointProfile | undefined;
    const queued = editableProfile({
      id: "queued",
      name: "Queued Provider",
      api: "openai-completions",
      queue: normalizeQueueConfig({ enabled: true }, "queued"),
      modelOverrides: { m2: { api: "openai-responses" } },
      discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m1", "m2"] },
    });
    const original = editableProfile({
      fallback: { enabled: true, targets: [{ provider: "queued", model: "m2" }] },
    });
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; }, {
      profiles: { queued },
      cacheProfiles: { queued: cachedProfile(["m1", "m2"]) },
      registeredProviderModels: { p: ["m"], queued: ["m1"], "queued--openai-responses": ["m2"] },
    });
    openFallbackSubview(overlay);
    expect(overlay.render(110).join("\n")).toContain("On · 1 target");

    // Picker entry would resolve to the same physical alias as the logical target.
    overlay.handleInput("a");
    overlay.handleInput("\r");
    overlay.handleInput(DOWN);
    overlay.handleInput("\r");
    let view = overlay.render(110).join("\n");
    expect(view).toContain("duplicate fallback target");
    expect(view).toContain("Select model · Queued Provider");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x1b");

    // Manual physical alias entry is rejected by the same canonical comparison.
    expect(overlay.render(110).join("\n")).toContain("On · 1 target");
    overlay.handleInput("m");
    overlay.handleInput("queued--openai-responses/m2");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("duplicate fallback target");
    expect(view).toContain("1.   queued/m2");

    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.fallback).toEqual({ enabled: true, targets: [{ provider: "queued", model: "m2" }] });
  });

  it("cancelling a picker or edit leaves the original fallback untouched", () => {
    const original = editableProfile({
      fallback: { enabled: true, targets: [{ provider: "a", model: "m" }] },
    });
    const overlay = makeOverlay(original, () => undefined, {
      profiles: { a: editableProfile({ id: "a", name: "A", discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m"] } }) },
      cacheProfiles: { a: cachedProfile(["m"]) },
      registeredProviderModels: { p: ["m"], a: ["m"] },
    });
    openFallbackSubview(overlay);
    overlay.handleInput("j");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Select provider");
    overlay.handleInput("\x1b");
    expect(overlay.render(110).join("\n")).toContain("a/m");
    overlay.handleInput("m");
    clearInput(overlay);
    overlay.handleInput("b/m");
    overlay.handleInput("\x1b");
    expect(overlay.render(110).join("\n")).toContain("a/m");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x1b");
    expect(original.fallback).toEqual({ enabled: true, targets: [{ provider: "a", model: "m" }] });
  });
});
