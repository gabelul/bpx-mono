import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { saveEndpointProfile } from "../src/command.js";
import { getConfigPaths, loadManagedConfig } from "../src/io.js";
import type { DiscoveryCache, EndpointProfile, ManagedConfig, ModelsConfig } from "../src/types.js";

interface Harness {
  agentDir: string;
  pi: unknown;
  ctx: unknown;
  registered: Map<string, unknown>;
}

let harness: Harness | undefined;
let previousAgentDir: string | undefined;

function endpointProfile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "p",
    enabled: true,
    name: "Profile",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "unused",
    discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m1", "m2", "m3"] },
    modelPolicy: { mode: "includeAll", exclude: [] },
    ...overrides,
  };
}

function cachedModels(ids: string[]): DiscoveryCache["profiles"][string] {
  return {
    refreshedAt: "2026-12-26T00:00:00.000Z",
    endpointModels: ids.map((id) => ({ id, available: true })),
    models: Object.fromEntries(ids.map((id) => [id, { id, name: id, available: true, candidates: [] }])),
    warnings: [],
  };
}

async function writeState(agentDir: string, profiles: Record<string, EndpointProfile>, cacheProfiles: Record<string, DiscoveryCache["profiles"][string]>): Promise<void> {
  await mkdir(join(agentDir, "bpx-endpoints"), { recursive: true });
  const managed: ManagedConfig = { version: 1, profiles };
  await writeFile(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed, null, 2));
  const cache: DiscoveryCache = { version: 1, profiles: cacheProfiles };
  await writeFile(join(agentDir, "bpx-endpoints", "cache.json"), JSON.stringify(cache, null, 2));
  const custom: ModelsConfig = { providers: {} };
  await writeFile(join(agentDir, "bpx-endpoints", "models.custom.json"), JSON.stringify(custom, null, 2));
  await writeFile(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify({ providers: {} }, null, 2));
  await writeFile(
    join(agentDir, "bpx-endpoints", "models.dev.json"),
    JSON.stringify({ version: 1, fetchedAt: new Date().toISOString(), records: [] }, null, 2),
  );
}

beforeEach(async () => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "bpx-endpoint-save-"));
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
});

afterEach(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (harness) await rm(harness.agentDir, { recursive: true, force: true });
  harness = undefined;
});

async function readManaged(): Promise<ManagedConfig> {
  return JSON.parse(await readFile(join(harness!.agentDir, "bpx-endpoints.json"), "utf8")) as ManagedConfig;
}

async function readGeneratedModels(providerId: string): Promise<string[]> {
  const generated = JSON.parse(await readFile(join(harness!.agentDir, "bpx-endpoints", "models.generated.json"), "utf8")) as ModelsConfig;
  return (generated.providers[providerId]?.models ?? []).map((model) => model.id);
}

