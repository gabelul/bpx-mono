/**
 * Request-body limit policy: normalization, effective cap resolution and
 * byte/serialization helpers shared by the provider guard, compaction planner,
 * scheduler daemon and /endpoints commands.
 *
 * Deliberately Pi-free so the daemon, command layer and tests can use it.
 */

import type { EndpointProfile, RequestLimitsConfig } from "./types.js";

export const MIB = 1024 * 1024;

export const REQUEST_LIMIT_DEFAULTS = {
  warningPercent: 75,
  autoCompactPercent: 85,
  targetPercent: 55,
  autoCompact: true,
  maxCompactionAttempts: 2,
  showNotifications: true,
} as const;

export const REQUEST_LIMIT_ERROR_PREFIX = "413 bpx-endpoints request limit exceeded";

/** Internal marker carried on stream options for summarization calls so they do not pollute conversation calibration/stats. */
export const INTERNAL_REQUEST_MARK = Symbol.for("bpx.requestLimits.internal");

export interface ResolvedRequestLimits {
  enabled: boolean;
  /** Effective hard cap in bytes; undefined when no cap is configured. */
  maxBodyBytes?: number;
  warningPercent: number;
  autoCompactPercent: number;
  targetPercent: number;
  autoCompact: boolean;
  maxCompactionAttempts: number;
  showNotifications: boolean;
  /** Where the hard cap came from. */
  capSource?: "profile" | "model" | "profile+model";
  /** Set when an explicit requestLimits object is present (even if disabled). */
  configured: boolean;
}

const DISABLED_LIMITS: ResolvedRequestLimits = {
  enabled: false,
  warningPercent: REQUEST_LIMIT_DEFAULTS.warningPercent,
  autoCompactPercent: REQUEST_LIMIT_DEFAULTS.autoCompactPercent,
  targetPercent: REQUEST_LIMIT_DEFAULTS.targetPercent,
  autoCompact: REQUEST_LIMIT_DEFAULTS.autoCompact,
  maxCompactionAttempts: REQUEST_LIMIT_DEFAULTS.maxCompactionAttempts,
  showNotifications: REQUEST_LIMIT_DEFAULTS.showNotifications,
  configured: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireBoolean(value: unknown, profileId: string, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Profile ${profileId}: requestLimits.${field} must be a boolean`);
  return value;
}

function percent(value: unknown, fallback: number, profileId: string, field: string, allowZero = false): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Profile ${profileId}: requestLimits.${field} must be a number`);
  const min = allowZero ? 0 : 1;
  if (value < min || value > 100) throw new Error(`Profile ${profileId}: requestLimits.${field} must be between ${min} and 100`);
  return value;
}

function positiveInteger(value: unknown, profileId: string, field: string, allowZero = false): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`Profile ${profileId}: requestLimits.${field} must be ${allowZero ? "a non-negative" : "a positive"} integer`);
  }
  return value;
}

/**
 * Validate and normalize a profile requestLimits object.
 * Returns undefined when the input is undefined (feature not configured).
 */
