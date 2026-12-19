/**
 * Runtime enforcement and lifecycle hooks for per-endpoint request limits.
 *
 * Two layers work together:
 * 1. Exact transport guard: the provider streamSimple wrapper measures the
 *    final provider payload in bytes before the adapter sends it and rejects
 *    oversized bodies locally with a 413-style error, so nothing over the cap
 *    reaches the upstream (or holds a queue slot).
 * 2. Proactive compaction: turn_end/agent_before_settle and the
 *    session_before_compact hook use the same byte measurements to compact
 *    old context before the next request crosses the threshold.
 */

import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { planByteCompaction, type CompactionSessionLike, type SummaryModelRegistryLike } from "./request-compaction.js";
import {
  INTERNAL_REQUEST_MARK,
  classifyPayloadBytes,
  formatBytes,
  isRequestLimitErrorText,
  jsonByteLength,
  requestLimitErrorText,
  resolveRequestLimits,
  type PayloadCategoryBreakdown,
  type ResolvedRequestLimits,
} from "./request-limits.js";
import type { ManagedConfig } from "./types.js";

export interface RequestLimitStreamSimple {
  (model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream;
}

export interface RequestLimitCalibration {
  exactBytes: number;
  neutralBytes: number;
  overheadBytes: number;
  updatedAt: number;
}

export interface ProfileLimitStats {
  profileId: string;
  requests: number;
  totalBytes: number;
  maxObservedBytes: number;
  lastBytes?: number;
  lastAt?: number;
  lastModelId?: string;
  lastCategories?: PayloadCategoryBreakdown;
  warnings: number;
  compactions: number;
  blocked: number;
  attempts: number;
  notifiedWarning: boolean;
  notifiedNoProgress: boolean;
  lastCompaction?: {
    at: number;
    beforeBytes: number;
    afterBytes: number;
    summarizedMessages: number;
    keptMessages: number;
  };
}

export interface RequestLimitRuntimeSnapshot {
  managed: ManagedConfig | undefined;
  providerToProfile: Map<string, string>;
}

type NotifyLevel = "info" | "warning" | "error";
type Notifier = (message: string, level: NotifyLevel) => void;

const runtime: RequestLimitRuntimeSnapshot = {
  managed: undefined,
  providerToProfile: new Map(),
};
interface SessionLimitState {
  attempts: number;
  notifiedWarning: boolean;
  notifiedNoProgress: boolean;
  localBlockedAt?: number;
}

const statsByProfile = new Map<string, ProfileLimitStats>();
const calibrations = new Map<string, RequestLimitCalibration>();
const sessionStates = new Map<string, SessionLimitState>();
let notifier: Notifier | undefined;

function normalizeSessionId(sessionId?: string): string {
  return sessionId && sessionId.length > 0 ? sessionId : "default";
}

function calibrationKey(sessionId: string | undefined, provider: string, modelId: string): string {
  return `${normalizeSessionId(sessionId)}\0${provider}\0${modelId}`;
}

function stateKey(sessionId: string | undefined, profileId: string, modelId: string): string {
  return `${normalizeSessionId(sessionId)}\0${profileId}\0${modelId}`;
}

function ensureSessionState(sessionId: string | undefined, profileId: string, modelId: string): SessionLimitState {
  const key = stateKey(sessionId, profileId, modelId);
  let state = sessionStates.get(key);
  if (!state) {
    state = { attempts: 0, notifiedWarning: false, notifiedNoProgress: false };
    sessionStates.set(key, state);
  }
  return state;
}

function hasRecentLocalBlock(sessionId: string | undefined, profileId: string, modelId: string, windowMs = 120_000): SessionLimitState | undefined {
  const now = Date.now();
  const exact = sessionStates.get(stateKey(sessionId, profileId, modelId));
  if (exact?.localBlockedAt && now - exact.localBlockedAt <= windowMs) return exact;
  // If options.sessionId was absent on the blocked request (some adapters drop
  // it), accept a recent block for the same profile+model in another scope.
  const suffix = `\0${profileId}\0${modelId}`;
  for (const [key, state] of sessionStates) {
    if (key.endsWith(suffix) && state.localBlockedAt && now - state.localBlockedAt <= windowMs) return state;
  }
  return undefined;
}

function ensureStats(profileId: string): ProfileLimitStats {
  let stats = statsByProfile.get(profileId);
  if (!stats) {
    stats = {
      profileId,
      requests: 0,
      totalBytes: 0,
      maxObservedBytes: 0,
      warnings: 0,
      compactions: 0,
      blocked: 0,
      attempts: 0,
      notifiedWarning: false,
      notifiedNoProgress: false,
    };
    statsByProfile.set(profileId, stats);
  }
  return stats;
}

function notify(message: string, level: NotifyLevel): void {
  try {
    notifier?.(message, level);
  } catch {
    // UI notifications must never break the request path
  }
}

/** Update the managed config snapshot and provider-to-logical-profile map. */
export function configureRequestLimitRuntime(managed: ManagedConfig | undefined, byProfile?: Map<string, string[]>): void {
  runtime.managed = managed;
  runtime.providerToProfile = new Map();
  if (managed) {
    for (const profileId of Object.keys(managed.profiles)) runtime.providerToProfile.set(profileId, profileId);
  }
  if (byProfile) {
    for (const [profileId, providerIds] of byProfile) {
      for (const providerId of providerIds) runtime.providerToProfile.set(providerId, profileId);
    }
  }
  // Drop per-session transient flags that no longer belong to an enabled profile.
  for (const profileId of statsByProfile.keys()) {
    if (!managed?.profiles[profileId]) statsByProfile.delete(profileId);
  }
}

export function resolveProfileIdForProvider(providerId: string, _modelId?: string): string | undefined {
  const mapped = runtime.providerToProfile.get(providerId);
  if (mapped) return mapped;
  if (runtime.managed?.profiles[providerId]) return providerId;
  // Derived physical provider ids look like `${profileId}--${sanitizedApi}`.
  const dash = providerId.lastIndexOf("--");
  if (dash > 0) {
    const prefix = providerId.slice(0, dash);
    if (runtime.managed?.profiles[prefix]) return prefix;
  }
  return undefined;
}

export function getRequestLimitStats(profileId: string): ProfileLimitStats | undefined {
  const stats = statsByProfile.get(profileId);
  return stats ? { ...stats, lastCategories: stats.lastCategories ? { ...stats.lastCategories } : undefined, lastCompaction: stats.lastCompaction ? { ...stats.lastCompaction } : undefined } : undefined;
}

export function resetRequestLimitStats(profileId?: string): void {
  if (profileId) statsByProfile.delete(profileId);
  else statsByProfile.clear();
}

export function getRequestLimitCalibration(provider: string, modelId: string, sessionId?: string): RequestLimitCalibration | undefined {
  return calibrations.get(calibrationKey(sessionId, provider, modelId));
}

function modelLimitBytes(model: Model<Api>): number | undefined {
  const limits = (model as unknown as { inputLimits?: { maxRequestBytes?: unknown } }).inputLimits;
  const value = limits?.maxRequestBytes;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function resolveActiveLimits(providerId: string, model: Model<Api>): { profileId: string | undefined; resolved: ResolvedRequestLimits } {
  const profileId = resolveProfileIdForProvider(providerId, model.id);
  const profile = profileId ? runtime.managed?.profiles[profileId] : undefined;
  return { profileId, resolved: resolveRequestLimits(profile, modelLimitBytes(model)) };
}

function maybeNotifyThreshold(text: string, level: NotifyLevel): void {
  notify(text, level);
}

function recordMeasurement(input: {
  providerId: string;
  profileId: string;
  model: Model<Api>;
  context: Context;
  payload: unknown;
  bytes: number;
  resolved: ResolvedRequestLimits;
  sessionId?: string;
}): void {
  const { profileId, model, context, payload, bytes, resolved } = input;
  const neutralBytes = jsonByteLength(context?.messages ?? []) ?? 0;
  calibrations.set(calibrationKey(input.sessionId, input.providerId, model.id), {
    exactBytes: bytes,
    neutralBytes,
    overheadBytes: bytes - neutralBytes,
    updatedAt: Date.now(),
  });
  const stats = ensureStats(profileId);
  const sessionState = ensureSessionState(input.sessionId, profileId, model.id);
  stats.requests += 1;
  stats.totalBytes += bytes;
  stats.maxObservedBytes = Math.max(stats.maxObservedBytes, bytes);
  stats.lastBytes = bytes;
  stats.lastAt = Date.now();
  stats.lastModelId = model.id;
  stats.lastCategories = classifyPayloadBytes(payload);
  const maxBytes = resolved.maxBodyBytes!;
  const autoBytes = (maxBytes * resolved.autoCompactPercent) / 100;
  const warningBytes = (maxBytes * resolved.warningPercent) / 100;
  if (bytes <= maxBytes) {
    sessionState.localBlockedAt = undefined;
    if (bytes < autoBytes) {
      sessionState.attempts = 0;
      sessionState.notifiedNoProgress = false;
      stats.attempts = 0;
      stats.notifiedNoProgress = false;
    }
    if (bytes < warningBytes) {
      sessionState.notifiedWarning = false;
      stats.notifiedWarning = false;
    } else if (bytes >= warningBytes && bytes < autoBytes && resolved.showNotifications && !sessionState.notifiedWarning) {
      sessionState.notifiedWarning = true;
      stats.notifiedWarning = true;
      stats.warnings += 1;
      maybeNotifyThreshold(
        `bpx-endpoints: ${profileId}/${model.id} request is ${formatBytes(bytes)} (${Math.round((bytes / maxBytes) * 100)}% of ${formatBytes(maxBytes)}); proactive compaction starts at ${resolved.autoCompactPercent}%.`,
        "warning",
      );
    }
  }
}

function recordBlocked(input: {
  profileId: string;
  model: Model<Api>;
  bytes: number;
  maxBytes: number;
  resolved: ResolvedRequestLimits;
  internal: boolean;
  sessionId?: string;
}): void {
  if (input.internal) return;
  const stats = ensureStats(input.profileId);
  stats.blocked += 1;
  ensureSessionState(input.sessionId, input.profileId, input.model.id).localBlockedAt = Date.now();
  if (input.resolved.showNotifications) {
    maybeNotifyThreshold(
      `bpx-endpoints blocked ${input.profileId}/${input.model.id}: request is ${formatBytes(input.bytes)} (${input.bytes} bytes), cap is ${formatBytes(input.maxBytes)} (${input.maxBytes} bytes). Run /compact or /endpoints compact.`,
      "error",
    );
  }
}

/**
 * Wrap one provider streamSimple implementation with the exact request-body
 * guard. When no cap applies, the original function is called directly.
 */
export function wrapStreamSimpleWithRequestLimits(
  original: RequestLimitStreamSimple,
  providerId: string,
): RequestLimitStreamSimple {
  return (model, context, options) => {
    const { profileId, resolved } = resolveActiveLimits(providerId, model);
    const maxBytes = resolved.maxBodyBytes;
    if (!resolved.enabled || maxBytes === undefined || maxBytes <= 0 || profileId === undefined) {
      return original(model, context, options);
    }
    const internal = Boolean((options as Record<PropertyKey, unknown> | undefined)?.[INTERNAL_REQUEST_MARK]);
    const sessionId = (options as { sessionId?: unknown } | undefined)?.sessionId;
    const requestSessionId = typeof sessionId === "string" ? sessionId : undefined;
    const originalOnPayload = options?.onPayload;
    const cleanOptions: Record<PropertyKey, unknown> = { ...(options ?? {}) };
    delete cleanOptions[INTERNAL_REQUEST_MARK];

    let measuredBytes: number | undefined;
    const wrappedOnPayload = async (payload: unknown, payloadModel: Model<Api>): Promise<unknown> => {
      let finalPayload = payload;
      if (originalOnPayload) {
        const next = await originalOnPayload(payload, payloadModel);
        if (next !== undefined) finalPayload = next;
      }
      const bytes = jsonByteLength(finalPayload);
      if (bytes !== undefined) {
        measuredBytes = bytes;
        if (!internal) {
          recordMeasurement({ providerId, profileId, model, context, payload: finalPayload, bytes, resolved, sessionId: requestSessionId });
        }
        if (bytes > maxBytes) {
          recordBlocked({ profileId, model, bytes, maxBytes, resolved, internal, sessionId: requestSessionId });
          throw new Error(requestLimitErrorText(bytes, maxBytes, profileId));
        }
      }
      return finalPayload;
    };

    const optionsWithFetch = options as (SimpleStreamOptions & { fetch?: typeof fetch }) | undefined;
    const callerFetch = (optionsWithFetch?.fetch ?? globalThis.fetch) as typeof fetch;
    const wrappedFetch: typeof fetch = async (input, init) => {
      const body = init?.body;
      let bytes: number | undefined;
      if (typeof body === "string") bytes = Buffer.byteLength(body, "utf8");
      else if (body instanceof Uint8Array) bytes = body.byteLength;
      else if (body instanceof ArrayBuffer) bytes = body.byteLength;
      if (bytes !== undefined && bytes > maxBytes) {
        recordBlocked({ profileId, model, bytes, maxBytes, resolved, internal, sessionId: requestSessionId });
        throw new Error(requestLimitErrorText(bytes, maxBytes, profileId));
      }
      if (bytes !== undefined && !internal && measuredBytes === undefined) {
        // Some adapter may serialize without an object payload hook; record the
        // exact wire bytes if possible. We do not have the neutral message bytes
        // here, so only stats/guard apply.
      }
      return callerFetch(input, init);
    };

    const adapterOptions = {
      ...cleanOptions,
      onPayload: wrappedOnPayload,
      fetch: wrappedFetch,
    } as SimpleStreamOptions;
    return original(model, context, adapterOptions);
  };
}

function setNotifierFromContext(ctx: ExtensionContext): void {
  notifier = (message, level) => {
    try {
      ctx.ui.notify(message, level);
    } catch {
      // ignore UI failures
    }
  };
}

function modelContextName(profileId: string, model: Model<Api>): string {
  return `${profileId}/${model.id}`;
}

function sessionIdFromContext(ctx: ExtensionContext): string | undefined {
  try {
    const manager = ctx.sessionManager as unknown as { getSessionId?: () => string };
    const value = manager.getSessionId?.();
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function calibrationOverhead(model: Model<Api>, sessionId?: string): number | undefined {
  const calibration = calibrations.get(calibrationKey(sessionId, model.provider, model.id));
  if (calibration) return calibration.overheadBytes;
  if (!sessionId) return undefined;
  // Older/custom adapters sometimes drop sessionId from options; a calibration
  // under the default scope is still a safer measurement than none.
  return calibrations.get(calibrationKey(undefined, model.provider, model.id))?.overheadBytes;
}

function notifyNoProgress(
  stats: ProfileLimitStats,
  state: SessionLimitState,
  profileId: string,
  model: Model<Api>,
  resolved: ResolvedRequestLimits,
  message: string,
): void {
  if (!resolved.showNotifications || state.notifiedNoProgress) return;
  state.notifiedNoProgress = true;
  stats.notifiedNoProgress = true;
  notify(`bpx-endpoints: automatic compaction skipped for ${modelContextName(profileId, model)}: ${message}`, "warning");
}

/**
 * Register the proactive compaction and request-limit lifecycle hooks.
 * Called once by the extension entry after providers are registered.
 */
type BoundaryEventLike = {
  outcome?: string;
  entries?: Array<{ type: string }>;
  context?: { llmMessages?: unknown[] };
};

type LooseExtensionApi = {
  on(event: string, handler: (event: any, ctx: ExtensionContext) => any): void;
};

export function registerRequestLimitHandlers(pi: ExtensionAPI): void {
  const api = pi as unknown as LooseExtensionApi;
  api.on("session_start", async (_event, ctx: ExtensionContext) => {
    setNotifierFromContext(ctx);
    sessionStates.clear();
    calibrations.clear();
    for (const stats of statsByProfile.values()) {
      stats.attempts = 0;
      stats.notifiedWarning = false;
      stats.notifiedNoProgress = false;
    }
  });

  api.on("turn_end", async (rawEvent: BoundaryEventLike, ctx: ExtensionContext) => {
    setNotifierFromContext(ctx);
    // Older Pi builds fire turn_end without the boundary preview/draft fields;
    // skip proactive compaction there and rely on session_before_compact.
    const event = rawEvent as BoundaryEventLike;
    if (!event?.context || !Array.isArray(event.context.llmMessages)) return undefined;
    const entries = Array.isArray(event.entries) ? event.entries : [];
    const model = ctx.model;
    if (!model) return undefined;
    const profileId = resolveProfileIdForProvider(model.provider, model.id);
    if (!profileId) return undefined;
    const profile = runtime.managed?.profiles[profileId];
    const resolved = resolveRequestLimits(profile, modelLimitBytes(model));
    const maxBytes = resolved.maxBodyBytes;
    if (!resolved.enabled || maxBytes === undefined || maxBytes <= 0) return undefined;
    if (event.outcome === "aborted" || event.outcome === "error") return undefined;
    if (entries.some((draft) => draft.type === "compaction")) return undefined;

    const sessionId = sessionIdFromContext(ctx);
    const stats = ensureStats(profileId);
    const sessionState = ensureSessionState(sessionId, profileId, model.id);
    const neutralBytes = jsonByteLength(event.context.llmMessages) ?? 0;
    const overhead = calibrationOverhead(model, sessionId);
    if (overhead === undefined) return undefined;
    const estimate = Math.max(neutralBytes, neutralBytes + overhead);
    const autoBytes = (maxBytes * resolved.autoCompactPercent) / 100;
    const warningBytes = (maxBytes * resolved.warningPercent) / 100;
    if (estimate < autoBytes) {
      if (estimate < warningBytes) {
        sessionState.notifiedWarning = false;
        stats.notifiedWarning = false;
      }
      sessionState.attempts = 0;
      sessionState.notifiedNoProgress = false;
      stats.attempts = 0;
      stats.notifiedNoProgress = false;
      return undefined;
    }
    if (!resolved.autoCompact || resolved.maxCompactionAttempts <= 0 || sessionState.attempts >= resolved.maxCompactionAttempts) {
      notifyNoProgress(stats, sessionState, profileId, model, resolved, `request estimate is ${formatBytes(estimate)} (threshold ${resolved.autoCompactPercent}% of ${formatBytes(maxBytes)}); use /compact manually.`);
      return undefined;
    }

    const result = await planByteCompaction({
      sessionManager: ctx.sessionManager as unknown as CompactionSessionLike,
      model,
      modelRegistry: ctx.modelRegistry as unknown as SummaryModelRegistryLike,
      resolved,
      calibrationOverheadBytes: overhead,
      currentNeutralBytes: neutralBytes,
      signal: ctx.signal,
    });
    sessionState.attempts += 1;
    stats.attempts = sessionState.attempts;
    if (!result.ok) {
      notifyNoProgress(stats, sessionState, profileId, model, resolved, result.message);
      return undefined;
    }
    const plan = result.plan;
    const draft: Record<string, unknown> = {
      type: "compaction",
      summary: plan.summary,
      firstKeptEntryId: plan.firstKeptEntryId,
      details: {
        source: "bpx-endpoints-request-limits",
        profileId,
        modelId: model.id,
        estimatedBeforeBytes: plan.estimatedBefore,
        estimatedAfterBytes: plan.estimatedAfter,
        targetPercent: resolved.targetPercent,
        showNotifications: resolved.showNotifications,
        summarizedMessages: plan.summarizedMessages,
        keptMessages: plan.keptMessages,
      },
    };
    // The boundary runner persists drafts after this handler returns. Count the
    // compaction only once the entry actually exists in the session.
    setTimeout(() => {
      try {
        const manager = ctx.sessionManager as unknown as { getEntries?: () => Array<Record<string, unknown>> };
        const persisted = manager.getEntries?.().some((entry) => {
          const details = entry.details as Record<string, unknown> | undefined;
          return entry.type === "compaction" && entry.summary === plan.summary && details?.source === "bpx-endpoints-request-limits";
        });
        if (!persisted) return;
        stats.compactions += 1;
        stats.lastCompaction = {
          at: Date.now(),
          beforeBytes: plan.estimatedBefore,
          afterBytes: plan.estimatedAfter,
          summarizedMessages: plan.summarizedMessages,
          keptMessages: plan.keptMessages,
        };
        if (resolved.showNotifications) {
          notify(
            `bpx-endpoints compacted ${modelContextName(profileId, model)}: ${formatBytes(plan.estimatedBefore)} -> ${formatBytes(plan.estimatedAfter)} (${plan.summarizedMessages} messages summarized, target ${resolved.targetPercent}% of ${formatBytes(maxBytes)}).`,
            "info",
          );
        }
      } catch {
        // stats are best-effort
      }
    }, 0);
    return { entries: [...entries, draft as never] };
  });

  api.on("session_before_compact", async (event: any, ctx: ExtensionContext) => {
    setNotifierFromContext(ctx);
    const model = ctx.model;
    if (!model) return undefined;
    const profileId = resolveProfileIdForProvider(model.provider, model.id);
    if (!profileId) return undefined;
    const profile = runtime.managed?.profiles[profileId];
    const resolved = resolveRequestLimits(profile, modelLimitBytes(model));
    const maxBytes = resolved.maxBodyBytes;
    if (!resolved.enabled || maxBytes === undefined || maxBytes <= 0) return undefined;
    const sessionId = sessionIdFromContext(ctx);
    const localState = event.reason === "overflow" ? hasRecentLocalBlock(sessionId, profileId, model.id) : undefined;
    const localOverflow = localState !== undefined;
    if (localState) localState.localBlockedAt = undefined;
    const state = localState ?? ensureSessionState(sessionId, profileId, model.id);

    // Manual compaction is explicit user intent. Native threshold/overflow
    // compaction belongs to Pi; a byte-planner miss must not cancel it.
    // Locally-triggered byte overflow is ours: enforce autoCompact/attempt caps
    // and cancel instead of letting a paid summarization or doomed retry run.
    if (localOverflow && (!resolved.autoCompact || resolved.maxCompactionAttempts <= 0 || state.attempts >= resolved.maxCompactionAttempts)) {
      notify(
        `bpx-endpoints: byte-overflow compaction skipped for ${modelContextName(profileId, model)} (autoCompact ${resolved.autoCompact ? "on" : "off"}, attempts ${state.attempts}/${resolved.maxCompactionAttempts}); run /compact manually.`,
        "warning",
      );
      return { cancel: true };
    }
    if (event.reason !== "manual" && !resolved.autoCompact) {
      return localOverflow ? { cancel: true } : undefined;
    }

    const overhead = calibrationOverhead(model, sessionId) ?? 0;
    const result = await planByteCompaction({
      sessionManager: ctx.sessionManager as unknown as CompactionSessionLike,
      model,
      modelRegistry: ctx.modelRegistry as unknown as SummaryModelRegistryLike,
      resolved,
      calibrationOverheadBytes: overhead,
      branchEntries: Array.isArray(event.branchEntries) ? event.branchEntries : undefined,
      customInstructions: event.customInstructions,
      signal: event.signal,
    });
    if (!result.ok) {
      if (localOverflow) {
        notify(`bpx-endpoints compaction for ${modelContextName(profileId, model)} cancelled: ${result.message}`, "warning");
        return { cancel: true };
      }
      // Let Pi's native/manual path handle it; do not cancel unrelated compaction.
      return undefined;
    }
    if (localOverflow) {
      state.attempts += 1;
      ensureStats(profileId).attempts = state.attempts;
    }
    return {
      compaction: {
        summary: result.plan.summary,
        firstKeptEntryId: result.plan.firstKeptEntryId,
        tokensBefore: result.plan.tokensBefore,
        details: {
          source: "bpx-endpoints-request-limits",
          profileId,
          modelId: model.id,
          reason: event.reason,
          estimatedBeforeBytes: result.plan.estimatedBefore,
          estimatedAfterBytes: result.plan.estimatedAfter,
          summarizedMessages: result.plan.summarizedMessages,
          keptMessages: result.plan.keptMessages,
          showNotifications: resolved.showNotifications,
        },
      },
    };
  });

  api.on("session_compact", async (event: any, ctx: ExtensionContext) => {
    setNotifierFromContext(ctx);
    const details = event?.compactionEntry?.details;
    if (!details || details.source !== "bpx-endpoints-request-limits" || typeof details.profileId !== "string") return;
    const stats = ensureStats(details.profileId);
    stats.compactions += 1;
    if (typeof details.estimatedBeforeBytes === "number" && typeof details.estimatedAfterBytes === "number") {
      stats.lastCompaction = {
        at: Date.now(),
        beforeBytes: details.estimatedBeforeBytes,
        afterBytes: details.estimatedAfterBytes,
        summarizedMessages: typeof details.summarizedMessages === "number" ? details.summarizedMessages : 0,
        keptMessages: typeof details.keptMessages === "number" ? details.keptMessages : 0,
      };
    }
    if (details.showNotifications !== false) {
      notify(
        `bpx-endpoints compacted ${details.profileId}/${details.modelId ?? "model"}: ${formatBytes(details.estimatedBeforeBytes ?? 0)} -> ${formatBytes(details.estimatedAfterBytes ?? 0)}.`,
        "info",
      );
    }
  });

}

// Exposed for tests only: reset transient calibration state.
export function resetRequestLimitRuntimeForTests(): void {
  calibrations.clear();
  sessionStates.clear();
  statsByProfile.clear();
  runtime.managed = undefined;
  runtime.providerToProfile = new Map();
  notifier = undefined;
}

export function isRequestLimitError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return isRequestLimitErrorText(text);
}

// Re-exported so extension lifecycle code can reference the marker without
// importing the pure policy module separately.
export { INTERNAL_REQUEST_MARK };
