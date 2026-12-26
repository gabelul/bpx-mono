import { describe, expect, it } from "vitest";
import { EndpointManagerSessionOverlay } from "../src/endpoint-manager.js";
import type { EndpointManagerData, EndpointManagerOperations, EndpointProfile, EndpointSaveResult } from "../src/types.js";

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

function makeOverlay(profile: EndpointProfile, onSave: (profile: EndpointProfile) => void): EndpointManagerSessionOverlay {
  const data: EndpointManagerData = {
    config: { version: 1, profiles: { p: profile } },
    doctor: { issues: [] } as never,
    runtimeApis: ["openai-completions"],
  };
  const operations = {
    saveProfile: async (next: EndpointProfile): Promise<EndpointSaveResult> => {
      onSave(next);
      return {
        data: { ...data, config: { version: 1, profiles: { [next.id]: next } } },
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

function openRetrySubview(overlay: EndpointManagerSessionOverlay): void {
  overlay.handleInput("e");
  for (let step = 0; step < 40; step++) {
    if (overlay.render(110).join("\n").includes("→ Automatic Retry")) break;
    overlay.handleInput("j");
  }
  expect(overlay.render(110).join("\n")).toContain("→ Automatic Retry");
  overlay.handleInput("\r");
}

describe("Endpoint Manager automatic retry editor", () => {
  it("creates retry settings from defaults and saves them", async () => {
    let savedProfile: EndpointProfile | undefined;
    const overlay = makeOverlay(editableProfile(), (profile) => { savedProfile = profile; });
    openRetrySubview(overlay);
    const initial = overlay.render(110).join("\n");
    expect(initial).toContain("Automatic Retry · p");
    expect(initial).toContain("Yes (default)");
    expect(initial).toContain("2 retries · 1000 ms base delay");

    // Disable retry, set max retries to 4, and set base delay to 250 ms.
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Automatic retry disabled for this endpoint.");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("\x7f");
    overlay.handleInput("4");
    overlay.handleInput("\r");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    for (let i = 0; i < 6; i++) overlay.handleInput("\x7f");
    overlay.handleInput("250");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("250 ms");

    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.retry).toEqual({ enabled: false, maxRetries: 4, baseDelayMs: 250 });
  });

  it("shows retry as inactive when the queue is enabled and preserves stored settings", async () => {
    let savedProfile: EndpointProfile | undefined;
    const profile = editableProfile({
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 },
      queue: {
        enabled: true,
        maxConcurrent: 1,
        maxQueueSize: 64,
        queueTimeoutMs: 600000,
        strategy: "fifo",
        retryOnBusy: true,
        maxRetries: 3,
        retryDelayMs: 5000,
      },
    });
    const overlay = makeOverlay(profile, (next) => { savedProfile = next; });
    openRetrySubview(overlay);
    const view = overlay.render(110).join("\n");
    expect(view).toContain("Inactive · queue enabled");
    expect(view).toContain("scheduler owns retry policy");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.retry).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000 });
  });

  it("shows retry as off when maxRetries is zero", async () => {
    let savedProfile: EndpointProfile | undefined;
    const profile = editableProfile({ retry: { enabled: true, maxRetries: 0, baseDelayMs: 500 } });
    const overlay = makeOverlay(profile, (next) => { savedProfile = next; });
    overlay.handleInput("e");
    for (let step = 0; step < 40; step++) {
      if (overlay.render(110).join("\n").includes("→ Automatic Retry")) break;
      overlay.handleInput("j");
    }
    expect(overlay.render(110).join("\n")).toContain("Off · 0 retries");
    overlay.handleInput("\r");
    const view = overlay.render(110).join("\n");
    expect(view).toContain("Off · 0 retries");
    expect(view).toContain("automatic retry disabled for this endpoint");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.retry).toEqual({ enabled: true, maxRetries: 0, baseDelayMs: 500 });
  });

  it("shows an existing retry config and rejects out-of-range edits", async () => {
    let savedProfile: EndpointProfile | undefined;
    const profile = editableProfile({ retry: { enabled: true, maxRetries: 5, baseDelayMs: 2000 } });
    const overlay = makeOverlay(profile, (next) => { savedProfile = next; });
    openRetrySubview(overlay);
    const view = overlay.render(110).join("\n");
    expect(view).toContain("5 retries · 2000 ms base delay");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("\x7f");
    overlay.handleInput("99");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("retry.maxRetries must be an integer between 0 and 10");

    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.retry).toEqual({ enabled: true, maxRetries: 5, baseDelayMs: 2000 });
  });
});
