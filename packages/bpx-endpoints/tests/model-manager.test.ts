import { describe, expect, it } from "vitest";
import { ModelManagerOverlay, type ModelOverlayAction } from "../src/tui.js";
import type { CachedModel, ModelConfig, ParameterSourceCandidate } from "../src/types.js";

const DOWN = "\x1b[B";
const UP = "\x1b[A";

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

function candidate(
  sourceId: string,
  sourceType: "pi-built-in" | "models.dev" | "endpoint-metadata" | "generated-default",
  provider: string | undefined,
  base = model(sourceId.split(":").pop() ?? "m"),
): ParameterSourceCandidate {
  return {
    sourceId,
    sourceType,
    ...(provider ? { provider } : {}),
    modelId: base.id,
    match: "exact",
    model: base,
  };
}

function cached(id: string, candidates: ParameterSourceCandidate[], available = true): CachedModel {
  return { id, name: id, available, candidates };
}

function profile(overrides: Record<string, unknown> = {}) {
  return {
    id: "p",
    enabled: true,
    name: "Profile",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    discovery: { mode: "endpoint" as const, modelsPath: "/models" },
    modelPolicy: { mode: "includeAll" as const, exclude: [] as string[] },
    ...overrides,
  } as never;
}

interface Harness {
  overlay: ModelManagerOverlay;
  actions: ModelOverlayAction[];
  render(width?: number): string;
}

function makeOverlay(input: {
  profile?: unknown;
  models: Record<string, CachedModel>;
  modelOverrides?: Record<string, Partial<ModelConfig>>;
  profileOverrides?: Record<string, Partial<ModelConfig>>;
  globalModelOverrides?: Record<string, Partial<ModelConfig>>;
  runtimeApis?: string[];
  initialState?: { selected?: number; query?: string; filter?: "all" | "included" | "excluded" | "unavailable" | "missing-source" | "overridden" };
  reasoning?: Record<string, unknown>;
}): Harness {
  const actions: ModelOverlayAction[] = [];
  const cache = {
    refreshedAt: "2026-12-19T00:00:00.000Z",
    endpointModels: Object.keys(input.models).map((id) => ({ id })),
    models: input.models,
    warnings: [],
    ...(input.reasoning ? { reasoning: input.reasoning } : {}),
  };
  const overlay = new ModelManagerOverlay({
    profile: (input.profile ?? profile({ modelOverrides: input.profileOverrides })) as never,
    cache: cache as never,
    initialState: input.initialState,
    runtimeApis: input.runtimeApis ?? ["openai-completions", "openai-responses", "anthropic-messages"],
    globalModelOverrides: input.globalModelOverrides,
    modelOverrides: input.modelOverrides,
    onAction: (action) => actions.push(action),
  });
  return { overlay, actions, render: (width = 110) => overlay.render(width).join("\n") };
}

function moveDown(h: Harness, times = 1): void {
  for (let i = 0; i < times; i += 1) h.overlay.handleInput(DOWN);
}

function moveUp(h: Harness, times = 1): void {
  for (let i = 0; i < times; i += 1) h.overlay.handleInput(UP);
}

function clearInput(h: Harness, viaKey: (data: string) => void, chars = 30): void {
  for (let i = 0; i < chars; i += 1) viaKey("\x7f");
}

