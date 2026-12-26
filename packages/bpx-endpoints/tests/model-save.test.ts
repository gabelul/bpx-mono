import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { saveModelChanges } from "../src/command.js";
import { getConfigPaths, loadManagedConfig, loadModelsConfig } from "../src/io.js";
import type { EndpointProfile, ManagedConfig, ModelsConfig } from "../src/types.js";

interface Harness {
  agentDir: string;
  pi: unknown;
  ctx: unknown;
  registered: Map<string, unknown>;
}

let harness: Harness | undefined;
let previousAgentDir: string | undefined;

function baseProfile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "p",
    enabled: true,
    name: "Profile",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "unused",
    discovery: { mode: "endpoint", modelsPath: "/models" },
    modelPolicy: { mode: "includeAll", exclude: [] },
    parameterSourceSelections: { m1: "pi:test:m1", absent: "pi:test:absent" },
    ...overrides,
  };
}

async function writeInitialState(agentDir: string, customOverride?: (custom: ModelsConfig) => void): Promise<void> {
  await mkdir(join(agentDir, "bpx-endpoints"), { recursive: true });
  const managed: ManagedConfig = { version: 1, profiles: { p: baseProfile() } };
  await writeFile(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed, null, 2));
  const cache = {
    version: 1,
    profiles: {
      p: {
        refreshedAt: "2026-12-26T00:00:00.000Z",
        endpointModels: [{ id: "m1", available: true }],
        warnings: [],
        models: {
          m1: {
            id: "m1",
            name: "m1",
            available: true,
            candidates: [
              {
                sourceId: "pi:test:m1",
                sourceType: "pi-built-in",
                provider: "test",
                modelId: "m1",
                match: "exact",
                model: {
                  id: "m1",
                  name: "m1",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128000,
                  maxTokens: 8192,
                },
              },
              {
                sourceId: "models-dev:deepseek:m1",
                sourceType: "models.dev",
                provider: "deepseek",
                modelId: "m1",
                match: "exact",
                model: {
                  id: "m1",
                  name: "m1",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128000,
                  maxTokens: 8192,
                },
              },
            ],
          },
        },
      },
    },
  };
  await writeFile(join(agentDir, "bpx-endpoints", "cache.json"), JSON.stringify(cache, null, 2));
  const custom: ModelsConfig = {
    providers: {
      p: {
        headers: { "x-provider": "keep" },
        modelOverrides: {
          "*": { maxTokens: 1000 },
          m1: { contextWindow: 64000, compat: { supportsStore: false } },
          other: { maxTokens: 55 },
        },
      },
      q: { modelOverrides: { x: { maxTokens: 1 } } },
    },
  };
  customOverride?.(custom);
  await writeFile(join(agentDir, "bpx-endpoints", "models.custom.json"), JSON.stringify(custom, null, 2));
  await writeFile(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify({ providers: {} }, null, 2));
}

beforeEach(async () => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "bpx-model-save-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const registered = new Map<string, unknown>();
  const pi = {
    registerProvider: (id: string, config: unknown) => { registered.set(id, config); },
    unregisterProvider: (id: string) => { registered.delete(id); },
  };
  const ctx = {
    ui: { notify: () => undefined },
    modelRegistry: { getAll: () => [] },
  };
  harness = { agentDir, pi, ctx, registered };
  await writeInitialState(agentDir);
});

afterEach(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (harness) await rm(harness.agentDir, { recursive: true, force: true });
  harness = undefined;
});

async function readManaged(): Promise<ManagedConfig> {
  const agentDir = harness!.agentDir;
  return JSON.parse(await readFile(join(agentDir, "bpx-endpoints.json"), "utf8")) as ManagedConfig;
}

async function readCustom(): Promise<ModelsConfig> {
  const agentDir = harness!.agentDir;
  return JSON.parse(await readFile(join(agentDir, "bpx-endpoints", "models.custom.json"), "utf8")) as ModelsConfig;
}

