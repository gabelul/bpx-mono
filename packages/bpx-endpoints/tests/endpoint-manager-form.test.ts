import { describe, expect, it } from "vitest";
import { EndpointManagerSessionOverlay, endpointDraftFromProfile, profileFromEndpointDraft } from "../src/endpoint-manager.js";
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

describe("Endpoint Manager form preservation and navigation", () => {
  it("preserves modelPolicy, parameter sources and modelOverrides through edit save", async () => {
    const original = editableProfile({
      modelPolicy: { mode: "includeOnly", include: ["m"] },
      parameterSourceSelections: { m: "source-x" },
      modelOverrides: { m: { contextWindow: 1234, maxTokens: 321, reasoning: false } },
      fallback: { enabled: true, targets: [{ provider: "backup", model: "m2" }] },
      retry: { enabled: true, maxRetries: 4, baseDelayMs: 5000 },
    });
    const draft = endpointDraftFromProfile(original);
    draft.name = "Renamed";
    const roundTripped = profileFromEndpointDraft(draft);
    expect(roundTripped.name).toBe("Renamed");
    expect(roundTripped.modelPolicy).toEqual(original.modelPolicy);
    expect(roundTripped.parameterSourceSelections).toEqual(original.parameterSourceSelections);
    expect(roundTripped.modelOverrides).toEqual(original.modelOverrides);

    let savedProfile: EndpointProfile | undefined;
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    overlay.handleInput("e");
    // Rename via the first form field.
    overlay.handleInput("\r");
    for (let i = 0; i < 30; i++) overlay.handleInput("\x7f");
    overlay.handleInput("Renamed UI");
    overlay.handleInput("\r");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.name).toBe("Renamed UI");
    expect(savedProfile?.modelPolicy).toEqual(original.modelPolicy);
    expect(savedProfile?.parameterSourceSelections).toEqual(original.parameterSourceSelections);
    expect(savedProfile?.modelOverrides).toEqual(original.modelOverrides);
  });

  it("keeps excluded models disabled when editing the provider form", async () => {
    const original = editableProfile({
      modelPolicy: { mode: "includeAll", exclude: ["m2", "m3"] },
    });
    const draft = endpointDraftFromProfile(original);
    draft.name = "Edited provider";
    const roundTripped = profileFromEndpointDraft(draft);
    expect(roundTripped.modelPolicy).toEqual({ mode: "includeAll", exclude: ["m2", "m3"] });

    let savedProfile: EndpointProfile | undefined;
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    overlay.handleInput("e");
    overlay.handleInput("\r");
    for (let i = 0; i < 30; i++) overlay.handleInput("\x7f");
    overlay.handleInput("Edited UI Provider");
    overlay.handleInput("\r");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.name).toBe("Edited UI Provider");
    expect(savedProfile?.modelPolicy).toEqual({ mode: "includeAll", exclude: ["m2", "m3"] });
  });

  it("renders each section heading once on a tall terminal", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", { value: 40, configurable: true });
    try {
      const overlay = makeOverlay(editableProfile(), () => undefined);
      overlay.handleInput("e");
      const lines = overlay.render(110);
      const contents = lines.map((line) => line.replace(/^│\s*/, "").replace(/\s*│$/, "").trim());
      for (const heading of ["Connection", "Models & Discovery", "Request Handling", "Status"]) {
        expect(contents.filter((line) => line === heading), heading).toHaveLength(1);
      }
      const connectionIndex = contents.indexOf("Connection");
      const modelsIndex = contents.indexOf("Models & Discovery");
      expect(connectionIndex).toBeLessThan(modelsIndex);
      const headersRow = contents.findIndex((line) => line.startsWith("Custom headers"));
      expect(headersRow).toBeGreaterThan(connectionIndex);
      expect(headersRow).toBeLessThan(modelsIndex);
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, "rows", descriptor);
      else delete (process.stdout as { rows?: number }).rows;
    }
  });

  it("keeps the selected field visible while navigating a short terminal", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", { value: 20, configurable: true });
    try {
      const overlay = makeOverlay(editableProfile(), () => undefined);
      overlay.handleInput("e");
      const seen = new Set<string>();
      for (let step = 0; step < 30; step++) {
        const view = overlay.render(70).join("\n");
        expect(view).toMatch(/→ /);
        const labels = [
          "Display name",
          "Endpoint ID",
          "API protocol",
          "Base URL",
          "Authentication",
          "Model discovery",
          "Models path",
          "Provider Fallback",
          "Enabled",
        ];
        for (const label of labels) {
          if (view.includes(`→ ${label}`)) seen.add(`→ ${label}`);
        }
        if (view.includes("→ Enabled")) break;
        overlay.handleInput("j");
      }
      expect(seen.has("→ Provider Fallback")).toBe(true);
      expect(seen.has("→ Enabled")).toBe(true);
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, "rows", descriptor);
      else delete (process.stdout as { rows?: number }).rows;
    }
  });
});