describe("ModelManagerOverlay list detail and filters", () => {
  it("renders selected model context, source, override count and override badge", () => {
    const models = {
      a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]),
      d: cached("d", [
        candidate("pi:test:d", "pi-built-in", "test", model("d", { contextWindow: 64000, maxTokens: 4096 })),
        candidate("models-dev:deepseek:d", "models.dev", "deepseek", model("d")),
      ]),
    };
    const h = makeOverlay({
      models,
      initialState: { selected: 1 },
      modelOverrides: { d: { contextWindow: 100000, compat: { x: true } } as Partial<ModelConfig> },
    });
    const view = h.render();
    expect(view).toContain("→");
    expect(view).toContain("d");
    expect(view).toContain("ctx 100k");
    expect(view).toContain("max 4.1k");
    expect(view).toContain("source pi:test:d");
    expect(view).toContain("2 overrides: contextWindow, compat");
    expect(view).toContain("*2");
  });

  it("cycles filter presets including unavailable, missing-source and overridden", () => {
    const models = {
      a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]),
      b: cached("b", [candidate("generated-default", "generated-default", undefined, model("b"))]),
      c: cached("c", [candidate("pi:test:c", "pi-built-in", "test", model("c"))], false),
      d: cached("d", [candidate("pi:test:d", "pi-built-in", "test", model("d"))]),
    };
    const h = makeOverlay({
      models,
      modelOverrides: { d: { contextWindow: 64000 } as Partial<ModelConfig> },
      initialState: { filter: "included" },
    });
    // included -> excluded -> unavailable -> missing-source -> overridden
    expect(h.render()).toContain("filter included");
    h.overlay.handleInput("\x06"); // ctrl+f
    expect(h.render()).toContain("filter excluded");
    h.overlay.handleInput("\x06");
    let view = h.render();
    expect(view).toContain("filter unavailable");
    expect(view).toContain("c");
    expect(view).not.toContain("✓ a");
    h.overlay.handleInput("\x06");
    view = h.render();
    expect(view).toContain("filter missing-source");
    expect(view).toContain("b");
    h.overlay.handleInput("\x06");
    view = h.render();
    expect(view).toContain("filter overridden");
    expect(view).toContain("d");
    h.overlay.handleInput("\x06");
    expect(h.render()).toContain("filter all");
  });

  it("marks models with ctrl+g and shows the marked count", () => {
    const models = {
      a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]),
      b: cached("b", [candidate("pi:test:b", "pi-built-in", "test", model("b"))]),
    };
    const h = makeOverlay({ models });
    h.overlay.handleInput("\x07"); // ctrl+g
    let view = h.render();
    expect(view).toContain("1 marked");
    expect(view).toContain("* ");
    moveDown(h);
    h.overlay.handleInput("\x07");
    view = h.render();
    expect(view).toContain("2 marked");
    h.overlay.handleInput("\x07");
    expect(h.render()).toContain("1 marked");
  });
});

