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
  it("adds, toggles, reorders, edits, and removes targets while preserving nested model ids", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile();
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    openFallbackSubview(overlay);
    expect(overlay.render(110).join("\n")).toContain("Provider Fallback · p");
    expect(overlay.render(110).join("\n")).toContain("(no targets yet)");

    // Adding a target does not silently enable fallback.
    overlay.handleInput("a");
    overlay.handleInput("tokenrouter/deepseek/deepseek-v4.1-flash");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Off · 1 saved target");
    expect(overlay.render(110).join("\n")).toContain("tokenrouter/deepseek/deepseek-v4.1-flash");

    overlay.handleInput("a");
    overlay.handleInput("selfhosted/qwen3");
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
    let view = overlay.render(110).join("\n");
    expect(view.indexOf("selfhosted/qwen3")).toBeLessThan(view.indexOf("tokenrouter/deepseek/deepseek-v4.1-flash"));
    expect(view).toContain("→ 2.");
    expect(view).toContain("tokenrouter/deepseek/deepseek-v4.1-flash");

    // Edit the selfhosted target into backup/model.
    overlay.handleInput("k");
    overlay.handleInput("\r");
    clearInput(overlay);
    overlay.handleInput("backup/model");
    overlay.handleInput("\r");
    view = overlay.render(110).join("\n");
    expect(view).toContain("backup/model");
    expect(view).not.toContain("selfhosted/qwen3");

    // Remove the first target, keeping the nested model id target.
    overlay.handleInput("x");
    view = overlay.render(110).join("\n");
    expect(view).not.toContain("backup/model");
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

  it("rejects malformed and duplicate targets, keeps previous values, and disabling retains saved targets", async () => {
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
    overlay.handleInput("not-a-target");
    overlay.handleInput("\r");
    let view = overlay.render(110).join("\n");
    expect(view).toContain("must use provider/model format");
    expect(view).toContain("1.   a/m");
    expect(view).toContain("2.   b/m");
    expect(view).not.toContain("+ Add target        not-a-target");

    overlay.handleInput("a");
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

  it("canceling an edit leaves the original fallback untouched", () => {
    const original = editableProfile({
      fallback: { enabled: true, targets: [{ provider: "a", model: "m" }] },
    });
    const overlay = makeOverlay(original, () => undefined);
    openFallbackSubview(overlay);
    overlay.handleInput("a");
    overlay.handleInput("b/m");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("On · 2 targets");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x1b");
    expect(original.fallback).toEqual({ enabled: true, targets: [{ provider: "a", model: "m" }] });
  });
});