describe("saveModelChanges disk persistence", () => {
  it("persists policy-only and source-only changes and clearing the last source", async () => {
    const { pi, ctx } = harness!;
    await saveModelChanges(pi as never, ctx as never, "p", {
      policy: { mode: "includeOnly", include: ["m1"] },
      sources: { m1: "pi:test:m1", absent: "pi:test:absent" },
    });
    let managed = await readManaged();
    expect(managed.profiles.p!.modelPolicy).toEqual({ mode: "includeOnly", include: ["m1"] });
    expect(managed.profiles.p!.parameterSourceSelections).toEqual({ m1: "pi:test:m1", absent: "pi:test:absent" });

    await saveModelChanges(pi as never, ctx as never, "p", {
      policy: { mode: "includeOnly", include: ["m1"] },
      sources: { m1: "models-dev:deepseek:m1", absent: "pi:test:absent" },
    });
    managed = await readManaged();
    expect(managed.profiles.p!.modelPolicy).toEqual({ mode: "includeOnly", include: ["m1"] });
    expect(managed.profiles.p!.parameterSourceSelections).toEqual({ m1: "models-dev:deepseek:m1", absent: "pi:test:absent" });

    await saveModelChanges(pi as never, ctx as never, "p", {
      policy: { mode: "includeOnly", include: ["m1"] },
      sources: {},
    });
    managed = await readManaged();
    expect(managed.profiles.p!.parameterSourceSelections).toBeUndefined();
  });

  it("writes custom override and managed API deltas while preserving wildcard, unknown fields and other providers", async () => {
    const { pi, ctx } = harness!;
    const changes = {
      policy: { mode: "includeAll" as const, exclude: [] },
      sources: { m1: "pi:test:m1", absent: "pi:test:absent" },
      overrideChanges: { m1: { contextWindow: 150000, compat: { supportsStore: false }, inputLimits: { maxRequestBytes: 1234 } } as never },
      overridePrevious: { m1: { contextWindow: 64000, compat: { supportsStore: false } } as never },
      apiChanges: { m1: "openai-responses" as string | null },
    };
    await saveModelChanges(pi as never, ctx as never, "p", changes);
    const custom = await readCustom();
    expect(custom.providers.p!.headers).toEqual({ "x-provider": "keep" });
    expect(custom.providers.p!.modelOverrides!["*"]).toEqual({ maxTokens: 1000 });
    expect(custom.providers.p!.modelOverrides!.m1).toEqual({
      contextWindow: 150000,
      compat: { supportsStore: false },
      inputLimits: { maxRequestBytes: 1234 },
    });
    expect(custom.providers.p!.modelOverrides!.other).toEqual({ maxTokens: 55 });
    expect(custom.providers.q!.modelOverrides!.x).toEqual({ maxTokens: 1 });
    const managed = await readManaged();
    expect(managed.profiles.p!.modelOverrides).toEqual({ m1: { api: "openai-responses" } });
    expect(managed.profiles.p!.parameterSourceSelections).toEqual({ m1: "pi:test:m1", absent: "pi:test:absent" });
    expect(harness!.registered.has("p")).toBe(true);
  });

  it("rejects stale custom override deltas without writing either file", async () => {
    const { pi, ctx } = harness!;
    const managedBefore = await readFile(join(harness!.agentDir, "bpx-endpoints.json"), "utf8");
    const customBefore = await readFile(join(harness!.agentDir, "bpx-endpoints", "models.custom.json"), "utf8");
    await expect(
      saveModelChanges(pi as never, ctx as never, "p", {
        policy: { mode: "includeAll", exclude: [] },
        sources: {},
        overrideChanges: { m1: { maxTokens: 42 } as never },
        overridePrevious: { m1: { contextWindow: 999 } as never },
      }),
    ).rejects.toThrow(/changed for p\/m1/);
    expect(await readFile(join(harness!.agentDir, "bpx-endpoints.json"), "utf8")).toBe(managedBefore);
    expect(await readFile(join(harness!.agentDir, "bpx-endpoints", "models.custom.json"), "utf8")).toBe(customBefore);
  });

  it("throws on missing profile or invalid managed config instead of reporting a silent success", async () => {
    const { pi, ctx } = harness!;
    await expect(
      saveModelChanges(pi as never, ctx as never, "missing", {
        policy: { mode: "includeAll", exclude: [] },
        sources: {},
      }),
    ).rejects.toThrow(/Profile missing not found/);

    await writeFile(join(harness!.agentDir, "bpx-endpoints.json"), "{not json");
    await expect(
      saveModelChanges(pi as never, ctx as never, "p", {
        policy: { mode: "includeAll", exclude: [] },
        sources: {},
      }),
    ).rejects.toThrow();
    expect(getConfigPaths().config).toContain("bpx-endpoints.json");
    expect((await loadManagedConfig(getConfigPaths())).error).toBeDefined();
    expect((await loadModelsConfig(getConfigPaths().custom)).error).toBeUndefined();
  });
});