describe("ModelManagerOverlay inline fields editor", () => {
  const baseModel = model("m", {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
  });
  const baseCache = { m: cached("m", [candidate("pi:openai:m", "pi-built-in", "openai", baseModel)]) };
  const initialOverride = {
    contextWindow: 64000,
    maxTokens: 4000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 9, cacheRead: 7 },
    compat: { supportsStore: false },
    thinkingLevelMap: { high: "high" },
    inputLimits: { maxRequestBytes: 1000 },
  } as unknown as Partial<ModelConfig>;

  it("edits fields, clears per-field overrides, and emits a delta preserving advanced keys", () => {
    const h = makeOverlay({
      models: baseCache,
      profileOverrides: { m: { api: "openai-responses", contextWindow: 200000 } as Partial<ModelConfig> },
      globalModelOverrides: { "*": { maxTokens: 4096 } as Partial<ModelConfig> },
      modelOverrides: { m: initialOverride },
    });
    h.overlay.handleInput("\x05"); // ctrl+e -> fields
    let view = h.render();
    expect(view).toContain("Model Fields · p/m");
    expect(view).toContain("64000 · override");
    expect(view).toContain("openai-responses · managed override");

    // Context window override -> 150000.
    h.overlay.handleInput("\r");
    clearInput(h, (d) => h.overlay.handleInput(d));
    h.overlay.handleInput("150000");
    h.overlay.handleInput("\r");
    view = h.render();
    expect(view).toContain("150000 · override");

    // Max tokens: clear override with x, inherit wildcard 4096.
    moveDown(h);
    h.overlay.handleInput("x");
    view = h.render();
    expect(view).toContain("4096 · inherited");

    // Cost input: blank clears only cost.input, cacheRead survives later.
    moveDown(h);
    h.overlay.handleInput("\r");
    clearInput(h, (d) => h.overlay.handleInput(d));
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("$1 · inherited");

    // Reasoning row (index 4): toggle true -> inherited false (clears override).
    moveDown(h, 2);
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("No · inherited");

    // Image input row (5): toggle text+image -> text only? inherited is text -> clears.
    moveDown(h);
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("text only · inherited");

    // Model API row (6): clear managed override to inherited openai-completions.
    moveDown(h);
    h.overlay.handleInput("\r");
    view = h.render();
    expect(view).toContain("Model API Override · m");
    moveUp(h, 2);
    h.overlay.handleInput("\r");
    view = h.render();
    expect(view).toContain("openai-completions · inherited");

    // Save from fields view.
    h.overlay.handleInput("\x13");
    const save = h.actions.at(-1);
    expect(save?.type).toBe("save");
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.policy).toEqual({ mode: "includeAll", exclude: [] });
    expect(save.changes.apiChanges).toEqual({ m: null });
    expect(save.changes.overrideChanges?.m).toEqual({
      contextWindow: 150000,
      cost: { cacheRead: 7 },
      compat: { supportsStore: false },
      thinkingLevelMap: { high: "high" },
      inputLimits: { maxRequestBytes: 1000 },
    } as unknown as Partial<ModelConfig>);
    // undefined cost keys should not remain in JSON; clean check:
    const serialized = JSON.parse(JSON.stringify(save.changes.overrideChanges?.m));
    expect(serialized.cost).toEqual({ cacheRead: 7 });
    expect(serialized.contextWindow).toBe(150000);
    expect(serialized.maxTokens).toBeUndefined();
    expect(serialized.reasoning).toBeUndefined();
    expect(save.changes.overridePrevious?.m).toEqual(initialOverride);
  });

  it("requires double confirmation for reset editable fields and preserves advanced keys", () => {
    const h = makeOverlay({
      models: baseCache,
      profileOverrides: { m: { api: "openai-responses" } as Partial<ModelConfig> },
      modelOverrides: { m: initialOverride },
    });
    h.overlay.handleInput("\x05");
    h.overlay.handleInput("R");
    let view = h.render();
    expect(view).toContain("Press enter or R again");
    expect(view).toContain("64000 · override");
    h.overlay.handleInput("R");
    view = h.render();
    expect(view).toContain("Cleared editable overrides; advanced keys preserved");
    expect(view).not.toContain("64000 · override");
    expect(view).toContain("128000 · inherited");
    expect(view).toContain("openai-completions · inherited");
    h.overlay.handleInput("\x13");
    const save = h.actions.at(-1);
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.apiChanges).toEqual({ m: null });
    expect(save.changes.overrideChanges?.m).toEqual({
      cost: { cacheRead: 7 },
      compat: { supportsStore: false },
      thinkingLevelMap: { high: "high" },
      inputLimits: { maxRequestBytes: 1000 },
    });
  });

  it("supports editing model API override to another api and clearing shadowed custom exact api", () => {
    const h = makeOverlay({
      models: baseCache,
      modelOverrides: { m: { api: "openai-responses", compat: { x: true } } as Partial<ModelConfig> },
    });
    h.overlay.handleInput("\x05");
    view_contains(h.render(), "custom override");
    moveDown(h, 6);
    h.overlay.handleInput("\r");
    // Select anthropic-messages (option index 3 in runtimeApis list).
    moveDown(h, 3);
    h.overlay.handleInput("\r");
    const view = h.render();
    expect(view).toContain("anthropic-messages · managed override");
    h.overlay.handleInput("\x13");
    const save = h.actions.at(-1);
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.apiChanges).toEqual({ m: "anthropic-messages" });
    expect(save.changes.overrideChanges?.m).toEqual({ compat: { x: true } } as Partial<ModelConfig>);
  });

  it("ignores invalid numeric edits and accepts blank as inherited", () => {
    const h = makeOverlay({ models: baseCache, modelOverrides: { m: { contextWindow: 64000 } as Partial<ModelConfig> } });
    h.overlay.handleInput("\x05");
    h.overlay.handleInput("\r");
    clearInput(h, (d) => h.overlay.handleInput(d));
    h.overlay.handleInput("0");
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("must be a positive integer");
    expect(h.render()).toContain("64000 · override");
    h.overlay.handleInput("\r");
    clearInput(h, (d) => h.overlay.handleInput(d));
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("128000 · inherited");
  });
});

