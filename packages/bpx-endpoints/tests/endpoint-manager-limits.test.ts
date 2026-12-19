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

describe("Endpoint Manager request limits editor", () => {
  it("creates and saves requestLimits from the Request Limits subview", async () => {
    const profile = editableProfile();
    const data: EndpointManagerData = {
      config: { version: 1, profiles: { p: profile } },
      doctor: { issues: [] } as never,
      runtimeApis: ["openai-completions"],
    };
    let savedProfile: EndpointProfile | undefined;
    const operations = {
      saveProfile: async (next: EndpointProfile): Promise<EndpointSaveResult> => {
        savedProfile = next;
        return {
          data: { ...data, config: { version: 1, profiles: { [next.id]: next } } },
          profileId: next.id,
          modelCount: 1,
        };
      },
    } as unknown as EndpointManagerOperations;
    const overlay = new EndpointManagerSessionOverlay({
      tui: { requestRender: () => undefined } as never,
      data,
      operations,
      done: () => undefined,
    });

    // Open the edit form for the selected profile.
    overlay.handleInput("e");
    for (let step = 0; step < 40; step++) {
      if (overlay.render(110).join("\n").includes("→ Request Limits")) break;
      overlay.handleInput("j");
    }
    expect(overlay.render(110).join("\n")).toContain("→ Request Limits");

    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Request Limits · p");
    expect(overlay.render(110).join("\n")).toContain("No (not configured)");

    // Toggle limits on, then set the cap to 8 MiB.
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Yes");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("8");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("8 MiB");

    // Back to fields and save.
    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.requestLimits).toMatchObject({
      enabled: true,
      maxBodyMiB: 8,
      warningPercent: 75,
      autoCompactPercent: 85,
      targetPercent: 55,
      autoCompact: true,
      maxCompactionAttempts: 2,
      showNotifications: true,
    });
  });

  it("keeps clear model-only limits when blanking the body cap", async () => {
    const profile = editableProfile({
      requestLimits: { enabled: true, maxBodyMiB: 8, showNotifications: false },
    });
    const data: EndpointManagerData = {
      config: { version: 1, profiles: { p: profile } },
      doctor: { issues: [] } as never,
      runtimeApis: ["openai-completions"],
    };
    let savedProfile: EndpointProfile | undefined;
    const operations = {
      saveProfile: async (next: EndpointProfile): Promise<EndpointSaveResult> => {
        savedProfile = next;
        return {
          data: { ...data, config: { version: 1, profiles: { [next.id]: next } } },
          profileId: next.id,
          modelCount: 1,
        };
      },
    } as unknown as EndpointManagerOperations;
    const overlay = new EndpointManagerSessionOverlay({
      tui: { requestRender: () => undefined } as never,
      data,
      operations,
      done: () => undefined,
    });
    overlay.handleInput("e");
    for (let step = 0; step < 40; step++) {
      if (overlay.render(110).join("\n").includes("→ Request Limits")) break;
      overlay.handleInput("j");
    }
    overlay.handleInput("\r");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    // Input starts with "8"; clear it via the edit path by selecting all-like backspaces.
    for (let i = 0; i < 8; i++) overlay.handleInput("\x7f");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("(model cap)");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.requestLimits?.maxBodyMiB).toBeUndefined();
    expect(savedProfile?.requestLimits?.maxBodyBytes).toBeUndefined();
    expect(savedProfile?.requestLimits?.showNotifications).toBe(false);
  });
});