export function normalizeRequestLimitsConfig(input: unknown, profileId: string): RequestLimitsConfig | undefined {
  if (input === undefined) return undefined;
  if (!isRecord(input)) throw new Error(`Profile ${profileId}: requestLimits must be an object`);
  const enabled = input.enabled === undefined ? true : requireBoolean(input.enabled, profileId, "enabled");

  let maxBodyBytes: number | undefined;
  let maxBodyMiB: number | undefined;
  if (input.maxBodyBytes !== undefined) {
    maxBodyBytes = positiveInteger(input.maxBodyBytes, profileId, "maxBodyBytes");
  }
  if (input.maxBodyMiB !== undefined) {
    if (typeof input.maxBodyMiB !== "number" || !Number.isFinite(input.maxBodyMiB) || input.maxBodyMiB <= 0) {
      throw new Error(`Profile ${profileId}: requestLimits.maxBodyMiB must be a positive number`);
    }
    maxBodyMiB = input.maxBodyMiB;
  }

  const warningPercent = percent(input.warningPercent, REQUEST_LIMIT_DEFAULTS.warningPercent, profileId, "warningPercent");
  const autoCompactPercent = percent(input.autoCompactPercent, REQUEST_LIMIT_DEFAULTS.autoCompactPercent, profileId, "autoCompactPercent");
  const targetPercent = percent(input.targetPercent, REQUEST_LIMIT_DEFAULTS.targetPercent, profileId, "targetPercent");
  if (warningPercent > autoCompactPercent) {
    throw new Error(`Profile ${profileId}: requestLimits.warningPercent must not exceed autoCompactPercent`);
  }
  if (targetPercent >= autoCompactPercent) {
    throw new Error(`Profile ${profileId}: requestLimits.targetPercent must be lower than autoCompactPercent`);
  }
  const autoCompact = input.autoCompact === undefined ? REQUEST_LIMIT_DEFAULTS.autoCompact : requireBoolean(input.autoCompact, profileId, "autoCompact");
  const maxCompactionAttempts =
    input.maxCompactionAttempts === undefined
      ? REQUEST_LIMIT_DEFAULTS.maxCompactionAttempts
      : positiveInteger(input.maxCompactionAttempts, profileId, "maxCompactionAttempts", true);
  const showNotifications =
    input.showNotifications === undefined
      ? REQUEST_LIMIT_DEFAULTS.showNotifications
      : requireBoolean(input.showNotifications, profileId, "showNotifications");

  return {
    enabled,
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(maxBodyMiB !== undefined ? { maxBodyMiB } : {}),
    warningPercent,
    autoCompactPercent,
    targetPercent,
    autoCompact,
    maxCompactionAttempts,
    showNotifications,
  };
}

function positiveLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** Profile-level cap in bytes from requestLimits, or undefined when none is set/disabled. */
export function profileRequestLimitBytes(profile: Pick<EndpointProfile, "requestLimits"> | undefined): number | undefined {
  const config = profile?.requestLimits;
  if (!config || config.enabled === false) return undefined;
  if (config.maxBodyBytes !== undefined) return positiveLimit(config.maxBodyBytes);
  if (config.maxBodyMiB !== undefined) return positiveLimit(Math.floor(config.maxBodyMiB * MIB));
  return undefined;
}

/**
 * Resolve the active request policy for one profile + model.
 *
 * - Explicit requestLimits.enabled=false disables all limit handling.
 * - Explicit requestLimits with a cap uses min(profile cap, model maxRequestBytes).
 * - requestLimits without a cap falls back to the model maxRequestBytes when present.
 * - No requestLimits but a model maxRequestBytes enables the hard guard with default thresholds.
 */