function view_contains(view: string, text: string): void {
  expect(view).toContain(text);
}

describe("ModelManagerOverlay batch actions", () => {
  it("includes only marked models and excludes marked models", () => {
    const models = {
      a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]),
      b: cached("b", [candidate("pi:test:b", "pi-built-in", "test", model("b"))]),
      c: cached("c", [candidate("pi:test:c", "pi-built-in", "test", model("c"))]),
    };
    const h = makeOverlay({ models });
    h.overlay.handleInput("\x07"); // mark a
    moveDown(h);
    moveDown(h);
    h.overlay.handleInput("\x07"); // mark c
    h.overlay.handleInput("\x02"); // ctrl+b batch
    expect(h.render()).toContain("Batch Actions · p");
    expect(h.render()).toContain("2 marked");
    moveDown(h); // Include only marked models (1 -> index 1)
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("Now including only 2 marked models");
    h.overlay.handleInput("\x13");
    let save = h.actions.at(-1);
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.policy).toEqual({ mode: "includeOnly", include: ["a", "c"] });

    const h2 = makeOverlay({ models, initialState: { selected: 0 } });
    h2.overlay.handleInput("\x07");
    h2.overlay.handleInput("\x02");
    moveDown(h2, 2); // Exclude marked models
    h2.overlay.handleInput("\r");
    h2.overlay.handleInput("\x13");
    save = h2.actions.at(-1);
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.policy).toEqual({ mode: "includeAll", exclude: ["a"] });
  });

  it("batch assigns parameter sources by source type/provider and reports skipped models", () => {
    const models = {
      a: cached("a", [
        candidate("pi:openai:a", "pi-built-in", "openai", model("a")),
        candidate("models-dev:deepseek:a", "models.dev", "deepseek", model("a")),
      ]),
      b: cached("b", [candidate("models-dev:deepseek:b", "models.dev", "deepseek", model("b"))]),
      c: cached("c", [
        candidate("pi:anthropic:c", "pi-built-in", "anthropic", model("c")),
        candidate("pi:old:c", "pi-built-in", "old", model("c")),
      ]),
    };
    const initialProfile = profile({
      parameterSourceSelections: { c: "pi:old:c" },
    });
    const h = makeOverlay({ profile: initialProfile, models });
    // mark a and c
    h.overlay.handleInput("\x07");
    moveDown(h, 2);
    h.overlay.handleInput("\x07");
    h.overlay.handleInput("\x02"); // batch
    moveDown(h, 6); // source-marked
    h.overlay.handleInput("\r");
    let view = h.render();
    expect(view).toContain("Parameter Source · 2 models");
    // Choose "Pi built-in / openai" (present only for a).
    for (let i = 0; i < 10 && !h.render().includes("→ Pi built-in / openai"); i += 1) h.overlay.handleInput(DOWN);
    expect(h.render()).toContain("→ Pi built-in / openai");
    h.overlay.handleInput("\r");
    view = h.render();
    expect(view).toContain("1 assigned · 1 skipped");
    h.overlay.handleInput("\x13");
    const save = h.actions.at(-1);
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.sources).toEqual({ a: "pi:openai:a", c: "pi:old:c" });
  });

  it("clears overrides with double confirmation and preserves wildcard", () => {
    const models = {
      a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]),
      b: cached("b", [candidate("pi:test:b", "pi-built-in", "test", model("b"))]),
    };
    const h = makeOverlay({
      models,
      profileOverrides: { a: { api: "openai-responses" } as Partial<ModelConfig> },
      modelOverrides: {
        "*": { maxTokens: 1000 } as Partial<ModelConfig>,
        a: { contextWindow: 64000, compat: { x: true } } as Partial<ModelConfig>,
      },
    });
    h.overlay.handleInput("\x02");
    moveDown(h, 11); // clear all
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("Press enter again");
    expect(h.render()).toContain("Clear all model overrides");
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("Cleared custom overrides");
    h.overlay.handleInput("\x13");
    const save = h.actions.at(-1);
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.overrideChanges?.a).toBeNull();
    expect(save.changes.overrideChanges?.["*"]).toBeUndefined();
    expect(save.changes.apiChanges).toEqual({ a: null });
  });
});

