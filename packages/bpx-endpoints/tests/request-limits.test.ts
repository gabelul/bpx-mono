import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { endpointDraftFromProfile, profileFromEndpointDraft } from "../src/endpoint-manager.js";
import { createFallbackStreamSimple } from "../src/fallback.js";
import { createDirectStreamSimple } from "../src/queue-runtime.js";
import {
  classifyPayloadBytes,
  normalizeRequestLimitsConfig,
  requestLimitErrorText,
  resolveRequestLimits,
} from "../src/request-limits.js";
import {
  configureRequestLimitRuntime,
  getRequestLimitCalibration,
  getRequestLimitStats,
  registerRequestLimitHandlers,
  resetRequestLimitRuntimeForTests,
  wrapStreamSimpleWithRequestLimits,
} from "../src/request-limits-runtime.js";
import { planByteCompaction, type CompactionSessionLike, type SummaryModelRegistryLike } from "../src/request-compaction.js";
import { SchedulerRuntime, stopDaemonForTests, type ClientRouteSpec } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import type { EndpointProfile, ManagedConfig } from "../src/types.js";
import { startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const dirs: string[] = [];
const mocks: MockUpstream[] = [];

afterEach(async () => {
  resetRequestLimitRuntimeForTests();
  for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) {
    await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bpx-request-limits-"));
  dirs.push(dir);
  return dir;
}

function mockProfile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "mock",
    enabled: true,
    name: "Mock",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "unused",
    discovery: { mode: "manual", modelsPath: "/models", modelIds: ["test-model"] },
    modelPolicy: { mode: "includeAll", exclude: [] },
    ...overrides,
  };
}

function managedWith(profile: EndpointProfile): ManagedConfig {
  return { version: 1, profiles: { [profile.id]: profile } };
}

function modelFor(provider = "mock"): Model<Api> {
  return {
    id: "test-model",
    name: "test-model",
    api: "openai-completions",
    provider,
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
  } as unknown as Model<Api>;
}

function openAiChunks(text = "ok"): string[] {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-rl",
      object: "chat.completion.chunk",
      created: 1,
      model: "test-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return [chunk({ role: "assistant", content: text }), chunk({}, "stop"), "data: [DONE]\n\n"];
}

async function runStream(stream: AsyncIterable<any>): Promise<{ text: string; error?: string }> {
  let text = "";
  let error: string | undefined;
  for await (const event of stream) {
    if (event.type === "text_delta") text += event.delta;
    if (event.type === "error") error = event.error?.errorMessage ?? event.error?.message ?? "stream error";
  }
  return { text, error };
}

