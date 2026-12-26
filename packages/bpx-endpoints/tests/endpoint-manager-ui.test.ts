import { describe, expect, it } from "vitest";
import { EndpointManagerSessionOverlay } from "../src/endpoint-manager.js";
import type { DiscoveryCache, DoctorReport, EndpointManagerData, EndpointManagerOperations, EndpointProfile, EndpointSaveResult } from "../src/types.js";

function profile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "p",
    enabled: true,
    name: "Profile",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "unused",
    discovery: { mode: "endpoint", modelsPath: "/models" },
    modelPolicy: { mode: "includeAll", exclude: [] },
    ...overrides,
  };
}

function makeOverlay(configProfiles: Record<string, EndpointProfile>, options: { cache?: DiscoveryCache; doctor?: DoctorReport; initialView?: "list" | "add" } = {}): { overlay: EndpointManagerSessionOverlay; done: { value: boolean }; render(width?: number): string } {
  const data: EndpointManagerData = {
    config: { version: 1, profiles: configProfiles },
    cache: options.cache,
    doctor: options.doctor ?? ({ issues: [], configDir: "/tmp" } as DoctorReport),
    runtimeApis: ["openai-completions", "openai-responses", "anthropic-messages"],
  };
  const done = { value: false };
  const operations = {
    testConnection: async () => ({ models: [], warnings: [] }),
    saveProfile: async (next: EndpointProfile): Promise<EndpointSaveResult> => ({
      data: { ...data, config: { version: 1, profiles: { ...data.config.profiles, [next.id]: next } } },
      profileId: next.id,
      modelCount: 1,
    }),
    refresh: async () => data,
    deleteProfile: async () => data,
    cloneProfile: async () => data,
    saveModelChanges: async () => data,
    editCustomOverrides: async () => data,
    sendTestMessage: async () => undefined,
    probeReasoning: async () => data,
    toggleProfileEnabled: async () => data,
  } as unknown as EndpointManagerOperations;
  const overlay = new EndpointManagerSessionOverlay({
    tui: { requestRender: () => undefined } as never,
    data,
    operations,
    done: () => { done.value = true; },
    initialView: options.initialView,
  });
  return { overlay, done, render: (width = 110) => overlay.render(width).join("\n") };
}

function clearBounded(overlay: EndpointManagerSessionOverlay, chars = 40): void {
  for (let i = 0; i < chars; i += 1) overlay.handleInput("\x7f");
}

describe("Endpoint Manager dirty guard", () => {
  it("shows unsaved changes and requires esc twice to discard", () => {
    const m = makeOverlay({ p: profile() });
    m.overlay.handleInput("e");
    expect(m.render()).not.toContain("● unsaved changes");
    m.overlay.handleInput("\r");
    clearBounded(m.overlay);
    m.overlay.handleInput("Changed");
    m.overlay.handleInput("\r");
    expect(m.render()).toContain("● unsaved changes");

    m.overlay.handleInput("\x1b");
    let view = m.render();
    expect(view).toContain("Edit Endpoint · p");
    expect(view).toContain("Unsaved changes — esc again to discard, ctrl+s to save.");
    expect(m.done.value).toBe(false);

    // Any non-esc key resets the confirmation; next esc asks again.
    m.overlay.handleInput("j");
    expect(m.render()).not.toContain("Unsaved changes — esc again to discard");
    m.overlay.handleInput("\x1b");
    expect(m.render()).toContain("Unsaved changes — esc again to discard");
    m.overlay.handleInput("\x1b");
    view = m.render();
    expect(view).toContain("Endpoints");
    expect(view).not.toContain("Edit Endpoint");
  });

  it("does not prompt when nothing changed and returns to the list", () => {
    const m = makeOverlay({ p: profile() });
    m.overlay.handleInput("e");
    m.overlay.handleInput("\x1b");
    expect(m.render()).toContain("Endpoints");
  });
});

describe("Endpoint Manager help and section jumps", () => {
  it("opens and closes help from list and form, and jumps to numbered sections", () => {
    const m = makeOverlay({ p: profile() });
    m.overlay.handleInput("?");
    expect(m.render()).toContain("Help · Endpoint Manager");
    expect(m.render()).toContain("1 Connection");
    m.overlay.handleInput("?");
    expect(m.render()).toContain("Endpoints");

    m.overlay.handleInput("e");
    expect(m.render()).toContain("→ Display name");
    m.overlay.handleInput("3");
    expect(m.render()).toContain("→ Queue & Concurrency");
    m.overlay.handleInput("4");
    expect(m.render()).toContain("→ Enabled");
    m.overlay.handleInput("2");
    expect(m.render()).toContain("→ Model discovery");
    m.overlay.handleInput("1");
    expect(m.render()).toContain("→ Display name");

    m.overlay.handleInput("?");
    expect(m.render()).toContain("Help · Endpoint Manager");
    m.overlay.handleInput("\x1b");
    expect(m.render()).toContain("Edit Endpoint · p");
    expect(m.render()).toContain("→ Display name");
  });

  it("jumps sections in add mode starting with Preset", () => {
    const m = makeOverlay({}, { initialView: "add" });
    expect(m.render()).toContain("→ Preset");
    m.overlay.handleInput("4");
    expect(m.render()).toContain("→ Enabled");
    m.overlay.handleInput("1");
    expect(m.render()).toContain("→ Preset");
  });
});