export function resolveRequestLimits(
  profile: Pick<EndpointProfile, "requestLimits"> | undefined,
  modelMaxRequestBytes: number | undefined,
): ResolvedRequestLimits {
  const modelLimit = positiveLimit(modelMaxRequestBytes);
  const config = profile?.requestLimits;
  if (config) {
    if (config.enabled === false) return { ...DISABLED_LIMITS, configured: true };
    const profileLimit = profileRequestLimitBytes(profile);
    if (profileLimit === undefined && modelLimit === undefined) {
      return { ...DISABLED_LIMITS, configured: true, autoCompact: config.autoCompact ?? true };
    }
    const cap = profileLimit !== undefined && modelLimit !== undefined ? Math.min(profileLimit, modelLimit) : (profileLimit ?? modelLimit!);
    const capSource = profileLimit !== undefined && modelLimit !== undefined ? "profile+model" : profileLimit !== undefined ? "profile" : "model";
    return {
      enabled: true,
      maxBodyBytes: cap,
      warningPercent: config.warningPercent ?? REQUEST_LIMIT_DEFAULTS.warningPercent,
      autoCompactPercent: config.autoCompactPercent ?? REQUEST_LIMIT_DEFAULTS.autoCompactPercent,
      targetPercent: config.targetPercent ?? REQUEST_LIMIT_DEFAULTS.targetPercent,
      autoCompact: config.autoCompact ?? REQUEST_LIMIT_DEFAULTS.autoCompact,
      maxCompactionAttempts: config.maxCompactionAttempts ?? REQUEST_LIMIT_DEFAULTS.maxCompactionAttempts,
      showNotifications: config.showNotifications ?? REQUEST_LIMIT_DEFAULTS.showNotifications,
      capSource,
      configured: true,
    };
  }
  if (modelLimit === undefined) return DISABLED_LIMITS;
  return {
    enabled: true,
    maxBodyBytes: modelLimit,
    warningPercent: REQUEST_LIMIT_DEFAULTS.warningPercent,
    autoCompactPercent: REQUEST_LIMIT_DEFAULTS.autoCompactPercent,
    targetPercent: REQUEST_LIMIT_DEFAULTS.targetPercent,
    autoCompact: REQUEST_LIMIT_DEFAULTS.autoCompact,
    maxCompactionAttempts: REQUEST_LIMIT_DEFAULTS.maxCompactionAttempts,
    showNotifications: REQUEST_LIMIT_DEFAULTS.showNotifications,
    capSource: "model",
    configured: false,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${Math.floor(bytes)} B`;
}

export function requestLimitErrorText(bytes: number, maxBytes: number, profileId: string): string {
  return `${REQUEST_LIMIT_ERROR_PREFIX} (request_too_large): ${formatBytes(bytes)} (${bytes} bytes) exceeds the ${formatBytes(maxBytes)} (${maxBytes} bytes) cap for ${profileId}. Older context must be compacted before this request can be sent.`;
}

export function isRequestLimitErrorText(text: string | undefined): boolean {
  if (!text) return false;
  return text.includes(REQUEST_LIMIT_ERROR_PREFIX) || text.includes("bpx-endpoints request limit exceeded");
}

export function jsonByteLength(value: unknown): number | undefined {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return undefined;
    return Buffer.byteLength(serialized, "utf8");
  } catch {
    return undefined;
  }
}

export interface PayloadCategoryBreakdown {
  total: number;
  system: number;
  tools: number;
  messages: number;
  toolResults: number;
  images: number;
  other: number;
}

/**
 * Rough category breakdown for diagnostics. Image bytes count the full inline
 * block bytes; categories may not sum exactly to total because of JSON wrappers.
 */
export function classifyPayloadBytes(payload: unknown): PayloadCategoryBreakdown {
  const total = jsonByteLength(payload) ?? 0;
  const result: PayloadCategoryBreakdown = { total, system: 0, tools: 0, messages: 0, toolResults: 0, images: 0, other: 0 };
  if (!isRecord(payload)) {
    result.other = total;
    return result;
  }
  const toolsBytes = payload.tools !== undefined ? (jsonByteLength(payload.tools) ?? 0) : 0;
  result.tools = toolsBytes;
  const items = Array.isArray(payload.messages) ? payload.messages : Array.isArray(payload.input) ? payload.input : [];
  for (const item of items) {
    if (!isRecord(item)) {
      result.other += jsonByteLength(item) ?? 0;
      continue;
    }
    const role = typeof item.role === "string" ? item.role : typeof item.type === "string" ? item.type : "";
    const bytes = jsonByteLength(item) ?? 0;
    if (role === "system" || role === "developer") result.system += bytes;
    else if (role.includes("tool_result") || role.includes("function_call_output") || role === "tool" || role === "toolResult") result.toolResults += bytes;
    else result.messages += bytes;
    result.images += inlineImageBytes(item);
  }
  result.other = Math.max(0, total - result.tools - result.system - result.messages - result.toolResults);
  return result;
}

/** Sum the encoded data length of inline image blocks inside a payload item. */
export function inlineImageBytes(value: unknown): number {
  let bytes = 0;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!isRecord(node)) return;
    if (node.type === "image_url" && isRecord(node.image_url) && typeof node.image_url.url === "string" && node.image_url.url.startsWith("data:")) {
      bytes += Buffer.byteLength(node.image_url.url, "utf8");
    } else if (node.type === "input_image" && typeof node.image_url === "string" && node.image_url.startsWith("data:")) {
      bytes += Buffer.byteLength(node.image_url, "utf8");
    } else if (node.type === "image" && isRecord(node.source) && node.source.type === "base64" && typeof node.source.data === "string") {
      bytes += Buffer.byteLength(node.source.data, "utf8");
    }
    if (node.content !== undefined) visit(node.content);
  };
  visit(value);
  return bytes;
}