describe("ModelManagerOverlay help, buffering and notices", () => {
  it("opens help from list and fields without discarding pending edits", () => {
    const models = { a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]) };
    const h = makeOverlay({ models, modelOverrides: { a: { contextWindow: 64000 } as Partial<ModelConfig> } });
    h.overlay.handleInput("?");
    expect(h.render()).toContain("Help · Models · p");
    expect(h.render()).toContain("ctrl+g mark");
    h.overlay.handleInput("\x1b");
    expect(h.render()).toContain("Models · p");

    h.overlay.handleInput("\x05");
    h.overlay.handleInput("\r");
    clearInput(h, (d) => h.overlay.handleInput(d));
    h.overlay.handleInput("90000");
    h.overlay.handleInput("\r");
    h.overlay.handleInput("?");
    expect(h.render()).toContain("Help · Models · p");
    h.overlay.handleInput("\x1b");
    expect(h.render()).toContain("90000 · override");
    h.overlay.handleInput("\x1b");
    expect(h.render()).toContain("Models · p");
    expect(h.render()).toContain("● unsaved");
    h.overlay.handleInput("\x1b");
    expect(h.render()).toContain("Unsaved changes — esc again to discard");
    expect(h.actions).toHaveLength(0);
    h.overlay.handleInput("\x1b");
    expect(h.actions.at(-1)?.type).toBe("back");
  });

  it("shows parent-reported save errors and reports dirty state", () => {
    const models = { a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]) };
    const h = makeOverlay({ models });
    expect(h.overlay.hasUnsavedChanges()).toBe(false);
    h.overlay.handleInput("\x07");
    expect(h.overlay.hasUnsavedChanges()).toBe(false);
    h.overlay.handleInput("\r"); // exclude model a -> dirty policy
    expect(h.overlay.hasUnsavedChanges()).toBe(true);
    h.overlay.showNotice("Save failed: boom");
    expect(h.render()).toContain("Save failed: boom");
  });

  it("preserves single-source selection behavior", () => {
    const models = {
      a: cached("a", [
        candidate("pi:test:a", "pi-built-in", "test", model("a")),
        candidate("models-dev:ds:a", "models.dev", "deepseek", model("a")),
      ]),
    };
    const h = makeOverlay({ models });
    h.overlay.handleInput("\t");
    expect(h.render()).toContain("Parameter Source · a");
    h.overlay.handleInput(DOWN);
    h.overlay.handleInput("\r");
    expect(h.render()).toContain("source * pi:test:a");
    h.overlay.handleInput("\x13");
    const save = h.actions.at(-1);
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.sources).toEqual({ a: "pi:test:a" });
  });
});