describe("Provider-wide model defaults in the endpoint form", () => {
  it("persists default limits as the profile wildcard override and keeps other wildcard keys", () => {
    const original = editableProfile({
      modelOverrides: {
        "*": { inputLimits: { maxRequestBytes: 8_388_608 } },
        "deepseek-v4.1-flash": { contextWindow: 500_000 },
      },
    });
    const draft = endpointDraftFromProfile(original);
    expect(draft.defaultContextWindow).toBe("");
    expect(draft.defaultMaxTokens).toBe("");
    draft.defaultContextWindow = "1000000";
    draft.defaultMaxTokens = "384000";
    const saved = profileFromEndpointDraft(draft);
    expect(saved.modelOverrides).toEqual({
      "*": { inputLimits: { maxRequestBytes: 8_388_608 }, contextWindow: 1_000_000, maxTokens: 384_000 },
      "deepseek-v4.1-flash": { contextWindow: 500_000 },
    });
    const reopened = endpointDraftFromProfile(saved);
    expect(reopened.defaultContextWindow).toBe("1000000");
    expect(reopened.defaultMaxTokens).toBe("384000");
  });

  it("clearing a default removes only that wildcard limit", () => {
    const original = editableProfile({
      modelOverrides: { "*": { contextWindow: 1_000_000, inputLimits: { maxRequestBytes: 8_388_608 } } },
    });
    const draft = endpointDraftFromProfile(original);
    expect(draft.defaultContextWindow).toBe("1000000");
    draft.defaultContextWindow = "";
    expect(profileFromEndpointDraft(draft).modelOverrides).toEqual({ "*": { inputLimits: { maxRequestBytes: 8_388_608 } } });
    draft.defaultMaxTokens = "";
    const emptied = editableProfile({ modelOverrides: { "*": { contextWindow: 1_000_000 } } });
    const emptiedDraft = endpointDraftFromProfile(emptied);
    emptiedDraft.defaultContextWindow = "";
    expect(profileFromEndpointDraft(emptiedDraft).modelOverrides).toBeUndefined();
  });

  it("rejects non-positive defaults with a message that names the field", () => {
    const draft = endpointDraftFromProfile(editableProfile());
    draft.defaultContextWindow = "0";
    expect(() => profileFromEndpointDraft(draft)).toThrow(/Default context window must be a positive integer/);
    draft.defaultContextWindow = "";
    draft.defaultMaxTokens = "many";
    expect(() => profileFromEndpointDraft(draft)).toThrow(/Default max output tokens must be a positive integer/);
  });

  it("edits the defaults from the form and saves them", async () => {
    const original = editableProfile({ modelOverrides: { "*": { inputLimits: { maxRequestBytes: 8_388_608 } } } });
    let savedProfile: EndpointProfile | undefined;
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    overlay.handleInput("e");
    let reached = false;
    for (let step = 0; step < 30; step++) {
      if (overlay.render(90).join("\n").includes("→ Default context")) {
        reached = true;
        break;
      }
      overlay.handleInput("j");
    }
    expect(reached).toBe(true);
    overlay.handleInput("\r");
    overlay.handleInput("1000000");
    overlay.handleInput("\r");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.modelOverrides).toEqual({
      "*": { inputLimits: { maxRequestBytes: 8_388_608 }, contextWindow: 1_000_000 },
    });
  });
});
