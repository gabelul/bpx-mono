import { describe, expect, it } from "vitest";
import { EndpointManagerSessionOverlay } from "../src/endpoint-manager.js";
import { overlayHeightBudget } from "../src/tui.js";
import type { EndpointManagerData, EndpointManagerOperations, EndpointProfile, EndpointSaveResult } from "../src/types.js";

function profile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "p",
    enabled: true,
    name: "A Very Long Endpoint Display Name That Should Truncate Cleanly",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "unused",
    discovery: { mode: "endpoint", modelsPath: "/models" },
    modelPolicy: { mode: "includeAll", exclude: [] },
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
    ...overrides,
  };
}

function createOverlay(p: EndpointProfile): EndpointManagerSessionOverlay {
  const data: EndpointManagerData = {
    config: { version: 1, profiles: { p } },
    doctor: { issues: [], configDir: "/tmp" } as never,
    runtimeApis: ["openai-completions", "openai-responses", "anthropic-messages"],
  };
  const operations = {
    testConnection: async () => ({ models: [], warnings: [] }),
    saveProfile: async (next: EndpointProfile): Promise<EndpointSaveResult> => ({
      data: { ...data, config: { version: 1, profiles: { p: next } } },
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
  return new EndpointManagerSessionOverlay({
    tui: { requestRender: () => undefined } as never,
    data,
    operations,
    done: () => undefined,
  });
}

function withTerminal(rows: number, fn: () => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "rows");
  Object.defineProperty(process.stdout, "rows", { value: rows, configurable: true });
  try {
    fn();
  } finally {
    if (descriptor) Object.defineProperty(process.stdout, "rows", descriptor);
    else delete (process.stdout as { rows?: number }).rows;
  }
}

function frame(overlay: EndpointManagerSessionOverlay, width = 60): { lines: string[]; view: string } {
  const lines = overlay.render(width);
  return { lines, view: lines.join("\n") };
}

function hasFooter(view: string, text = "esc back"): boolean {
  return view.split("\n").some((line) => line.includes(text));
}

describe("Endpoint Manager narrow terminal (60x20) layout", () => {
  it("keeps the main form and footer visible while navigating every field", () => {
    withTerminal(20, () => {
      const budget = overlayHeightBudget(20);
      expect(budget).toBe(17);
      const overlay = createOverlay(profile());
      overlay.handleInput("e");
      for (let step = 0; step < 22; step += 1) {
        const { lines, view } = frame(overlay);
        expect(lines.length).toBeLessThanOrEqual(budget);
        expect(view).toContain("→");
        expect(hasFooter(view)).toBe(true);
        overlay.handleInput("j");
      }
    });
  });

  it("keeps queue subview height, selected row and footer visible through all fields", () => {
    withTerminal(20, () => {
      const budget = overlayHeightBudget(20);
      const overlay = createOverlay(profile());
      overlay.handleInput("e");
      overlay.handleInput("3"); // Request Handling -> Queue & Concurrency
      expect(frame(overlay).view).toContain("→ Queue & Concurrency");
      overlay.handleInput("\r");
      for (let step = 0; step < 10; step += 1) {
        const { lines, view } = frame(overlay);
        expect(lines.length).toBeLessThanOrEqual(budget);
        expect(view).toContain("→");
        expect(hasFooter(view)).toBe(true);
        if (step === 9) expect(view).toContain("→ Remote Coordinator");
        overlay.handleInput("j");
      }
      expect(frame(overlay).view).toContain("4-10 of 10");
    });
  });

  it("keeps coordinator, limits and retry subviews within budget with footer visible", () => {
    withTerminal(20, () => {
      const budget = overlayHeightBudget(20);
      // Coordinator
      const overlay = createOverlay(profile());
      overlay.handleInput("e");
      overlay.handleInput("3");
      overlay.handleInput("\r");
      for (let i = 0; i < 9; i += 1) overlay.handleInput("j");
      expect(frame(overlay).view).toContain("→ Remote Coordinator");
      overlay.handleInput("\r");
      for (let step = 0; step < 5; step += 1) {
        const { lines, view } = frame(overlay);
        expect(lines.length).toBeLessThanOrEqual(budget);
        expect(view).toContain("→");
        expect(hasFooter(view, "esc back")).toBe(true);
        if (step === 4) expect(view).toContain("→ CA file");
        overlay.handleInput("j");
      }

      // Limits
      const limits = createOverlay(profile());
      limits.handleInput("e");
      limits.handleInput("3");
      limits.handleInput("j");
      expect(frame(limits).view).toContain("→ Request Limits");
      limits.handleInput("\r");
      for (let step = 0; step < 8; step += 1) {
        const { lines, view } = frame(limits);
        expect(lines.length).toBeLessThanOrEqual(budget);
        expect(view).toContain("→");
        expect(hasFooter(view)).toBe(true);
        if (step === 7) expect(view).toContain("→ Notifications");
        limits.handleInput("j");
      }

      // Retry
      const retry = createOverlay(profile());
      retry.handleInput("e");
      retry.handleInput("3");
      retry.handleInput("j");
      retry.handleInput("j");
      expect(frame(retry).view).toContain("→ Automatic Retry");
      retry.handleInput("\r");
      for (let step = 0; step < 3; step += 1) {
        const { lines, view } = frame(retry);
        expect(lines.length).toBeLessThanOrEqual(budget);
        expect(view).toContain("→");
        expect(hasFooter(view)).toBe(true);
        if (step === 2) expect(view).toContain("→ Base delay ms");
        retry.handleInput("j");
      }
    });
  });

  it("keeps fallback and help readable with a visible close hint at 60x20", () => {
    withTerminal(20, () => {
      const budget = overlayHeightBudget(20);
      const overlay = createOverlay(profile());
      overlay.handleInput("e");
      overlay.handleInput("3");
      overlay.handleInput("j");
      overlay.handleInput("j");
      overlay.handleInput("j");
      expect(frame(overlay).view).toContain("→ Provider Fallback");
      overlay.handleInput("\r");
      const fallback = frame(overlay);
      expect(fallback.lines.length).toBeLessThanOrEqual(budget);
      expect(fallback.view).toContain("→ Enabled");
      expect(hasFooter(fallback.view)).toBe(true);
      overlay.handleInput("\x1b");
      overlay.handleInput("?");
      const help = frame(overlay);
      expect(help.lines.length).toBeLessThanOrEqual(budget);
      expect(help.view).toContain("Help · Endpoint Manager");
      expect(help.view).toContain("esc");
    });
  });
});
