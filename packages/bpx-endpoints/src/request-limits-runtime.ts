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
const statsByProfile = new Map<string, ProfileLimitStats>();
const calibrations = new Map<string, RequestLimitCalibration>();
let notifier: Notifier | undefined;

function calibrationKey(provider: string, modelId: string): string {
  return `${provider}\0${modelId}`;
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

export function resolveProfileIdForProvider(providerId: string, modelId?: string): string | undefined {
  const mapped = runtime.providerToProfile.get(providerId);
  if (mapped) return mapped;
  if (runtime.managed?.profiles[providerId]) return providerId;
  // Derived physical provider ids look like `${profileId}--${sanitizedApi}`.
  const dash = providerId.lastIndexOf("--");
  if (dash > 0) {
    const prefix = providerId.slice(0, dash);
    if (runtime.managed?.profiles[prefix]) return prefix;
  }
  if (modelId) {
    for (const profile of Object.values(runtime.managed?.profiles ?? {})) {
      if (profile.modelOverrides && modelId in profile.modelOverrides) return profile.id;
    }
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

export function getRequestLimitCalibration(provider: string, modelId: string): RequestLimitCalibration | undefined {
  return calibrations.get(calibrationKey(provider, modelId));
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
}): void {
  const { profileId, model, context, payload, bytes, resolved } = input;
  const neutralBytes = jsonByteLength(context?.messages ?? []) ?? 0;
  calibrations.set(calibrationKey(input.providerId, model.id), {
    exactBytes: bytes,
    neutralBytes,
    overheadBytes: bytes - neutralBytes,
    updatedAt: Date.now(),
  });
  const stats = ensureStats(profileId);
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
    if (bytes < autoBytes) {
      stats.attempts = 0;
      stats.notifiedNoProgress = false;
    }
    if (bytes < warningBytes) {
      stats.notifiedWarning = false;
    } else if (bytes >= warningBytes && bytes < autoBytes && resolved.showNotifications && !stats.notifiedWarning) {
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
}): void {
  if (input.internal) return;
  const stats = ensureStats(input.profileId);
  stats.blocked += 1;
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
          recordMeasurement({ providerId, profileId, model, context, payload: finalPayload, bytes, resolved });
        }
        if (bytes > maxBytes) {
          recordBlocked({ profileId, model, bytes, maxBytes, resolved, internal });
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
        recordBlocked({ profileId, model, bytes, maxBytes, resolved, internal });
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

function calibrationOverhead(model: Model<Api>): number | undefined {
  const calibration = calibrations.get(calibrationKey(model.provider, model.id));
  return calibration?.overheadBytes;
}

function notifyNoProgress(
  stats: ProfileLimitStats,
  profileId: string,
  model: Model<Api>,
  resolved: ResolvedRequestLimits,
  message: string,
): void {
  if (!resolved.showNotifications || stats.notifiedNoProgress) return;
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

    const stats = ensureStats(profileId);
    const neutralBytes = jsonByteLength(event.context.llmMessages) ?? 0;
    const overhead = calibrationOverhead(model);
    if (overhead === undefined) return undefined;
    const estimate = Math.max(neutralBytes, neutralBytes + overhead);
    const autoBytes = (maxBytes * resolved.autoCompactPercent) / 100;
    const warningBytes = (maxBytes * resolved.warningPercent) / 100;
    if (estimate < autoBytes) {
      if (estimate < warningBytes) stats.notifiedWarning = false;
      stats.attempts = 0;
      stats.notifiedNoProgress = false;
      return undefined;
    }
    if (!resolved.autoCompact || resolved.maxCompactionAttempts <= 0 || stats.attempts >= resolved.maxCompactionAttempts) {
      notifyNoProgress(stats, profileId, model, resolved, `request estimate is ${formatBytes(estimate)} (threshold ${resolved.autoCompactPercent}% of ${formatBytes(maxBytes)}); use /compact manually.`);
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
    stats.attempts += 1;
    if (!result.ok) {
      notifyNoProgress(stats, profileId, model, resolved, result.message);
      return undefined;
    }
    stats.compactions += 1;
    stats.lastCompaction = {
      at: Date.now(),
      beforeBytes: result.plan.estimatedBefore,
      afterBytes: result.plan.estimatedAfter,
      summarizedMessages: result.plan.summarizedMessages,
      keptMessages: result.plan.keptMessages,
    };
    if (resolved.showNotifications) {
      notify(
        `bpx-endpoints compacted ${modelContextName(profileId, model)}: ${formatBytes(result.plan.estimatedBefore)} -> ${formatBytes(result.plan.estimatedAfter)} (${result.plan.summarizedMessages} messages summarized, target ${resolved.targetPercent}% of ${formatBytes(maxBytes)}).`,
        "info",
      );
    }
    return {
      entries: [
        ...entries,
        {
          type: "compaction",
          summary: result.plan.summary,
          firstKeptEntryId: result.plan.firstKeptEntryId,
          details: {
            source: "bpx-endpoints-request-limits",
            estimatedBeforeBytes: result.plan.estimatedBefore,
            estimatedAfterBytes: result.plan.estimatedAfter,
            targetPercent: resolved.targetPercent,
          },
        },
      ],
    };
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
    const overhead = calibrationOverhead(model) ?? 0;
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
      if (event.reason !== "manual" || result.code === "no_reducible_context") {
        notify(`bpx-endpoints compaction for ${modelContextName(profileId, model)} cancelled: ${result.message}`, "warning");
      }
      return { cancel: true };
    }
    const stats = ensureStats(profileId);
    stats.compactions += 1;
    stats.lastCompaction = {
      at: Date.now(),
      beforeBytes: result.plan.estimatedBefore,
      afterBytes: result.plan.estimatedAfter,
      summarizedMessages: result.plan.summarizedMessages,
      keptMessages: result.plan.keptMessages,
    };
    if (resolved.showNotifications) {
      notify(
        `bpx-endpoints compacted ${modelContextName(profileId, model)} (${event.reason}): ${formatBytes(result.plan.estimatedBefore)} -> ${formatBytes(result.plan.estimatedAfter)}.`,
        "info",
      );
    }
    return {
      compaction: {
        summary: result.plan.summary,
        firstKeptEntryId: result.plan.firstKeptEntryId,
        tokensBefore: result.plan.tokensBefore,
        details: {
          source: "bpx-endpoints-request-limits",
          estimatedBeforeBytes: result.plan.estimatedBefore,
          estimatedAfterBytes: result.plan.estimatedAfter,
        },
      },
    };
  });

}

// Exposed for tests only: reset transient calibration state.
export function resetRequestLimitRuntimeForTests(): void {
  calibrations.clear();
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