describe("requestLimits policy", () => {
  it("normalizes defaults and validates ranges", () => {
    expect(normalizeRequestLimitsConfig({ maxBodyMiB: 8 }, "p")).toEqual({
      enabled: true,
      maxBodyMiB: 8,
      warningPercent: 75,
      autoCompactPercent: 85,
      targetPercent: 55,
      autoCompact: true,
      maxCompactionAttempts: 2,
      showNotifications: true,
    });
    expect(() => normalizeRequestLimitsConfig({ maxBodyMiB: 0 }, "p")).toThrow(/maxBodyMiB/);
    expect(() => normalizeRequestLimitsConfig({ warningPercent: 90, autoCompactPercent: 80 }, "p")).toThrow(/warningPercent/);
    expect(() => normalizeRequestLimitsConfig({ targetPercent: 90, autoCompactPercent: 80 }, "p")).toThrow(/targetPercent/);
    expect(() => normalizeRequestLimitsConfig({ maxCompactionAttempts: -1 }, "p")).toThrow(/maxCompactionAttempts/);
  });

  it("enforces the minimum of profile and per-model caps, with explicit disable", () => {
    const profile = mockProfile({ requestLimits: { enabled: true, maxBodyMiB: 8 } });
    expect(resolveRequestLimits(profile, 5_000_000)).toMatchObject({
      enabled: true,
      maxBodyBytes: 5_000_000,
      capSource: "profile+model",
    });
    expect(resolveRequestLimits(profile, 20_000_000)).toMatchObject({
      enabled: true,
      maxBodyBytes: 8 * 1024 * 1024,
      capSource: "profile+model",
    });
    expect(resolveRequestLimits(mockProfile(), 7_000_000)).toMatchObject({
      enabled: true,
      maxBodyBytes: 7_000_000,
      capSource: "model",
      configured: false,
    });
    expect(resolveRequestLimits(mockProfile({ requestLimits: { enabled: false, maxBodyMiB: 8 } }), 7_000_000)).toMatchObject({
      enabled: false,
      configured: true,
    });
  });

  it("builds an overflow-classified error and categorizes inline images", () => {
    const text = requestLimitErrorText(9_000, 8_000, "p");
    expect(text).toMatch(/^413 /);
    expect(text).toMatch(/request_too_large/);
    const categories = classifyPayloadBytes({
      model: "m",
      tools: [{ type: "function", function: { name: "x" } }],
      messages: [
        { role: "system", content: "rules" },
        { role: "user", content: [{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(4000)}` } }] },
        { type: "function_call_output", output: [{ type: "input_text", text: "tool output" }] },
      ],
    });
    expect(categories.images).toBeGreaterThan(4000);
    expect(categories.tools).toBeGreaterThan(0);
    expect(categories.system).toBeGreaterThan(0);
    expect(categories.toolResults).toBeGreaterThan(0);
  });
});

describe("provider streamSimple request guard", () => {
  it("records an under-limit request and rejects an over-limit request before upstream", async () => {
    const upstream = await startMockUpstream({
      handler: async (ctx) => {
        await ctx.sendSse(openAiChunks("hello"), 0);
      },
    });
    mocks.push(upstream);
    const profile = mockProfile({ requestLimits: { maxBodyBytes: 900, autoCompactPercent: 90, targetPercent: 40, showNotifications: false } });
    configureRequestLimitRuntime(managedWith(profile));
    const base = createDirectStreamSimple("openai-completions");
    expect(base).toBeTypeOf("function");
    const streamSimple = wrapStreamSimpleWithRequestLimits(base!, "mock");
    const model = modelFor("mock");
    model.baseUrl = upstream.baseUrl;
    const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
    const ok = await runStream(streamSimple(model, context, { apiKey: "sk-test", maxRetries: 0 } as never));
    expect(ok.error).toBeUndefined();
    expect(ok.text).toBe("hello");
    expect(upstream.stats.totalRequests).toBe(1);
    expect(getRequestLimitStats("mock")?.requests).toBe(1);
    expect(getRequestLimitStats("mock")?.lastBytes).toBeGreaterThan(0);

    const bigContext: Context = { messages: [{ role: "user", content: "x".repeat(3000), timestamp: 1 }] };
    const blocked = await runStream(streamSimple(model, bigContext, { apiKey: "sk-test", maxRetries: 0 } as never));
    expect(blocked.error).toMatch(/request limit exceeded|request_too_large/i);
    expect(upstream.stats.totalRequests).toBe(1);
    expect(getRequestLimitStats("mock")?.blocked).toBe(1);
  });
});

interface FakeEntry {
  type: string;
  id: string;
  summary?: string;
  tokensBefore?: number;
  firstKeptEntryId?: string;
  message?: unknown;
}

function fakeProjection(entryMessages: Array<{ id: string; message: unknown }>): {
  entries: Array<{ sourceEntry: FakeEntry; messages: unknown[] }>;
  messages: unknown[];
} {
  return {
    entries: entryMessages.map(({ id, message }) => ({
      sourceEntry: { type: "message", id } as FakeEntry,
      messages: [message],
    })),
    messages: entryMessages.map((entry) => entry.message),
  };
}

function fakeSession(projection?: ReturnType<typeof fakeProjection>, branchEntries?: FakeEntry[]): CompactionSessionLike {
  return {
    getBranch: () => (branchEntries ?? []) as never[],
    ...(projection ? { buildSessionProjection: () => projection as never } : {}),
  };
}

function fakeRegistry(
  onCall?: (context: unknown, options: unknown) => void,
  summaryText = "BOUNDED SUMMARY",
): SummaryModelRegistryLike & { calls: number } {
  return {
    calls: 0,
    async getApiKeyAndHeaders() {
      return { ok: true, apiKey: "sk-test" };
    },
    streamSimple(_model: unknown, context: unknown, options?: unknown) {
      this.calls += 1;
      onCall?.(context, options);
      return {
        async result() {
          return {
            role: "assistant",
            content: [{ type: "text", text: summaryText }],
            api: "openai-completions",
            provider: "mock",
            model: "test-model",
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
            stopReason: "stop",
            timestamp: 1,
          };
        },
      } as never;
    },
  };
}

function resolvedLimits(maxBodyBytes: number, overrides: Partial<ReturnType<typeof resolveRequestLimits>> = {}) {
  return {
    ...resolveRequestLimits(mockProfile({ requestLimits: { maxBodyBytes, targetPercent: 50, warningPercent: 75, autoCompactPercent: 85 } }), undefined),
    ...overrides,
  };
}

describe("byte-aware compaction planner", () => {
  it("cuts by serialized bytes, keeps the recent suffix, and summarizes older messages", async () => {
    const oldUser = { role: "user", content: [{ type: "text", text: "u".repeat(30_000) }], timestamp: 1 };
    const oldAssistant = { role: "assistant", content: [{ type: "text", text: "a".repeat(30_000) }], timestamp: 2 };
    const recentUser = { role: "user", content: [{ type: "text", text: "current request" }], timestamp: 3 };
    const recentAssistant = { role: "assistant", content: [{ type: "text", text: "recent answer" }], timestamp: 4 };
    const projection = fakeProjection([
      { id: "u1", message: oldUser },
      { id: "a1", message: oldAssistant },
      { id: "u2", message: recentUser },
      { id: "a2", message: recentAssistant },
    ]);
    const registry = fakeRegistry();
    const result = await planByteCompaction({
      sessionManager: fakeSession(projection),
      model: modelFor(),
      modelRegistry: registry,
      resolved: resolvedLimits(100_000),
      calibrationOverheadBytes: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.firstKeptEntryId).toBe("a1");
    expect(result.plan.estimatedBefore).toBeGreaterThan(60_000);
    expect(result.plan.estimatedAfter).toBeLessThan(40_000);
    expect(result.plan.estimatedAfter).toBeLessThan(result.plan.estimatedBefore);
    expect(result.plan.summary).toContain("BOUNDED SUMMARY");
    expect(registry.calls).toBe(1);
    // recent messages stay in the kept suffix
    expect(result.plan.keptMessages).toBe(3);
  });

  it("refuses to compact when the latest kept entry alone exceeds the target", async () => {
    const oldUser = { role: "user", content: [{ type: "text", text: "u".repeat(5000) }], timestamp: 1 };
    const currentAssistant = {
      role: "assistant",
      content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "/tmp/big" } }],
      timestamp: 2,
    };
    const hugeToolResult = { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "x".repeat(60_000) }], isError: false, timestamp: 3 };
    const projection = fakeProjection([
      { id: "u1", message: oldUser },
      { id: "a1", message: currentAssistant },
      { id: "r1", message: hugeToolResult },
    ]);
    const result = await planByteCompaction({
      sessionManager: fakeSession(projection),
      model: modelFor(),
      modelRegistry: fakeRegistry(),
      resolved: resolvedLimits(100_000),
      calibrationOverheadBytes: 0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("no_reducible_context");
  });

  it("chunks oversized summarization inputs into bounded calls", async () => {
    const entries = [
      { role: "user", content: [{ type: "text", text: "a".repeat(20_000) }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "b".repeat(20_000) }], timestamp: 2 },
      { role: "user", content: [{ type: "text", text: "c".repeat(20_000) }], timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "d".repeat(20_000) }], timestamp: 4 },
      { role: "user", content: [{ type: "text", text: "current" }], timestamp: 5 },
    ];
    const projection = fakeProjection(entries.map((message, index) => ({ id: `e${index}`, message })));
    const registry = fakeRegistry();
    const result = await planByteCompaction({
      sessionManager: fakeSession(projection),
      model: modelFor(),
      modelRegistry: registry,
      resolved: resolvedLimits(100_000, { targetPercent: 20 }),
      calibrationOverheadBytes: 0,
    });
    expect(result.ok).toBe(true);
    expect(registry.calls).toBeGreaterThanOrEqual(2);
  });

  it("protects the current user turn and its tool exchange from compaction", async () => {
    const oldUser = { role: "user", content: [{ type: "text", text: "OLD_HISTORY_".repeat(3000) }], timestamp: 1 };
    const oldAssistant = { role: "assistant", content: [{ type: "text", text: "a".repeat(30_000) }], timestamp: 2 };
    const currentUser = { role: "user", content: [{ type: "text", text: `CURRENT_SECRET ${"c".repeat(40_000)}` }], timestamp: 3 };
    const currentAssistant = { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "/x" } }], timestamp: 4 };
    const projection = fakeProjection([
      { id: "u1", message: oldUser },
      { id: "a1", message: oldAssistant },
      { id: "u2", message: currentUser },
      { id: "a2", message: currentAssistant },
    ]);
    let summaryContextText = "";
    const registry = fakeRegistry((context) => {
      summaryContextText += JSON.stringify(context) + "\n";
    });
    const result = await planByteCompaction({
      sessionManager: fakeSession(projection),
      model: modelFor(),
      modelRegistry: registry,
      resolved: resolvedLimits(100_000),
      calibrationOverheadBytes: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.firstKeptEntryId).toBe("u2");
    expect(result.plan.keptMessages).toBe(2);
    expect(summaryContextText).toContain("OLD_HISTORY_");
    expect(summaryContextText).not.toContain("CURRENT_SECRET");
  });

  it("never commits a compaction that fails to reduce bytes", async () => {
    const oldUser = { role: "user", content: [{ type: "text", text: "small old" }], timestamp: 1 };
    const currentUser = { role: "user", content: [{ type: "text", text: "current" }], timestamp: 2 };
    const projection = fakeProjection([
      { id: "u1", message: oldUser },
      { id: "u2", message: currentUser },
    ]);
    const result = await planByteCompaction({
      sessionManager: fakeSession(projection),
      model: modelFor(),
      modelRegistry: fakeRegistry(undefined, "GIGANTIC_SUMMARY_".repeat(10_000)),
      resolved: resolvedLimits(1_000_000, { targetPercent: 50 }),
      calibrationOverheadBytes: 0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/would not reduce|would still exceed/);
  });

  it("refuses when the protected current turn alone cannot fit the cap", async () => {
    const oldUser = { role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 };
    const currentUser = { role: "user", content: [{ type: "text", text: "x".repeat(200_000) }], timestamp: 2 };
    const currentAssistant = { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }], timestamp: 3 };
    const projection = fakeProjection([
      { id: "u1", message: oldUser },
      { id: "u2", message: currentUser },
      { id: "a2", message: currentAssistant },
    ]);
    const result = await planByteCompaction({
      sessionManager: fakeSession(projection),
      model: modelFor(),
      modelRegistry: fakeRegistry(),
      resolved: resolvedLimits(100_000),
      calibrationOverheadBytes: 0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("no_reducible_context");
  });

  it("stops bounded summarization without emitting a compaction when aborted mid-summary", async () => {
    const oldUser = { role: "user", content: [{ type: "text", text: "u".repeat(30_000) }], timestamp: 1 };
    const oldAssistant = { role: "assistant", content: [{ type: "text", text: "a".repeat(30_000) }], timestamp: 2 };
    const recentUser = { role: "user", content: [{ type: "text", text: "current request" }], timestamp: 3 };
    const projection = fakeProjection([
      { id: "u1", message: oldUser },
      { id: "a1", message: oldAssistant },
      { id: "u2", message: recentUser },
    ]);
    const controller = new AbortController();
    const registry: SummaryModelRegistryLike & { calls: number } = {
      calls: 0,
      async getApiKeyAndHeaders() {
        return { ok: true, apiKey: "sk-test" };
      },
      streamSimple(_model: unknown, _context: unknown, options?: unknown) {
        this.calls += 1;
        return {
          result() {
            return new Promise((_resolve, reject) => {
              const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
              if (signal?.aborted) {
                reject(new Error("aborted during summary"));
                return;
              }
              signal?.addEventListener("abort", () => reject(new Error("aborted during summary")), { once: true });
            });
          },
        } as never;
      },
    };
    const pending = planByteCompaction({
      sessionManager: fakeSession(projection),
      model: modelFor(),
      modelRegistry: registry,
      resolved: resolvedLimits(100_000),
      calibrationOverheadBytes: 0,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("summary_failed");
    expect(result.message).toContain("aborted during summary");
    expect(registry.calls).toBe(1);
  });

  it("falls back to branch entries when buildSessionProjection is unavailable", async () => {
    const entries: FakeEntry[] = [
      { type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "x".repeat(60_000) }], timestamp: 1 } },
      { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: 2 } },
      { type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: "current" }], timestamp: 3 } },
    ];
    const registry = fakeRegistry();
    const result = await planByteCompaction({
      sessionManager: fakeSession(undefined, entries),
      branchEntries: entries as never[],
      model: modelFor(),
      modelRegistry: registry,
      resolved: resolvedLimits(100_000, { targetPercent: 20 }),
      calibrationOverheadBytes: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.firstKeptEntryId).toBe("a1");
    expect(registry.calls).toBe(1);
  });
});

describe("extension hooks", () => {
  it("turn_end proposes a compaction draft when the calibrated next request crosses autoCompactPercent", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => any>();
    const api = { on(event: string, handler: (event: any, ctx: any) => any) { handlers.set(event, handler); } };
    registerRequestLimitHandlers(api as never);

    const upstream = await startMockUpstream({ handler: async (ctx) => ctx.sendSse(openAiChunks("ok"), 0) });
    mocks.push(upstream);
    const profile = mockProfile({
      requestLimits: { maxBodyBytes: 60_000, warningPercent: 70, autoCompactPercent: 85, targetPercent: 40, maxCompactionAttempts: 1, showNotifications: false },
    });
    configureRequestLimitRuntime(managedWith(profile));
    const base = createDirectStreamSimple("openai-completions")!;
    const wrapped = wrapStreamSimpleWithRequestLimits(base, "mock");
    const model = modelFor("mock");
    model.baseUrl = upstream.baseUrl;
    await runStream(wrapped(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { apiKey: "sk-test", maxRetries: 0 } as never));
    expect(getRequestLimitCalibration("mock", "test-model")).toBeDefined();

    const oldUser = { role: "user", content: [{ type: "text", text: "o".repeat(50_000) }], timestamp: 1 };
    const oldAssistant = { role: "assistant", content: [{ type: "text", text: "a".repeat(1000) }], timestamp: 2 };
    const recentUser = { role: "user", content: [{ type: "text", text: "current" }], timestamp: 3 };
    const projection = fakeProjection([
      { id: "u1", message: oldUser },
      { id: "a1", message: oldAssistant },
      { id: "u2", message: recentUser },
    ]);
    const registry = fakeRegistry();
    const persistedEntries: Array<Record<string, unknown>> = [];
    const ctx = {
      model,
      modelRegistry: registry,
      sessionManager: { ...fakeSession(projection), getSessionId: () => "session-turn", getEntries: () => persistedEntries },
      signal: undefined,
      ui: { notify: () => undefined },
    };
    const result = await handlers.get("turn_end")!(
      {
        outcome: "completed",
        entries: [],
        context: { llmMessages: [oldUser, oldAssistant, recentUser] },
      },
      ctx,
    );
    expect(result?.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ type: "compaction", firstKeptEntryId: "a1" });
    // Stats count the compaction only after the entry exists in the session.
    expect(getRequestLimitStats("mock")?.compactions ?? 0).toBe(0);
    persistedEntries.push(result.entries[0]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(getRequestLimitStats("mock")?.compactions).toBe(1);
    expect(getRequestLimitStats("mock")?.attempts).toBe(1);
    // Attempt limit stops a second compaction in the same session/model.
    const second = await handlers.get("turn_end")!(
      {
        outcome: "completed",
        entries: [],
        context: { llmMessages: [oldUser, oldAssistant, recentUser] },
      },
      ctx,
    );
    expect(second).toBeUndefined();
    expect(registry.calls).toBe(1);
  });

  it("session_before_compact returns a bounded compaction result using event branchEntries", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => any>();
    registerRequestLimitHandlers({ on(event: string, handler: any) { handlers.set(event, handler); } } as never);
    configureRequestLimitRuntime(managedWith(mockProfile({
      requestLimits: { maxBodyBytes: 100_000, targetPercent: 20, showNotifications: false },
    })));
    const entries: FakeEntry[] = [
      { type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "x".repeat(70_000) }], timestamp: 1 } },
      { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: 2 } },
      { type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: "current" }], timestamp: 3 } },
    ];
    const ctx = {
      model: modelFor(),
      modelRegistry: fakeRegistry(),
      sessionManager: fakeSession(undefined, entries),
      ui: { notify: () => undefined },
    };
    const result = await handlers.get("session_before_compact")!(
      { reason: "overflow", willRetry: true, branchEntries: entries, signal: new AbortController().signal },
      ctx,
    );
    expect(result?.compaction).toBeDefined();
    expect(result.compaction.firstKeptEntryId).toBe("a1");
    expect(result.compaction.summary).toContain("BOUNDED SUMMARY");
    expect(result.compaction.tokensBefore).toBeGreaterThan(0);
    expect(getRequestLimitStats("mock")?.compactions ?? 0).toBe(0);
    await handlers.get("session_compact")!(
      { compactionEntry: { details: result.compaction.details } },
      ctx,
    );
    expect(getRequestLimitStats("mock")?.compactions).toBe(1);
  });

  it("does not run paid compaction for locally-triggered byte overflow when autoCompact is off", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => any>();
    registerRequestLimitHandlers({ on(event: string, handler: any) { handlers.set(event, handler); } } as never);
    const upstream = await startMockUpstream({ handler: async (ctx) => ctx.sendSse(openAiChunks("ok"), 0) });
    mocks.push(upstream);
    configureRequestLimitRuntime(managedWith(mockProfile({
      requestLimits: { maxBodyBytes: 500, autoCompact: false, showNotifications: false },
    })));
    const model = modelFor("mock");
    model.baseUrl = upstream.baseUrl;
    const wrapped = wrapStreamSimpleWithRequestLimits(createDirectStreamSimple("openai-completions")!, "mock");
    const blocked = await runStream(wrapped(model, { messages: [{ role: "user", content: "x".repeat(2000), timestamp: 1 }] }, { apiKey: "sk-test", sessionId: "session-auto-off" } as never));
    expect(blocked.error).toBeTruthy();
    const entries: FakeEntry[] = [
      { type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 } },
      { type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: "current" }], timestamp: 2 } },
    ];
    const registry = fakeRegistry();
    const ctx = {
      model,
      modelRegistry: registry,
      sessionManager: { ...fakeSession(undefined, entries), getSessionId: () => "session-auto-off" },
      ui: { notify: () => undefined },
    };
    const result = await handlers.get("session_before_compact")!(
      { reason: "overflow", willRetry: true, branchEntries: entries, signal: new AbortController().signal },
      ctx,
    );
    expect(result).toEqual({ cancel: true });
    expect(registry.calls).toBe(0);
  });

  it("cancels locally-triggered overflow recovery without counting an attempt when the compaction signal aborts", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => any>();
    registerRequestLimitHandlers({ on(event: string, handler: any) { handlers.set(event, handler); } } as never);
    const upstream = await startMockUpstream({ handler: async (ctx) => ctx.sendSse(openAiChunks("ok"), 0) });
    mocks.push(upstream);
    configureRequestLimitRuntime(managedWith(mockProfile({
      requestLimits: { maxBodyBytes: 500, autoCompactPercent: 85, maxCompactionAttempts: 2, showNotifications: false },
    })));
    const model = modelFor("mock");
    model.baseUrl = upstream.baseUrl;
    const wrapped = wrapStreamSimpleWithRequestLimits(createDirectStreamSimple("openai-completions")!, "mock");
    const blocked = await runStream(wrapped(model, { messages: [{ role: "user", content: "x".repeat(2000), timestamp: 1 }] }, { apiKey: "sk-test", sessionId: "session-cancel" } as never));
    expect(blocked.error).toBeTruthy();
    const entries: FakeEntry[] = [
      { type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 } },
      { type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: "current" }], timestamp: 2 } },
    ];
    const registry = fakeRegistry();
    const controller = new AbortController();
    controller.abort();
    const ctx = {
      model,
      modelRegistry: registry,
      sessionManager: { ...fakeSession(undefined, entries), getSessionId: () => "session-cancel" },
      ui: { notify: () => undefined },
    };
    const result = await handlers.get("session_before_compact")!(
      { reason: "overflow", willRetry: true, branchEntries: entries, signal: controller.signal },
      ctx,
    );
    expect(result).toEqual({ cancel: true });
    expect(registry.calls).toBe(0);
    expect(getRequestLimitStats("mock")?.attempts ?? 0).toBe(0);
    expect(getRequestLimitStats("mock")?.compactions ?? 0).toBe(0);
  });

  it("does not cancel native threshold compaction when the byte planner has no cut", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => any>();
    registerRequestLimitHandlers({ on(event: string, handler: any) { handlers.set(event, handler); } } as never);
    configureRequestLimitRuntime(managedWith(mockProfile({
      requestLimits: { maxBodyBytes: 100_000, showNotifications: false },
    })));
    const entries: FakeEntry[] = [
      { type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "x".repeat(150_000) }], timestamp: 1 } },
    ];
    const registry = fakeRegistry();
    const ctx = {
      model: modelFor(),
      modelRegistry: registry,
      sessionManager: fakeSession(undefined, entries),
      ui: { notify: () => undefined },
    };
    const result = await handlers.get("session_before_compact")!(
      { reason: "threshold", willRetry: false, branchEntries: entries, signal: new AbortController().signal },
      ctx,
    );
    expect(result).toBeUndefined();
    expect(registry.calls).toBe(0);
  });
});

describe("requestLimits preservation and fallback scoping", () => {
  it("preserves requestLimits through Endpoint Manager draft round-trip", () => {
    const profile = mockProfile({ requestLimits: { enabled: true, maxBodyMiB: 8, targetPercent: 45, showNotifications: false } });
    const draft = endpointDraftFromProfile(profile);
    const roundTripped = profileFromEndpointDraft(draft);
    expect(roundTripped.requestLimits).toMatchObject({
      enabled: true,
      maxBodyMiB: 8,
      targetPercent: 45,
      showNotifications: false,
    });
  });

  it("does not fall back to a target when a capped primary locally rejects", async () => {
    const primary = await startMockUpstream({ handler: async (ctx) => ctx.sendJson(503, { error: { message: "service unavailable" } }) });
    const backup = await startMockUpstream({ handler: async (ctx) => ctx.sendSse(openAiChunks("backup"), 0) });
    mocks.push(primary, backup);
    configureRequestLimitRuntime({
      version: 1,
      profiles: {
        primary: mockProfile({ id: "primary", requestLimits: { maxBodyBytes: 900, showNotifications: false } }),
        backup: mockProfile({ id: "backup" }),
      },
    });
    const primaryModel = modelFor("primary");
    primaryModel.baseUrl = primary.baseUrl;
    const backupModel = modelFor("backup");
    backupModel.baseUrl = backup.baseUrl;
    const primaryStream = wrapStreamSimpleWithRequestLimits(createDirectStreamSimple("openai-completions", { preserveRetries: true })!, "primary");
    const backupStream = wrapStreamSimpleWithRequestLimits(createDirectStreamSimple("openai-completions", { preserveRetries: true })!, "backup");
    const fallback = createFallbackStreamSimple({
      primaryLabel: "primary",
      primaryStream: primaryStream as never,
      targets: [{ label: "backup/test-model", model: backupModel, streamSimple: backupStream as never }],
    });
    const result = await runStream(fallback(primaryModel, { messages: [{ role: "user", content: "x".repeat(3000), timestamp: 1 }] }, { apiKey: "sk-test", maxRetries: 0 } as never) as AsyncIterable<any>);
    expect(result.error).toMatch(/request limit exceeded|request_too_large/i);
    expect(primary.stats.totalRequests).toBe(0);
    expect(backup.stats.totalRequests).toBe(0);
  });

  it("enforces the fallback target's own cap rather than the uncapped primary's", async () => {
    const primary = await startMockUpstream({ handler: async (ctx) => ctx.sendJson(503, { error: { message: "service unavailable" } }) });
    const backup = await startMockUpstream({ handler: async (ctx) => ctx.sendSse(openAiChunks("backup"), 0) });
    mocks.push(primary, backup);
    configureRequestLimitRuntime({
      version: 1,
      profiles: {
        primary: mockProfile({ id: "primary" }),
        backup: mockProfile({ id: "backup", requestLimits: { maxBodyBytes: 900, showNotifications: false } }),
      },
    });
    const primaryModel = modelFor("primary");
    primaryModel.baseUrl = primary.baseUrl;
    const backupModel = modelFor("backup");
    backupModel.baseUrl = backup.baseUrl;
    const primaryStream = wrapStreamSimpleWithRequestLimits(createDirectStreamSimple("openai-completions", { preserveRetries: true })!, "primary");
    const backupStream = wrapStreamSimpleWithRequestLimits(createDirectStreamSimple("openai-completions", { preserveRetries: true })!, "backup");
    const fallback = createFallbackStreamSimple({
      primaryLabel: "primary",
      primaryStream: primaryStream as never,
      targets: [{ label: "backup/test-model", model: backupModel, streamSimple: backupStream as never }],
    });
    const result = await runStream(fallback(primaryModel, { messages: [{ role: "user", content: "x".repeat(3000), timestamp: 1 }] }, { apiKey: "sk-test", maxRetries: 0 } as never) as AsyncIterable<any>);
    expect(result.error).toMatch(/request limit exceeded|request_too_large/i);
    expect(primary.stats.totalRequests).toBe(1);
    expect(backup.stats.totalRequests).toBe(0);
  });
});

describe("scheduler daemon pre-admission body cap", () => {
  it("rejects an oversized request with 413 before upstream and admits a small one", async () => {
    const upstream = await startMockUpstream({ delayMs: 100 });
    mocks.push(upstream);
    const agentDir = tempDir();
    const route: ClientRouteSpec = {
      profileId: "limited",
      endpointApi: "openai-completions",
      upstreamBaseUrl: upstream.baseUrl,
      maxRequestBodyBytes: 120,
      policy: { maxConcurrent: 1, maxQueueSize: 4, queueTimeoutMs: 5000, strategy: "fifo", retryOnBusy: false, maxRetries: 0, retryDelayMs: 10 },
    };
    const runtime = new SchedulerRuntime({ paths: getSchedulerPaths(agentDir), routes: [route], idleTimeoutMs: 30_000 });
    const fetchFn = runtime.createFetch({ model: "test-model" });
    const big = await fetchFn(`${upstream.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "x".repeat(200) }] }),
    });
    const bigText = await big.text();
    expect(big.status).toBe(413);
    expect(bigText).toMatch(/payload_too_large|too large/);
    expect(upstream.stats.totalRequests).toBe(0);

    const small = await fetchFn(`${upstream.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(small.status).toBe(200);
    await small.text();
    expect(upstream.stats.totalRequests).toBe(1);
  });

  it("buildQueueRoutes carries profile requestLimits into route registrations", async () => {
    const { buildQueueRoutes } = await import("../src/queue-runtime.js");
    const profile = mockProfile({
      requestLimits: { maxBodyMiB: 1 },
      queue: { enabled: true, maxConcurrent: 1, maxQueueSize: 4, queueTimeoutMs: 5000, strategy: "fifo", retryOnBusy: false, maxRetries: 0, retryDelayMs: 10 },
    });
    const built = await buildQueueRoutes({ profile, providerConfig: { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", models: [] } });
    expect("error" in built).toBe(false);
    if ("error" in built) return;
    expect(built.routes[0]?.maxRequestBodyBytes).toBe(1024 * 1024);
  });
});