describe("ModelManagerOverlay narrow terminal", () => {
  it("keeps list, fields, batch and help within the 85% height budget with footer visible", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", { value: 20, configurable: true });
    try {
      const models = Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => {
          const id = `model-with-a-long-name-${index}`;
          return [id, cached(id, [candidate(`pi:test:${id}`, "pi-built-in", "test", model(id))])];
        }),
      );
      const h = makeOverlay({ models, modelOverrides: { "model-with-a-long-name-0": { contextWindow: 64000 } as Partial<ModelConfig> } });
      const check = (label: string, footer = "esc back") => {
        const lines = h.overlay.render(60);
        expect(lines.length, label).toBeLessThanOrEqual(17);
        const view = lines.join("\n");
        expect(view, label).toContain("→");
        expect(view.split("\n").some((line) => line.includes(footer)), label).toBe(true);
      };
      check("list");
      // scroll to last model
      for (let i = 0; i < 11; i += 1) h.overlay.handleInput(DOWN);
      check("list last");
      // batch
      h.overlay.handleInput("\x02");
      check("batch");
      h.overlay.handleInput("\x1b");
      // fields
      h.overlay.handleInput("\x05");
      check("fields", "esc back");
      h.overlay.handleInput("\x1b");
      // help
      h.overlay.handleInput("?");
      const helpLines = h.overlay.render(60);
      expect(helpLines.length).toBeLessThanOrEqual(17);
      expect(helpLines.join("\n")).toContain("esc");
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, "rows", descriptor);
      else delete (process.stdout as { rows?: number }).rows;
    }
  });
});

describe("ModelManagerOverlay source preservation and probe key", () => {
  it("keeps saved parameter source selections for temporarily absent models across unrelated edits", () => {
    const models = { a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]) };
    const p = {
      id: "p",
      enabled: true,
      name: "Profile",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1/v1",
      discovery: { mode: "endpoint", modelsPath: "/models" },
      modelPolicy: { mode: "includeAll", exclude: [] },
      parameterSourceSelections: { a: "pi:test:a", "absent-model": "pi:test:absent-model" },
    };
    const h = makeOverlay({ profile: p, models });
    h.overlay.handleInput("\x05"); // fields
    // Context window: edit to 90000.
    h.overlay.handleInput("\r");
    clearInput(h, (d) => h.overlay.handleInput(d));
    h.overlay.handleInput("90000");
    h.overlay.handleInput("\r");
    h.overlay.handleInput("\x13"); // save
    const save = h.actions.at(-1);
    if (!save || save.type !== "save") throw new Error("missing save");
    expect(save.changes.sources).toEqual({ a: "pi:test:a", "absent-model": "pi:test:absent-model" });
    expect(save.changes.overrideChanges).toEqual({ a: { contextWindow: 90000 } });
  });

  it("emits probe reasoning for openai-responses profiles on ctrl+r", () => {
    const models = { a: cached("a", [candidate("pi:test:a", "pi-built-in", "test", model("a"))]) };
    const p = {
      id: "p",
      enabled: true,
      name: "Profile",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:1/v1",
      discovery: { mode: "endpoint", modelsPath: "/models" },
      modelPolicy: { mode: "includeAll", exclude: [] },
    };
    const h = makeOverlay({ profile: p, models });
    h.overlay.handleInput("\x12");
    const action = h.actions.at(-1);
    expect(action?.type).toBe("probeReasoning");
  });
});

describe("ModelManagerOverlay readable model list", () => {
  it("shows full long model ids and full selected source instead of truncating both columns", () => {
    const longId = "deepseek/deepseek-v4.1-flash-abliterated";
    const sourceId = "models-dev:nano-gpt:deepseek/deepseek-v4.1-flash-abliterated";
    const models = {
      [longId]: cached(longId, [candidate(sourceId, "models.dev", "nano-gpt", model(longId))]),
    };
    const h = makeOverlay({ models });
    const view = h.render(104);
    expect(view).toContain(longId);
    expect(view).toContain("dev/nano-gpt");
    expect(view).toContain(`source ${sourceId}`);
    expect(view).not.toContain("…");
  });
});