describe("saveEndpointProfile model policy preservation", () => {
  it("keeps includeAll exclusions and generated models when editing the provider", async () => {
    const { pi, ctx } = harness!;
    const original = endpointProfile({ modelPolicy: { mode: "includeAll", exclude: ["m2"] } });
    await writeState(harness!.agentDir, { p: original }, { p: cachedModels(["m1", "m2", "m3"]) });

    const edited = { ...original, name: "Renamed Provider" };
    await saveEndpointProfile(pi as never, ctx as never, edited, "p", undefined, new AbortController().signal);

    const managed = await readManaged();
    expect(managed.profiles.p!.name).toBe("Renamed Provider");
    expect(managed.profiles.p!.modelPolicy).toEqual({ mode: "includeAll", exclude: ["m2"] });
    expect(await readGeneratedModels("p")).toEqual(["m1", "m3"]);
    expect((await loadManagedConfig(getConfigPaths())).value?.profiles.p!.modelPolicy).toEqual({ mode: "includeAll", exclude: ["m2"] });
  });

  it("keeps includeOnly selections when editing the provider or an unrelated endpoint", async () => {
    const { pi, ctx } = harness!;
    const p = endpointProfile({ modelPolicy: { mode: "includeOnly", include: ["m1", "m3"] } });
    const q = endpointProfile({
      id: "q",
      name: "Other",
      discovery: { mode: "manual", modelsPath: "/models", modelIds: ["x"] },
      modelPolicy: { mode: "includeAll", exclude: [] },
    });
    await writeState(harness!.agentDir, { p, q }, { p: cachedModels(["m1", "m2", "m3"]), q: cachedModels(["x"]) });

    await saveEndpointProfile(pi as never, ctx as never, { ...p, name: "Edited P" }, "p", undefined, new AbortController().signal);
    let managed = await readManaged();
    expect(managed.profiles.p!.modelPolicy).toEqual({ mode: "includeOnly", include: ["m1", "m3"] });
    expect(await readGeneratedModels("p")).toEqual(["m1", "m3"]);

    await saveEndpointProfile(pi as never, ctx as never, { ...q, name: "Edited Q" }, "q", undefined, new AbortController().signal);
    managed = await readManaged();
    expect(managed.profiles.p!.modelPolicy).toEqual({ mode: "includeOnly", include: ["m1", "m3"] });
    expect(await readGeneratedModels("p")).toEqual(["m1", "m3"]);
    expect(managed.profiles.q!.name).toBe("Edited Q");
    expect(await readGeneratedModels("q")).toEqual(["x"]);
  });
});

describe("provider-wide model defaults through the real save path", () => {
  it("writes the wildcard limits into the managed config and generated model cards", async () => {
    const { pi, ctx } = harness!;
    const original = endpointProfile({
      modelOverrides: {
        "*": {
          contextWindow: 1_000_000,
          maxTokens: 384_000,
          inputLimits: { maxRequestBytes: 8_388_608 },
        },
      },
    });
    await writeState(harness!.agentDir, { p: original }, { p: cachedModels(["m1"]) });

    await saveEndpointProfile(pi as never, ctx as never, original, "p", undefined, new AbortController().signal);

    const managed = await readManaged();
    expect(managed.profiles.p!.modelOverrides).toEqual({
      "*": { contextWindow: 1_000_000, maxTokens: 384_000, inputLimits: { maxRequestBytes: 8_388_608 } },
    });
    const generated = JSON.parse(
      await readFile(join(harness!.agentDir, "bpx-endpoints", "models.generated.json"), "utf8"),
    ) as ModelsConfig;
    const model = generated.providers.p!.models![0]!;
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.maxTokens).toBe(384_000);
  });
});

describe("saveEndpointProfile for a disabled endpoint", () => {
  it("contacts nothing: no discovery, no catalog sync, not registered", async () => {
    const { pi, ctx, registered } = harness!;
    const notes: string[] = [];
    const network: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      network.push(String(input));
      throw new Error(`unexpected network call to ${String(input)}`);
    }) as typeof fetch;
    try {
      const p = endpointProfile({ enabled: false, discovery: { mode: "endpoint", modelsPath: "/models" } });
      // A cached profile that was registered while it was enabled.
      registered.set("p", {});
      await writeState(harness!.agentDir, { p }, { p: cachedModels(["m1", "m2"]) });
      const notifyingCtx = { ui: { notify: (message: string) => notes.push(message) }, modelRegistry: (ctx as { modelRegistry: unknown }).modelRegistry };

      const result = await saveEndpointProfile(pi as never, notifyingCtx as never, p, "p", undefined, new AbortController().signal);

      expect(network).toEqual([]); // no models.dev sync, no discovery
      expect(notes.some((message) => /disabled/i.test(message))).toBe(true);
      expect(result.modelCount).toBe(2); // the existing cache is retained
      expect(registered.has("p")).toBe(false); // a disabled profile is not registered
      expect(await readGeneratedModels("p")).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