describe("Endpoint Manager list badges and health", () => {
  it("renders configured feature badges and health/issue detail", () => {
    const cache: DiscoveryCache = {
      version: 1,
      profiles: {
        p: {
          refreshedAt: "2026-12-26T00:00:00.000Z",
          endpointModels: [],
          warnings: [],
          models: {},
          health: { failureCount: 3, lastError: "timeout" },
        },
      },
    };
    const doctor = {
      configDir: "/tmp",
      issues: [{ level: "warning", code: "models_unsourced", profileId: "p", message: "1 unsourced model" }],
    } as DoctorReport;
    const m = makeOverlay(
      {
        p: profile({
          queue: {
            enabled: true,
            maxConcurrent: 1,
            maxQueueSize: 64,
            queueTimeoutMs: 600000,
            strategy: "fifo",
            retryOnBusy: true,
            maxRetries: 3,
            retryDelayMs: 5000,
            coordinator: { url: "https://coord.example:8443", routeId: "r1", token: "$TOKEN" },
          },
          retry: { enabled: true, maxRetries: 4, baseDelayMs: 500 },
          fallback: { enabled: true, targets: [{ provider: "backup", model: "m1" }, { provider: "backup", model: "m2" }] },
        }),
      },
      { cache, doctor },
    );
    const view = m.render();
    expect(view).toContain("Queue");
    expect(view).toContain("Coordinator remote");
    expect(view).toContain("Retry 4");
    expect(view).toContain("Fallback 2");
    expect(view).toContain("models_unsourced");
    expect(view).toContain("health failed x3");
  });
});

describe("Endpoint Manager model editor wiring", () => {
  it("blocks probe/test while dirty and surfaces save failures inside the model overlay", async () => {
    const cache: DiscoveryCache = {
      version: 1,
      profiles: {
        p: {
          refreshedAt: "2026-12-26T00:00:00.000Z",
          endpointModels: [{ id: "m1" }],
          warnings: [],
          models: {
            m1: {
              id: "m1",
              name: "m1",
              available: true,
              candidates: [{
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
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128000,
                  maxTokens: 8192,
                },
              }],
            },
          },
        },
      },
    };
    let probes = 0;
    let tests = 0;
    let saves = 0;
    const data: EndpointManagerData = {
      config: { version: 1, profiles: { p: profile() } },
      cache,
      custom: { providers: { p: { modelOverrides: { m1: { contextWindow: 64000, compat: { x: true } } as never } } } },
      doctor: { issues: [], configDir: "/tmp" } as DoctorReport,
      runtimeApis: ["openai-completions", "openai-responses"],
    };
    const operations = {
      testConnection: async () => ({ models: [], warnings: [] }),
      saveProfile: async () => ({ data, profileId: "p", modelCount: 1 }) as EndpointSaveResult,
      refresh: async () => data,
      deleteProfile: async () => data,
      cloneProfile: async () => data,
      saveModelChanges: async () => { saves += 1; throw new Error("boom"); },
      editCustomOverrides: async () => data,
      sendTestMessage: async () => { tests += 1; return { status: "success" as const, latencyMs: 1, replyPreview: "ok" }; },
      probeReasoning: async () => { probes += 1; return data; },
      toggleProfileEnabled: async () => data,
    } as unknown as EndpointManagerOperations;
    const overlay = new EndpointManagerSessionOverlay({
      tui: { requestRender: () => undefined } as never,
      data,
      operations,
      done: () => undefined,
    });
    const render = () => overlay.render(110).join("\n");
    overlay.handleInput("\r"); // list -> models
    expect(render()).toContain("Models · p");
    expect(render()).toContain("ctx 64k");
    expect(render()).toContain("2 overrides: contextWindow, compat");

    overlay.handleInput("\r"); // exclude m1 -> dirty
    expect(render()).toContain("● unsaved");
    overlay.handleInput("\x12"); // ctrl+r probe reasoning blocked
    expect(render()).toContain("Save model changes first (ctrl+s) before probing reasoning.");
    expect(probes).toBe(0);
    overlay.handleInput("\x14"); // ctrl+t test blocked with saved-settings notice
    expect(render()).toContain("Test messages use saved settings — save changes first (ctrl+s).");
    expect(tests).toBe(0);

    overlay.handleInput("\x13"); // ctrl+s -> save fails, overlay keeps dirty state + notice
    await new Promise((resolve) => setTimeout(resolve, 0));
    const view = render();
    expect(saves).toBe(1);
    expect(view).toContain("Save failed: boom");
    expect(view).toContain("Models · p");
    expect(view).toContain("● unsaved");
  });
});
