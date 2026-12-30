#!/usr/bin/env node
// Generated from src/coordinator/server.ts — rebuild with npm run build:coordinator (esbuild). Do not edit by hand.

// src/coordinator/server.ts
import { createHash as createHash2, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// src/coordinator/config.ts
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// src/scheduler/protocol.ts
var SCHEDULER_PROTOCOL_VERSION = 1;
var HEADER_SCHEDULER_TOKEN = "x-bpx-scheduler-token";
var HEADER_MODEL = "x-bpx-model";
var HEADER_CLIENT_PID = "x-bpx-client-pid";
var HEADER_CLIENT_SESSION = "x-bpx-client-session";
var HEADER_CLIENT_PROJECT = "x-bpx-client-project";
var HEADER_ERROR_CODE = "x-bpx-error-code";
var HEADER_ROUTE_MISSING = "route_missing";
var ERROR_CODE_SCHEDULER_AUTH = "scheduler_auth";
var DEFAULT_QUEUE_POLICY = {
  maxConcurrent: 1,
  maxQueueSize: 64,
  queueTimeoutMs: 6e5,
  strategy: "fifo",
  retryOnBusy: true,
  maxRetries: 3,
  retryDelayMs: 5e3
};
function conservativePolicy(policies) {
  if (policies.length === 0) return { ...DEFAULT_QUEUE_POLICY };
  return {
    maxConcurrent: Math.min(...policies.map((policy) => policy.maxConcurrent)),
    maxQueueSize: Math.min(...policies.map((policy) => policy.maxQueueSize)),
    queueTimeoutMs: Math.min(...policies.map((policy) => policy.queueTimeoutMs)),
    strategy: policies.every((policy) => policy.strategy === "round-robin") ? "round-robin" : "fifo",
    retryOnBusy: policies.every((policy) => policy.retryOnBusy),
    maxRetries: Math.min(...policies.map((policy) => policy.maxRetries)),
    retryDelayMs: Math.max(...policies.map((policy) => policy.retryDelayMs))
  };
}
function policyConflictMessages(entries) {
  if (entries.length < 2) return [];
  const fields = [
    "maxConcurrent",
    "maxQueueSize",
    "queueTimeoutMs",
    "strategy",
    "retryOnBusy",
    "maxRetries",
    "retryDelayMs"
  ];
  const messages = [];
  for (const field of fields) {
    const values = entries.map((entry) => String(entry.policy[field]));
    if (new Set(values).size <= 1) continue;
    const detail = entries.map((entry) => `${entry.profileId}=${String(entry.policy[field])}`).join(", ");
    messages.push(`${field} differs (${detail})`);
  }
  return messages;
}

// src/coordinator/config.ts
function loadCoordinatorConfig(path) {
  if (process.platform !== "win32") {
    const mode = statSync(path).mode & 511;
    if ((mode & 63) !== 0) throw new Error("Coordinator config must not be readable by group/other users (chmod 600)");
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Coordinator config ${path} could not be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const baseDir = slash >= 0 ? path.slice(0, slash) : ".";
  return parseCoordinatorConfig(raw, { baseDir, defaultStatsFile: `${baseDir}/coordinator-stats.json` });
}
function parseCoordinatorConfig(raw, options = {}) {
  if (!isRecord(raw)) throw new Error("Coordinator config must be an object");
  if (raw.version !== 1) throw new Error("Coordinator config version must be 1");
  const host = typeof raw.host === "string" && raw.host.trim() ? raw.host.trim() : "127.0.0.1";
  const port = typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 0 && raw.port <= 65535 ? raw.port : 8443;
  const allowInsecureLoopback = raw.allowInsecureLoopback === true;
  let statsFile;
  if (raw.statsFile !== void 0) {
    statsFile = resolvePath(requireString(raw.statsFile, "statsFile"), options.baseDir);
  } else if (options.defaultStatsFile) {
    statsFile = options.defaultStatsFile;
  }
  let tls;
  if (raw.tls !== void 0) {
    if (!isRecord(raw.tls)) throw new Error("Coordinator tls must be an object");
    const cert = readPemField(raw.tls.cert, raw.tls.certFile, options.baseDir, "tls.cert");
    const key = readPemField(raw.tls.key, raw.tls.keyFile, options.baseDir, "tls.key");
    if (!cert || !key) throw new Error("Coordinator tls needs cert/key PEM or certFile/keyFile");
    tls = { cert, key };
  }
  if (!tls && !(allowInsecureLoopback && isLoopbackHost(host))) {
    throw new Error("Coordinator requires TLS unless listen host is loopback and allowInsecureLoopback is true");
  }
  if (!Array.isArray(raw.routes) || raw.routes.length === 0) throw new Error("Coordinator needs at least one route");
  const routeIds = /* @__PURE__ */ new Set();
  const routes = [];
  for (const entry of raw.routes) {
    if (!isRecord(entry)) throw new Error("Coordinator route must be an object");
    const id = requireString(entry.id, "route.id");
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error(`Coordinator route id ${id} must use letters, digits, dot, underscore or dash`);
    if (routeIds.has(id)) throw new Error(`Duplicate coordinator route id ${id}`);
    routeIds.add(id);
    const upstreamBaseUrl = requireString(entry.upstreamBaseUrl, `route ${id} upstreamBaseUrl`);
    const parsed = new URL(upstreamBaseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`Coordinator route ${id} upstreamBaseUrl must be http(s)`);
    if (parsed.protocol === "http:" && !(allowInsecureLoopback && isLoopbackHost(parsed.hostname))) {
      throw new Error(`Coordinator route ${id} upstreamBaseUrl must use https unless it is loopback with allowInsecureLoopback enabled`);
    }
    const allowedMethods = normalizeMethods(entry.allowedMethods, id);
    const allowedPaths = normalizeAllowedPaths(entry.allowedPaths, id);
    const groupId = typeof entry.groupId === "string" && entry.groupId.trim() ? entry.groupId.trim() : id;
    if (groupId.length > 128 || /[\u0000-\u001f]/.test(groupId)) throw new Error(`Coordinator route ${id} groupId is invalid`);
    const policy = normalizeCoordinatorPolicy(entry.policy, id);
    let headers;
    if (entry.headers !== void 0) {
      if (!isRecord(entry.headers)) throw new Error(`Coordinator route ${id} headers must be an object`);
      headers = {};
      for (const rawKey of Object.keys(entry.headers)) {
        const value = entry.headers[rawKey];
        const key = rawKey.trim();
        if (typeof value !== "string") throw new Error(`Coordinator route ${id} header ${key} must be a string`);
        if (!key || /[\r\n]/.test(key) || /[\r\n]/.test(value)) throw new Error(`Coordinator route ${id} header ${key} contains CR/LF`);
        const lower = key.toLowerCase();
        if (RESERVED_ROUTE_HEADERS.has(lower) || lower.startsWith("x-bpx-")) {
          throw new Error(`Coordinator route ${id} header ${key} is reserved and cannot be configured`);
        }
        headers[lower] = resolveHeaderEnv(value, id, lower);
      }
    }
    routes.push({
      id,
      upstreamBaseUrl,
      groupId,
      policy,
      allowedMethods,
      allowedPaths,
      ...headers ? { headers } : {},
      ...typeof entry.label === "string" ? { label: entry.label } : {}
    });
  }
  if (!Array.isArray(raw.clients) || raw.clients.length === 0) throw new Error("Coordinator needs at least one client");
  const clientIds = /* @__PURE__ */ new Set();
  const clients = [];
  const knownGroups = new Set(routes.map((route) => route.groupId));
  for (const entry of raw.clients) {
    if (!isRecord(entry)) throw new Error("Coordinator client must be an object");
    const id = requireString(entry.id, "client.id");
    if (clientIds.has(id)) throw new Error(`Duplicate coordinator client id ${id}`);
    clientIds.add(id);
    let tokenSha256;
    if (typeof entry.tokenSha256 === "string" && /^[a-f0-9]{64}$/i.test(entry.tokenSha256)) {
      tokenSha256 = Buffer.from(entry.tokenSha256, "hex");
    } else if (typeof entry.token === "string" && entry.token.length >= 16) {
      tokenSha256 = createHash("sha256").update(entry.token).digest();
    } else {
      throw new Error(`Coordinator client ${id} needs token (>=16 chars) or tokenSha256`);
    }
    const routesAcl = normalizeAcl(entry.routes, `client ${id} routes`, routeIds);
    const groupsAcl = entry.groups === void 0 ? ["*"] : normalizeAcl(entry.groups, `client ${id} groups`, knownGroups);
    clients.push({ id, tokenSha256, admin: entry.admin === true, routes: routesAcl, groups: groupsAcl });
  }
  return { host, port, allowInsecureLoopback, ...tls ? { tls } : {}, ...statsFile ? { statsFile } : {}, routes, clients };
}
function normalizeAcl(value, label, known) {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`Coordinator ${label} must be a non-empty array`);
  const result = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error(`Coordinator ${label} entries must be strings`);
    if (item !== "*" && known.size > 0 && !known.has(item)) throw new Error(`Coordinator ${label} references unknown id ${item}`);
    if (!result.includes(item)) result.push(item);
  }
  return result;
}
function normalizeCoordinatorPolicy(value, routeId) {
  if (value === void 0) return { ...DEFAULT_QUEUE_POLICY };
  if (!isRecord(value)) throw new Error(`Coordinator route ${routeId} policy must be an object`);
  if (value.strategy !== void 0 && value.strategy !== "fifo" && value.strategy !== "round-robin") {
    throw new Error(`Coordinator route ${routeId} strategy must be fifo or round-robin`);
  }
  if (value.retryOnBusy !== void 0 && typeof value.retryOnBusy !== "boolean") {
    throw new Error(`Coordinator route ${routeId} retryOnBusy must be boolean`);
  }
  return {
    maxConcurrent: integerField(value.maxConcurrent, DEFAULT_QUEUE_POLICY.maxConcurrent, 1, routeId, "maxConcurrent"),
    maxQueueSize: integerField(value.maxQueueSize, DEFAULT_QUEUE_POLICY.maxQueueSize, 0, routeId, "maxQueueSize"),
    queueTimeoutMs: integerField(value.queueTimeoutMs, DEFAULT_QUEUE_POLICY.queueTimeoutMs, 1, routeId, "queueTimeoutMs"),
    strategy: value.strategy === "round-robin" ? "round-robin" : "fifo",
    retryOnBusy: value.retryOnBusy === void 0 ? DEFAULT_QUEUE_POLICY.retryOnBusy : value.retryOnBusy,
    maxRetries: integerField(value.maxRetries, DEFAULT_QUEUE_POLICY.maxRetries, 0, routeId, "maxRetries"),
    retryDelayMs: integerField(value.retryDelayMs, DEFAULT_QUEUE_POLICY.retryDelayMs, 0, routeId, "retryDelayMs")
  };
}
function integerField(value, fallback, min, routeId, field) {
  if (value === void 0) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Error(`Coordinator route ${routeId} ${field} must be an integer >= ${min}`);
  return value;
}
function resolvePath(value, baseDir) {
  if (isAbsolute(value) || !baseDir) return value;
  return join(baseDir, value);
}
function requireString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Coordinator ${label} must be a non-empty string`);
  return value.trim();
}
function readPemField(inline, file, baseDir, label) {
  if (typeof inline === "string" && inline.trim()) return inline;
  if (typeof file === "string" && file.trim()) {
    const resolved = file.startsWith("/") || !baseDir ? file : `${baseDir}/${file}`;
    return readFileSync(resolved, "utf8");
  }
  if (inline !== void 0 || file !== void 0) throw new Error(`Coordinator ${label} must be PEM string or file path`);
  return void 0;
}
var RESERVED_ROUTE_HEADERS = /* @__PURE__ */ new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "proxy-authenticate",
  "proxy-authorization",
  "keep-alive"
]);
function normalizeMethods(value, routeId) {
  const raw = value === void 0 ? ["POST"] : value;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`Coordinator route ${routeId} allowedMethods must be a non-empty array`);
  const methods = raw.map((item) => {
    if (typeof item !== "string" || !/^[A-Za-z]+$/.test(item.trim())) throw new Error(`Coordinator route ${routeId} allowedMethods has invalid method`);
    const method = item.trim().toUpperCase();
    if (method === "CONNECT" || method === "TRACE") throw new Error(`Coordinator route ${routeId} cannot allow ${method}`);
    return method;
  });
  return [...new Set(methods)];
}
function normalizeAllowedPaths(value, routeId) {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`Coordinator route ${routeId} allowedPaths must be a non-empty array`);
  const result = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim().startsWith("/") || /[\u0000-\u001f]/.test(item)) {
      throw new Error(`Coordinator route ${routeId} allowedPaths entries must start with /`);
    }
    const path = item.trim();
    if (path.split("/").some((segment) => segment === ".." || segment === ".")) throw new Error(`Coordinator route ${routeId} allowedPaths cannot contain dot segments`);
    if (!result.includes(path)) result.push(path);
  }
  return result;
}
function resolveHeaderEnv(value, routeId, header) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, braced, bare) => {
    const name = String(braced ?? bare);
    const resolved = process.env[name];
    if (!resolved) throw new Error(`Coordinator route ${routeId} header ${header} references unset environment variable ${name}`);
    return resolved;
  });
}
function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// src/scheduler/engine.ts
import { randomUUID } from "node:crypto";
var WAIT_SAMPLE_LIMIT = 1e3;
var SchedulerEngine = class {
  routes = /* @__PURE__ */ new Map();
  groups = /* @__PURE__ */ new Map();
  requests = /* @__PURE__ */ new Map();
  now;
  random;
  persistedStats = /* @__PURE__ */ new Map();
  disposed = false;
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    for (const [groupId, value] of Object.entries(options.restoredStats ?? {})) {
      this.persistedStats.set(groupId, sanitizePersistedStats(value));
    }
  }
  /**
   * Register or update a route. Re-registering the same route id replaces its
   * upstream/policy; active requests keep their slot until they finish.
   */
  registerRoute(registration) {
    return this.registerRouteInGroup(registration, registration.concurrencyGroup?.trim() || registration.profileId);
  }
  /** Register a route into a shared concurrency group. */
  registerRouteInGroup(registration, groupId) {
    const parsed = new URL(registration.upstreamBaseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`upstreamBaseUrl must be http(s): ${registration.upstreamBaseUrl}`);
    }
    const normalizedBasePath = parsed.pathname.replace(/\/+$/, "") || "/";
    const route = {
      registration: { ...registration, policy: sanitizePolicy(registration.policy) },
      groupId,
      upstreamOrigin: parsed.origin,
      basePath: normalizedBasePath,
      registeredAt: this.now()
    };
    const old = this.routes.get(registration.routeId);
    if (old && old.groupId !== groupId) {
      const oldGroup = this.groups.get(old.groupId);
      if (oldGroup) {
        oldGroup.routes.delete(registration.routeId);
        this.recomputePolicy(oldGroup);
        this.pumpGroup(oldGroup);
      }
    }
    this.routes.set(registration.routeId, route);
    let group = this.groups.get(groupId);
    if (!group) {
      group = this.createGroup(groupId);
      this.groups.set(groupId, group);
    }
    group.routes.set(registration.routeId, route);
    this.recomputePolicy(group);
    this.pumpGroup(group);
    return {
      routeId: registration.routeId,
      groupId,
      policy: { ...group.policy },
      conflicts: [...group.conflicts]
    };
  }
  getRoute(routeId) {
    const route = this.routes.get(routeId);
    if (!route) return void 0;
    return {
      routeId,
      profileId: route.registration.profileId,
      groupId: route.groupId,
      upstreamOrigin: route.upstreamOrigin,
      basePath: route.basePath,
      endpointApi: route.registration.endpointApi,
      ...route.registration.maxRequestBodyBytes !== void 0 ? { maxRequestBodyBytes: route.registration.maxRequestBodyBytes } : {}
    };
  }
  admit(routeId, meta, hooks) {
    if (this.disposed) return { ok: false, reason: "route_missing", error: "scheduler engine is disposed" };
    const route = this.routes.get(routeId);
    if (!route) return { ok: false, reason: "route_missing", error: `route ${routeId} is not registered` };
    const group = this.groups.get(route.groupId);
    if (!group) return { ok: false, reason: "route_missing", error: `group for route ${routeId} is missing` };
    const now = this.now();
    const wouldDispatchImmediately = !group.paused && group.cooldownUntil <= now && group.active.size < group.policy.maxConcurrent && group.waiting.length === 0;
    if (!wouldDispatchImmediately && group.waiting.length >= group.policy.maxQueueSize) {
      return { ok: false, reason: "queue_full", error: `queue is full (${group.policy.maxQueueSize} pending) for group ${group.id}` };
    }
    const entry = {
      id: `req_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      routeId,
      profileId: route.registration.profileId,
      groupId: group.id,
      model: meta.model,
      clientPid: meta.clientPid,
      sessionId: meta.sessionId,
      project: meta.project,
      retries: 0,
      enqueuedAt: now,
      ageMs: 0,
      waitMs: 0,
      state: "queued",
      group,
      route,
      hooks,
      remainingQueueMs: group.policy.queueTimeoutMs,
      queueWaitMs: 0,
      queuedAt: now,
      everDispatched: false,
      finished: false
    };
    this.requests.set(entry.id, entry);
    group.waiting.push(entry);
    this.noteLaneQueued(group, entry);
    this.armQueueTimeout(entry);
    this.pumpGroup(group);
    return { ok: true, entry };
  }
  /**
   * 429 outcome for an active request. Returns `{retried:true}` when the
   * engine requeued it (the daemon must discard the upstream response and wait
   * for the next onDispatch). Returns `{retried:false}` when the response must
   * be forwarded to the client — the caller still owns the slot and must call
   * complete().
   */
  markUpstream429(entryId, input) {
    const entry = this.requests.get(entryId);
    if (!entry || entry.finished) return { retried: false, retries: 0 };
    entry.group.stats.upstream429 += 1;
    return this.requeueUpstreamEntry(entry, input.classification.retryable, input.retryAfterMs);
  }
  /**
   * Connection failure before any upstream response/output started. Shares
   * the same retry budget, backoff and group cooldown as 429 requeues, but
   * does not count as a 429 in stats.
   */
  markUpstreamConnectionFailure(entryId) {
    const entry = this.requests.get(entryId);
    if (!entry || entry.finished) return { retried: false, retries: 0 };
    return this.requeueUpstreamEntry(entry, true, void 0);
  }
  requeueUpstreamEntry(entry, classificationRetryable, retryAfterMs) {
    if (entry.state !== "active" || entry.canceling) return { retried: false, retries: entry.retries };
    const group = entry.group;
    const policy = group.policy;
    const retryable = classificationRetryable && policy.retryOnBusy && entry.retries < policy.maxRetries;
    if (!retryable) return { retried: false, retries: entry.retries };
    const now = this.now();
    group.active.delete(entry.id);
    entry.retries += 1;
    entry.state = "queued";
    entry.dispatchAt = void 0;
    entry.queuedAt = now;
    group.stats.retried += 1;
    const delayMs = retryAfterMs !== void 0 ? Math.max(0, Math.ceil(retryAfterMs)) : this.backoffDelay(policy, entry.retries);
    group.cooldownUntil = Math.max(group.cooldownUntil, now + delayMs);
    group.waiting.unshift(entry);
    this.prependLane(group, entry);
    if (entry.remainingQueueMs <= 0) {
      this.timeoutEntry(entry);
      return { retried: true, retries: entry.retries, delayMs };
    }
    this.armQueueTimeout(entry);
    this.pumpGroup(group);
    return { retried: true, retries: entry.retries, delayMs };
  }
  complete(entryId, outcome) {
    const entry = this.requests.get(entryId);
    if (!entry || entry.finished) return;
    this.finishEntry(entry, outcome);
  }
  cancelRequest(entryId, allowActive) {
    const entry = this.requests.get(entryId);
    if (!entry || entry.finished) return { ok: false, error: `request ${entryId} not found` };
    if (entry.state === "active") {
      if (!allowActive) {
        return { ok: false, state: "active", error: "active request cancellation requires explicit confirmation" };
      }
      if (entry.canceling) return { ok: true, state: "active" };
      entry.canceling = true;
      try {
        entry.hooks.onCanceled(entry, "active");
      } catch {
        this.finishEntry(entry, "canceled");
      }
      return { ok: true, state: "active" };
    }
    const group = entry.group;
    this.markFinished(entry);
    removeFromArray(group.waiting, entry);
    this.pruneLanes(group);
    group.stats.canceled += 1;
    this.requests.delete(entry.id);
    try {
      entry.hooks.onCanceled(entry, "queued");
    } catch {
    }
    this.pumpGroup(group);
    return { ok: true, state: "queued" };
  }
  /** Cancel every queued (not active) request in a group. Returns the count. */
  clearGroup(target) {
    const group = this.resolveGroup(target);
    if (!group) return { ok: false, error: `no queued endpoint or group matches ${target}` };
    const queued = [...group.waiting];
    let count = 0;
    for (const entry of queued) {
      if (entry.finished) continue;
      removeFromArray(group.waiting, entry);
      this.pruneLanes(group);
      this.markFinished(entry);
      group.stats.canceled += 1;
      this.requests.delete(entry.id);
      count += 1;
      try {
        entry.hooks.onCanceled(entry, "queued");
      } catch {
      }
    }
    return { ok: true, count, groupId: group.id };
  }
  pauseGroup(target) {
    const group = this.resolveGroup(target);
    if (!group) return { ok: false, error: `no queued endpoint or group matches ${target}` };
    group.paused = true;
    return { ok: true, groupId: group.id };
  }
  resumeGroup(target) {
    const group = this.resolveGroup(target);
    if (!group) return { ok: false, error: `no queued endpoint or group matches ${target}` };
    group.paused = false;
    this.pumpGroup(group);
    return { ok: true, groupId: group.id };
  }
  resetStats(groupTarget) {
    const groups = groupTarget ? [this.resolveGroup(groupTarget)].filter((group) => group !== void 0) : [...this.groups.values()];
    if (groupTarget && groups.length === 0) return { ok: false, error: `no queued endpoint or group matches ${groupTarget}` };
    if (!groupTarget) this.persistedStats.clear();
    for (const group of groups) {
      group.stats = emptyStats();
      group.waitSamples = [];
      this.persistedStats.set(group.id, { ...emptyStats(), waitSamples: [] });
    }
    return { ok: true, count: groups.length };
  }
  /** Aggregate counters and wait samples only; never request metadata. */
  exportStats() {
    const output = {};
    for (const id of [...this.persistedStats.keys()].sort()) {
      const stored = this.persistedStats.get(id);
      if (stored) output[id] = { ...stored, waitSamples: [...stored.waitSamples] };
    }
    for (const group of this.groups.values()) {
      output[group.id] = { ...group.stats, waitSamples: [...group.waitSamples] };
    }
    const sorted = {};
    for (const id of Object.keys(output).sort()) sorted[id] = output[id];
    return sorted;
  }
  isIdle() {
    for (const group of this.groups.values()) {
      if (group.active.size > 0 || group.waiting.length > 0) return false;
    }
    return true;
  }
  snapshot() {
    const now = this.now();
    let activeTotal = 0;
    let waitingTotal = 0;
    const groups = [];
    for (const group of [...this.groups.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      const active = [];
      for (const entry of group.active.values()) {
        active.push(requestInfo(entry, now));
      }
      const waiting = group.waiting.map((entry, index) => ({ ...requestInfo(entry, now), queuePosition: index + 1 }));
      activeTotal += active.length;
      waitingTotal += waiting.length;
      groups.push({
        id: group.id,
        profileIds: [...new Set([...group.routes.values()].map((route) => route.registration.profileId))].sort(),
        routes: [...group.routes.keys()].sort(),
        policy: { ...group.policy },
        conflicts: [...group.conflicts],
        activeCount: active.length,
        waitingCount: waiting.length,
        paused: group.paused,
        cooldownRemainingMs: Math.max(0, group.cooldownUntil - now),
        stats: buildStats(group),
        active,
        waiting
      });
    }
    return { groups, totals: { groups: groups.length, active: activeTotal, waiting: waitingTotal } };
  }
  dispose() {
    this.disposed = true;
    for (const group of this.groups.values()) {
      if (group.cooldownTimer) clearTimeout(group.cooldownTimer);
      for (const entry of group.waiting) if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
      for (const entry of group.active.values()) if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
    }
    this.requests.clear();
  }
  createGroup(id) {
    const restored = this.persistedStats.get(id);
    const stats = restored ? {
      completed: restored.completed,
      failed: restored.failed,
      canceled: restored.canceled,
      timedOut: restored.timedOut,
      upstream429: restored.upstream429,
      retried: restored.retried
    } : emptyStats();
    return {
      id,
      routes: /* @__PURE__ */ new Map(),
      policy: conservativePolicy([]),
      conflicts: [],
      active: /* @__PURE__ */ new Map(),
      waiting: [],
      rrLaneOrder: [],
      paused: false,
      cooldownUntil: 0,
      stats,
      waitSamples: restored ? [...restored.waitSamples] : [],
      pumping: false,
      pumpAgain: false
    };
  }
  recomputePolicy(group) {
    const entries = [...group.routes.values()].map((route) => ({
      profileId: route.registration.profileId,
      policy: route.registration.policy
    }));
    const byProfile = /* @__PURE__ */ new Map();
    for (const entry of entries) byProfile.set(entry.profileId, entry.policy);
    const unique = [...byProfile.entries()].map(([profileId, policy]) => ({ profileId, policy }));
    group.policy = conservativePolicy(unique.map((entry) => entry.policy));
    group.conflicts = policyConflictMessages(unique);
  }
  resolveGroup(target) {
    const direct = this.groups.get(target);
    if (direct) return direct;
    for (const route of this.routes.values()) {
      if (route.registration.profileId === target) return this.groups.get(route.groupId);
    }
    return void 0;
  }
  pumpGroup(group) {
    if (this.disposed) return;
    if (group.pumping) {
      group.pumpAgain = true;
      return;
    }
    group.pumping = true;
    try {
      for (; ; ) {
        if (group.paused) break;
        if (group.active.size >= group.policy.maxConcurrent) break;
        if (group.waiting.length === 0) break;
        const now = this.now();
        if (group.cooldownUntil > now) {
          this.scheduleCooldownPump(group, group.cooldownUntil - now);
          break;
        }
        const entry = this.pickWaitingEntry(group);
        if (!entry) break;
        if (entry.finished || entry.state !== "queued") continue;
        if (entry.timeoutTimer) {
          clearTimeout(entry.timeoutTimer);
          entry.timeoutTimer = void 0;
        }
        const waited = Math.max(0, now - entry.queuedAt);
        entry.remainingQueueMs = Math.max(0, entry.remainingQueueMs - waited);
        entry.queueWaitMs += waited;
        entry.dispatchAt = now;
        entry.everDispatched = true;
        entry.state = "active";
        group.active.set(entry.id, entry);
        try {
          entry.hooks.onDispatch(entry);
        } catch {
          this.finishEntry(entry, "failed");
        }
      }
    } finally {
      group.pumping = false;
      if (group.pumpAgain) {
        group.pumpAgain = false;
        this.pumpGroup(group);
      }
    }
  }
  pickWaitingEntry(group) {
    if (group.policy.strategy !== "round-robin") return group.waiting.shift();
    this.pruneLanes(group);
    for (let laneIndex = 0; laneIndex < group.rrLaneOrder.length; laneIndex += 1) {
      const lane = group.rrLaneOrder[laneIndex];
      const entryIndex = group.waiting.findIndex((entry2) => !entry2.finished && entry2.state === "queued" && laneKey(entry2) === lane);
      if (entryIndex < 0) continue;
      const [entry] = group.waiting.splice(entryIndex, 1);
      const laneStillQueued = group.waiting.some((candidate) => !candidate.finished && candidate.state === "queued" && laneKey(candidate) === lane);
      if (laneStillQueued) {
        group.rrLaneOrder.splice(laneIndex, 1);
        group.rrLaneOrder.push(lane);
      } else {
        group.rrLaneOrder.splice(laneIndex, 1);
      }
      return entry;
    }
    return void 0;
  }
  noteLaneQueued(group, entry) {
    const lane = laneKey(entry);
    if (!group.rrLaneOrder.includes(lane)) group.rrLaneOrder.push(lane);
  }
  prependLane(group, entry) {
    const lane = laneKey(entry);
    const index = group.rrLaneOrder.indexOf(lane);
    if (index >= 0) group.rrLaneOrder.splice(index, 1);
    group.rrLaneOrder.unshift(lane);
  }
  pruneLanes(group) {
    const activeLanes = new Set(group.waiting.filter((entry) => !entry.finished && entry.state === "queued").map(laneKey));
    group.rrLaneOrder = group.rrLaneOrder.filter((lane) => activeLanes.has(lane));
  }
  scheduleCooldownPump(group, delayMs) {
    if (group.cooldownTimer) return;
    const timer = setTimeout(() => {
      group.cooldownTimer = void 0;
      this.pumpGroup(group);
    }, Math.max(1, delayMs));
    timer.unref?.();
    group.cooldownTimer = timer;
  }
  armQueueTimeout(entry) {
    if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
    const delay = Math.max(0, entry.remainingQueueMs);
    const timer = setTimeout(() => {
      entry.timeoutTimer = void 0;
      if (entry.finished || entry.state !== "queued") return;
      this.timeoutEntry(entry);
    }, delay);
    timer.unref?.();
    entry.timeoutTimer = timer;
  }
  timeoutEntry(entry) {
    if (entry.finished) return;
    const group = entry.group;
    removeFromArray(group.waiting, entry);
    this.pruneLanes(group);
    this.markFinished(entry);
    group.stats.timedOut += 1;
    this.requests.delete(entry.id);
    try {
      entry.hooks.onTimeout(entry);
    } catch {
    }
    this.pumpGroup(group);
  }
  finishEntry(entry, outcome) {
    if (entry.finished) return;
    const group = entry.group;
    this.markFinished(entry);
    group.active.delete(entry.id);
    removeFromArray(group.waiting, entry);
    this.pruneLanes(group);
    if (outcome === "completed") group.stats.completed += 1;
    else if (outcome === "failed") group.stats.failed += 1;
    else group.stats.canceled += 1;
    if (entry.everDispatched) {
      group.waitSamples.push(entry.queueWaitMs);
      if (group.waitSamples.length > WAIT_SAMPLE_LIMIT) group.waitSamples.shift();
    }
    this.requests.delete(entry.id);
    this.pumpGroup(group);
  }
  markFinished(entry) {
    entry.finished = true;
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = void 0;
    }
  }
  backoffDelay(policy, retryNumber) {
    const base = Math.max(0, policy.retryDelayMs);
    const exponential = Math.min(base * 2 ** Math.max(0, retryNumber - 1), 6e4);
    const jitter = Math.floor(this.random() * Math.min(1e3, Math.max(0, base === 0 ? 0 : base)));
    return exponential + jitter;
  }
};
function sanitizePolicy(policy) {
  return {
    maxConcurrent: Math.max(1, Math.floor(policy.maxConcurrent)),
    maxQueueSize: Math.max(0, Math.floor(policy.maxQueueSize)),
    queueTimeoutMs: Math.max(1, Math.floor(policy.queueTimeoutMs)),
    strategy: policy.strategy === "round-robin" ? "round-robin" : "fifo",
    retryOnBusy: policy.retryOnBusy,
    maxRetries: Math.max(0, Math.floor(policy.maxRetries)),
    retryDelayMs: Math.max(0, Math.floor(policy.retryDelayMs))
  };
}
function laneKey(entry) {
  const session = entry.sessionId?.trim();
  if (session) return `session:${session}`;
  if (entry.clientPid !== void 0) return `pid:${entry.clientPid}`;
  return "anonymous";
}
function removeFromArray(array, item) {
  const index = array.indexOf(item);
  if (index >= 0) array.splice(index, 1);
}
function requestInfo(entry, now) {
  const waitMs = entry.state === "queued" ? entry.queueWaitMs + Math.max(0, now - entry.queuedAt) : entry.queueWaitMs;
  return {
    id: entry.id,
    routeId: entry.routeId,
    profileId: entry.profileId,
    groupId: entry.groupId,
    model: entry.model,
    clientPid: entry.clientPid,
    sessionId: entry.sessionId,
    project: entry.project,
    retries: entry.retries,
    enqueuedAt: entry.enqueuedAt,
    dispatchAt: entry.dispatchAt,
    ageMs: Math.max(0, now - entry.enqueuedAt),
    waitMs: Math.max(0, waitMs)
  };
}
function emptyStats() {
  return { completed: 0, failed: 0, canceled: 0, timedOut: 0, upstream429: 0, retried: 0 };
}
function sanitizePersistedStats(value) {
  const raw = value ?? {};
  const count = (input) => typeof input === "number" && Number.isFinite(input) && input >= 0 ? Math.floor(input) : 0;
  const samples = Array.isArray(raw.waitSamples) ? raw.waitSamples.filter((sample) => typeof sample === "number" && Number.isFinite(sample) && sample >= 0).slice(-WAIT_SAMPLE_LIMIT) : [];
  return {
    completed: count(raw.completed),
    failed: count(raw.failed),
    canceled: count(raw.canceled),
    timedOut: count(raw.timedOut),
    upstream429: count(raw.upstream429),
    retried: count(raw.retried),
    waitSamples: samples
  };
}
function buildStats(group) {
  const samples = group.waitSamples;
  let avgWaitMs = 0;
  let p95WaitMs = 0;
  if (samples.length > 0) {
    const sum = samples.reduce((total, value) => total + value, 0);
    avgWaitMs = Math.round(sum / samples.length);
    const sorted = [...samples].sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
    p95WaitMs = Math.round(sorted[index] ?? 0);
  }
  return { ...group.stats, avgWaitMs, p95WaitMs, waitSamples: samples.length };
}

// src/scheduler/errors.ts
var CONCURRENCY_PATTERNS = [
  /stream\s+is\s+busy/i,
  /busy\s+with\s+another\s+request/i,
  /too\s+many\s+concurrent/i,
  /concurrent\s+(?:stream|request|inference)/i,
  /max(?:imum)?\s+(?:concurrent|parallel)\s+(?:streams?|requests?)/i,
  /another\s+request\s+is\s+(?:already\s+)?(?:using|active|running)/i,
  /stream\s+limit\s+reached/i,
  /\bevery\s+agent\b.{0,100}\bis\s+busy\b/i,
  /\ball\s+agent\s+slots?\s+(?:are\s+)?(?:busy|occupied|in\s+use)\b/i,
  /\b(?:model|server|service|provider|endpoint|deployment|upstream)\b.{0,40}\b(?:at|over)\s+capacity\b/i,
  /\btemporarily\s+(?:at|over)\s+capacity\b/i
];
var QUOTA_PATTERNS = [
  /quota/i,
  /insufficient_quota/i,
  /daily\s+(?:limit|quota|allowance|cap)/i,
  /weekly\s+(?:limit|quota|allowance|cap)/i,
  /monthly\s+(?:limit|quota|allowance|cap)/i,
  /usage\s+limit/i,
  /out\s+of\s+(?:budget|credit|credits|tokens)/i,
  /(?:daily|weekly|monthly)\s+.*(?:reached|exceeded)/i,
  /allowance\s+reached/i,
  /plan\s+(?:limit|quota)/i,
  /subscription/i
];
var BILLING_PATTERNS = [
  /billing/i,
  /payment/i,
  /credit\s+balance/i,
  /insufficient\s+(?:funds|balance|credit)/i,
  /account\s+(?:is\s+)?(?:suspended|disabled)/i,
  /add\s+(?:a\s+)?payment/i
];
var AUTH_PATTERNS = [/invalid\s+api\s+key/i, /unauthorized/i, /authentication/i, /forbidden/i, /api[ _-]?key.*(?:invalid|expired|missing)/i];
var TPM_PATTERNS = [/tokens?\s+per\s+min/i, /\btpm\b/i, /token\s+rate/i, /requests?\s+per\s+min/i, /\brpm\b/i];
var RATE_PATTERNS = [/rate[ _-]?limit/i, /too\s+many\s+requests/i, /slow\s+down/i, /try\s+again\s+later/i];
function compactBody(body) {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        const record = parsed;
        const candidates = [record.message, record.error, record.error?.message];
        for (const candidate of candidates) {
          if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 200);
        }
      }
    } catch {
    }
  }
  return trimmed.replace(/\s+/g, " ").slice(0, 200);
}
function parseRetryAfterMs(headers, now = Date.now()) {
  const retryAfterMs = firstHeader(headers["retry-after-ms"]);
  if (retryAfterMs) {
    const value = Number.parseFloat(retryAfterMs);
    if (Number.isFinite(value) && value >= 0) return Math.ceil(value);
  }
  const retryAfter = firstHeader(headers["retry-after"]);
  if (!retryAfter) return void 0;
  const numeric = Number.parseFloat(retryAfter);
  if (Number.isFinite(numeric) && numeric >= 0) return Math.ceil(numeric * 1e3);
  const date = Date.parse(retryAfter);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return void 0;
}
function firstHeader(value) {
  if (Array.isArray(value)) return value[0];
  return value;
}
function classifyRateLimit(body, headers = {}) {
  const detail = compactBody(body);
  const haystack = `${detail} ${typeof headers["x-ratelimit-remaining"] === "string" ? headers["x-ratelimit-remaining"] : ""}`;
  for (const pattern of BILLING_PATTERNS) {
    if (pattern.test(haystack)) return { kind: "billing", retryable: false, detail };
  }
  for (const pattern of QUOTA_PATTERNS) {
    if (pattern.test(haystack)) return { kind: "quota", retryable: false, detail };
  }
  for (const pattern of AUTH_PATTERNS) {
    if (pattern.test(haystack)) return { kind: "auth", retryable: false, detail };
  }
  for (const pattern of CONCURRENCY_PATTERNS) {
    if (pattern.test(haystack)) return { kind: "concurrency_busy", retryable: true, detail };
  }
  for (const pattern of TPM_PATTERNS) {
    if (pattern.test(haystack)) return { kind: "tpm_limit", retryable: true, detail };
  }
  for (const pattern of RATE_PATTERNS) {
    if (pattern.test(haystack)) return { kind: "rate_limit", retryable: true, detail };
  }
  const retryable = parseRetryAfterMs(headers) !== void 0;
  return { kind: "unknown", retryable, detail };
}
var RETRYABLE_CONNECTION_CODES = /* @__PURE__ */ new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND"]);
var CONNECTION_TEXT_PATTERNS = [
  /\bECONNRESET\b/i,
  /\bECONNREFUSED\b/i,
  /\bETIMEDOUT\b/i,
  /\bEPIPE\b/i,
  /\bEAI_AGAIN\b/i,
  /\bENOTFOUND\b/i,
  /socket hang up/i,
  /connection (?:error|reset|refused|closed unexpectedly|lost)\b/i,
  /network (?:error|reset|unreachable)\b/i
];
var NON_RETRYABLE_TRANSPORT_TEXT = [
  /operation (?:was )?aborted/i,
  /request (?:was )?aborted/i,
  /\bABORT_ERR\b/i,
  /certificate|self[- ]signed|\bCERT_[A-Z_]+\b|\bERR_TLS_/i,
  /invalid url|\bERR_INVALID_URL\b|malformed url/i
];
function isRetryableUpstreamConnectionError(input) {
  let code;
  let name = "";
  let message = "";
  if (typeof input === "string") {
    message = input;
  } else if (input instanceof Error) {
    message = input.message;
    name = input.name;
    const rawCode = input.code;
    if (typeof rawCode === "string" && rawCode) code = rawCode.toUpperCase();
  } else if (input && typeof input === "object") {
    const record = input;
    if (typeof record.message === "string") message = record.message;
    if (typeof record.name === "string") name = record.name;
    if (typeof record.code === "string" && record.code) code = record.code.toUpperCase();
  }
  if (name === "AbortError") return false;
  if (NON_RETRYABLE_TRANSPORT_TEXT.some((pattern) => pattern.test(message))) return false;
  if (message) {
    const limit = classifyRateLimit(message);
    if (limit.kind === "billing" || limit.kind === "quota" || limit.kind === "auth") return false;
  }
  if (code) {
    if (NON_RETRYABLE_TRANSPORT_TEXT.some((pattern) => pattern.test(code))) return false;
    if (RETRYABLE_CONNECTION_CODES.has(code)) return true;
  }
  if (!message) return false;
  return CONNECTION_TEXT_PATTERNS.some((pattern) => pattern.test(message));
}

// src/coordinator/server.ts
var MAX_BODY_BYTES = 128 * 1024 * 1024;
var MAX_429_BODY_BYTES = 1024 * 1024;
var UPLOAD_TIMEOUT_MS = 12e4;
var UPSTREAM_IDLE_MS = 30 * 60 * 1e3;
async function startCoordinator(input) {
  const config = typeof input === "string" ? loadCoordinatorConfig(input) : input;
  const restoredStats = config.statsFile ? await loadPersistedStats(config.statsFile) : {};
  const engine = new SchedulerEngine({ restoredStats });
  let lastSavedGroups = "";
  let statsWriteChain = Promise.resolve();
  let statsErrorReported = false;
  const reportStatsError = (error) => {
    if (statsErrorReported) return;
    statsErrorReported = true;
    const name = error instanceof Error ? error.name : "Error";
    const code = error && typeof error === "object" && "code" in error ? String(error.code ?? "") : "";
    console.error(`[bpx-coordinator] failed to persist coordinator stats: ${name}${code ? ` (${code})` : ""}`);
  };
  const flushStats = (force = false) => {
    if (!config.statsFile) return Promise.resolve();
    const statsFile = config.statsFile;
    const write = async () => {
      const groups = engine.exportStats();
      const groupsJson = JSON.stringify(groups);
      if (!force && groupsJson === lastSavedGroups) return;
      const payload = `${JSON.stringify({ version: 1, savedAt: Date.now(), groups })}
`;
      await mkdir(dirname(statsFile), { recursive: true });
      const tmp = `${statsFile}.tmp-${process.pid}`;
      await writeFile(tmp, payload, { encoding: "utf8", mode: 384 });
      await rename(tmp, statsFile);
      try {
        await chmod(statsFile, 384);
      } catch {
      }
      lastSavedGroups = groupsJson;
      statsErrorReported = false;
    };
    const next = statsWriteChain.then(write, write);
    statsWriteChain = next.catch(() => void 0);
    return next;
  };
  const statsTimer = setInterval(() => void flushStats(false).catch(reportStatsError), 1e3);
  statsTimer.unref?.();
  for (const route of config.routes) {
    engine.registerRoute({
      routeId: route.id,
      profileId: route.label ?? route.id,
      endpointApi: "coordinator",
      upstreamBaseUrl: route.upstreamBaseUrl,
      concurrencyGroup: route.groupId,
      policy: route.policy
    });
  }
  const routes = new Map(config.routes.map((route) => [route.id, route]));
  const clients = config.clients;
  const startedAt = Date.now();
  const bodies = /* @__PURE__ */ new Map();
  const handler = (req, res) => {
    void handleCoordinatorRequest(req, res, { engine, routes, clients, bodies, startedAt, statsFile: config.statsFile, flushStats, reportStatsError }).catch(() => {
      if (!res.headersSent) respondJson(res, 500, { error: { message: "coordinator internal error", type: "coordinator_error" } });
      else if (!res.writableEnded) res.destroy();
    });
  };
  const server = config.tls ? createHttpsServer({ cert: config.tls.cert, key: config.tls.key }, handler) : createHttpServer(handler);
  server.requestTimeout = 0;
  server.headersTimeout = 6e4;
  server.keepAliveTimeout = 5e3;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  const scheme = config.tls ? "https" : "http";
  const hostForUrl = config.host.includes(":") && !config.host.startsWith("[") ? `[${config.host}]` : config.host;
  return {
    server,
    host: config.host,
    port,
    url: `${scheme}://${hostForUrl}:${port}`,
    engine,
    async close() {
      clearInterval(statsTimer);
      await flushStats(true).catch(reportStatsError);
      engine.dispose();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  };
}
async function loadPersistedStats(statsFile) {
  try {
    const raw = JSON.parse(await readFile(statsFile, "utf8"));
    if (raw.version !== 1 || !raw.groups || typeof raw.groups !== "object" || Array.isArray(raw.groups)) return {};
    const result = {};
    for (const [groupId, value] of Object.entries(raw.groups)) {
      if (!groupId || groupId.length > 128) continue;
      result[groupId] = value;
    }
    return result;
  } catch {
    return {};
  }
}
async function handleCoordinatorRequest(req, res, state) {
  const requestUrl = new URL(req.url ?? "/", "https://coordinator.local");
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "CONNECT" || method === "TRACE") {
    respondJson(res, 405, { error: { message: "method not allowed", type: "method_not_allowed" } });
    return;
  }
  if (requestUrl.pathname === "/v1/health" && method === "GET") {
    respondJson(res, 200, {
      ok: true,
      protocolVersion: SCHEDULER_PROTOCOL_VERSION,
      pid: process.pid,
      startedAt: state.startedAt
    });
    return;
  }
  const client = authenticate(req, state.clients);
  if (!client) {
    respondJson(
      res,
      401,
      { error: { message: "coordinator authentication failed", type: ERROR_CODE_SCHEDULER_AUTH } },
      { [HEADER_ERROR_CODE]: ERROR_CODE_SCHEDULER_AUTH }
    );
    return;
  }
  if (requestUrl.pathname === "/v1/status" && method === "GET") {
    if (!client.admin) {
      respondJson(res, 403, { error: { message: "coordinator status requires an admin client", type: "forbidden" } });
      return;
    }
    respondJson(res, 200, {
      protocolVersion: SCHEDULER_PROTOCOL_VERSION,
      pid: process.pid,
      startedAt: state.startedAt,
      uptimeMs: Date.now() - state.startedAt,
      ...state.engine.snapshot()
    });
    return;
  }
  if (requestUrl.pathname.startsWith("/v1/admin/") && method === "POST") {
    if (!client.admin) {
      respondJson(res, 403, { error: { message: "coordinator control requires an admin client", type: "forbidden" } });
      return;
    }
    const action = requestUrl.pathname.slice("/v1/admin/".length);
    const body = await readSmallJson(req).catch(() => ({}));
    const target = typeof body.routeId === "string" ? body.routeId : typeof body.groupId === "string" ? body.groupId : "";
    const result = action === "pause" ? state.engine.pauseGroup(target) : action === "resume" ? state.engine.resumeGroup(target) : action === "clear" ? state.engine.clearGroup(target) : action === "reset-stats" ? state.engine.resetStats(target || void 0) : void 0;
    if (!result) {
      respondJson(res, 404, { error: { message: "unknown admin action or target", type: "bad_request" } });
      return;
    }
    if (action === "reset-stats" && result.ok) {
      try {
        await state.flushStats(true);
      } catch (error) {
        state.reportStatsError(error);
        respondJson(res, 500, { ok: false, error: { message: "failed to persist coordinator stats", type: "stats_persist_failed" } });
        return;
      }
    }
    respondJson(res, result.ok ? 200 : 404, result);
    return;
  }
  if (!requestUrl.pathname.startsWith("/proxy/")) {
    respondJson(res, 404, { error: { message: "not found", type: "not_found" } });
    return;
  }
  await handleProxyRequest(req, res, requestUrl, client, state);
}
async function handleProxyRequest(req, res, requestUrl, client, state) {
  const method = (req.method ?? "GET").toUpperCase();
  const afterPrefix = requestUrl.pathname.slice("/proxy/".length);
  const slashIndex = afterPrefix.indexOf("/");
  const routeId = slashIndex < 0 ? afterPrefix : afterPrefix.slice(0, slashIndex);
  const upstreamPath = slashIndex < 0 ? "/" : afterPrefix.slice(slashIndex);
  if (!routeId) {
    respondJson(res, 400, { error: { message: "missing route id", type: "bad_request" } });
    return;
  }
  const route = state.routes.get(routeId);
  if (!route) {
    respondJson(res, 404, { error: { message: `route ${routeId} is not registered`, type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
    return;
  }
  const routeAllowed = client.routes.includes("*") || client.routes.includes(route.id);
  const groupAllowed = client.groups.includes("*") || client.groups.includes(route.groupId);
  if (!routeAllowed || !groupAllowed) {
    respondJson(res, 403, { error: { message: "client is not allowed to use this route or concurrency group", type: "forbidden" } });
    return;
  }
  if (!route.allowedMethods.includes(method)) {
    respondJson(res, 405, { error: { message: "method is not allowed for this coordinator route", type: "method_not_allowed" } });
    return;
  }
  const routeInfo = state.engine.getRoute(routeId);
  if (!routeInfo || !pathAllowed(routeInfo.basePath, upstreamPath) || !allowedPathMatches(route.allowedPaths, upstreamPath)) {
    respondJson(res, 403, { error: { message: "path is outside the allowed coordinator route paths", type: "forbidden" } });
    return;
  }
  const ctx = { clientClosed: false, finished: false, headersSent: false };
  const hooks = {
    onDispatch(entry) {
      void dispatchUpstream(entry, ctx, req, res, route, upstreamPath, requestUrl.search, state).catch(() => {
        if (ctx.finished) return;
        ctx.finished = true;
        cleanupProxyContext(entry.id, ctx, state.bodies);
        if (!res.headersSent && !res.writableEnded && !ctx.clientClosed) {
          respondJson(res, 502, { error: { message: "coordinator dispatch failed", type: "coordinator_error" } });
        } else if (!res.writableEnded) res.destroy();
        state.engine.complete(entry.id, "failed");
      });
    },
    onCanceled(entry, cancelState) {
      ctx.finished = true;
      if (cancelState === "active") {
        ctx.currentAbort?.abort();
        const upstreamReq = ctx.upstreamReq;
        const upstreamRes = ctx.upstreamRes;
        if (upstreamReq || upstreamRes) {
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            if (fallbackTimer) clearTimeout(fallbackTimer);
            cleanupProxyContext(entry.id, ctx, state.bodies);
            state.engine.complete(entry.id, "canceled");
          };
          const fallbackTimer = setTimeout(release, 1500);
          fallbackTimer.unref?.();
          upstreamReq?.once("close", release);
          upstreamRes?.once("close", release);
          upstreamReq?.destroy();
          upstreamRes?.destroy();
        } else {
          cleanupProxyContext(entry.id, ctx, state.bodies);
          state.engine.complete(entry.id, "canceled");
        }
        if (!res.writableEnded) {
          if (ctx.headersSent) res.destroy();
          else if (!ctx.clientClosed) respondJson(res, 503, { error: { message: "coordinator request canceled", type: "queue_canceled" } });
        }
      } else {
        cleanupProxyContext(entry.id, ctx, state.bodies);
        if (!ctx.clientClosed && !ctx.headersSent && !res.writableEnded) {
          respondJson(res, 503, { error: { message: "coordinator queued request canceled", type: "queue_canceled" } });
        }
      }
    },
    onTimeout(entry) {
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx, state.bodies);
      if (!ctx.clientClosed && !ctx.headersSent && !res.writableEnded) {
        respondJson(res, 504, {
          error: { message: `coordinator queue timeout for ${route.id} after ${entry.remainingQueueMs}ms remaining`, type: "queue_timeout" }
        });
      }
    }
  };
  const meta = {
    model: safeHeader(req, HEADER_MODEL, 128),
    clientPid: parseIntHeader(req, HEADER_CLIENT_PID),
    sessionId: safeHeader(req, HEADER_CLIENT_SESSION, 128),
    project: safeHeader(req, HEADER_CLIENT_PROJECT, 128)
  };
  const admitted = state.engine.admit(routeId, meta, hooks);
  if (!admitted.ok || !admitted.entry) {
    if (admitted.reason === "route_missing") {
      respondJson(res, 404, { error: { message: admitted.error ?? "route missing", type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
    } else {
      respondJson(res, 429, { error: { message: admitted.error ?? "queue full", type: "queue_full", code: "queue_full" } });
    }
    return;
  }
  ctx.entry = admitted.entry;
  res.once("close", () => {
    if (res.writableFinished || ctx.clientClosed || ctx.finished) return;
    ctx.clientClosed = true;
    if (ctx.entry) state.engine.cancelRequest(ctx.entry.id, true);
  });
  if (req.aborted || res.destroyed) {
    ctx.clientClosed = true;
    state.engine.cancelRequest(admitted.entry.id, true);
  }
}
async function dispatchUpstream(entry, ctx, req, res, route, upstreamPath, query, state) {
  if (ctx.finished || ctx.clientClosed || entry.finished || entry.state !== "active") return;
  const attemptAbort = new AbortController();
  ctx.currentAbort = attemptAbort;
  let body = state.bodies.get(entry.id);
  if (body === void 0) {
    try {
      body = await readBody(req, MAX_BODY_BYTES, attemptAbort.signal, UPLOAD_TIMEOUT_MS);
    } catch (error) {
      if (ctx.finished || ctx.clientClosed || entry.finished) return;
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx, state.bodies);
      const tooLarge = error instanceof Error && error.message === "request body too large";
      const uploadTimeout = error instanceof Error && error.message === "request body timeout";
      if (!res.headersSent && !res.writableEnded) {
        respondJson(res, tooLarge ? 413 : uploadTimeout ? 408 : 400, {
          error: {
            message: tooLarge ? "request body too large for coordinator" : uploadTimeout ? "request body upload timed out" : "failed to read request body",
            type: tooLarge ? "payload_too_large" : uploadTimeout ? "upload_timeout" : "bad_request"
          }
        });
      }
      state.engine.complete(entry.id, "failed");
      return;
    }
    if (ctx.finished || ctx.clientClosed || entry.finished) return;
    state.bodies.set(entry.id, body);
  }
  if (entry.finished || entry.state !== "active" || ctx.clientClosed) return;
  const base = new URL(route.upstreamBaseUrl);
  let upstreamUrl;
  try {
    upstreamUrl = new URL(`${base.origin}${upstreamPath}${query}`);
  } catch {
    ctx.finished = true;
    cleanupProxyContext(entry.id, ctx, state.bodies);
    if (!res.headersSent) respondJson(res, 502, { error: { message: "invalid upstream URL", type: "upstream_error" } });
    state.engine.complete(entry.id, "failed");
    return;
  }
  const headers = buildUpstreamHeaders(req, body.length, route.headers);
  const transport = upstreamUrl.protocol === "https:" ? httpsRequest : httpRequest;
  const upstreamReq = transport(upstreamUrl, { method: req.method, headers }, (upstreamRes) => {
    void handleUpstreamResponse(entry, ctx, res, upstreamRes, upstreamReq, state).catch(() => {
      if (ctx.finished) return;
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx, state.bodies);
      if (!res.headersSent && !res.writableEnded) respondJson(res, 502, { error: { message: "coordinator upstream response failed", type: "upstream_error" } });
      else if (!res.writableEnded) res.destroy();
      state.engine.complete(entry.id, "failed");
    });
  });
  ctx.upstreamReq = upstreamReq;
  ctx.upstreamTimer = setTimeout(() => {
    if (ctx.finished) return;
    upstreamReq.destroy(new Error("upstream timeout"));
  }, UPSTREAM_IDLE_MS);
  ctx.upstreamTimer.unref?.();
  const onAbort = () => upstreamReq.destroy();
  attemptAbort.signal.addEventListener("abort", onAbort, { once: true });
  upstreamReq.on("error", (error) => {
    if (ctx.finished) return;
    if (ctx.currentAbort !== attemptAbort) return;
    if (ctx.clientClosed || attemptAbort.signal.aborted) {
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx, state.bodies);
      state.engine.complete(entry.id, "canceled");
      return;
    }
    if (entry.state === "active" && !entry.finished && !entry.canceling && !ctx.clientClosed && !ctx.headersSent && !ctx.upstreamRes && !res.headersSent && !res.writableEnded && isRetryableUpstreamConnectionError(error)) {
      if (ctx.upstreamTimer) {
        clearTimeout(ctx.upstreamTimer);
        ctx.upstreamTimer = void 0;
      }
      if (ctx.currentAbort === attemptAbort) ctx.currentAbort = void 0;
      if (ctx.upstreamReq === upstreamReq) ctx.upstreamReq = void 0;
      ctx.upstreamRes = void 0;
      attemptAbort.signal.removeEventListener("abort", onAbort);
      const decision = state.engine.markUpstreamConnectionFailure(entry.id);
      if (decision.retried) return;
    }
    ctx.finished = true;
    cleanupProxyContext(entry.id, ctx, state.bodies);
    if (!res.headersSent && !res.writableEnded) {
      respondJson(res, 502, { error: { message: "coordinator upstream connection failed", type: "upstream_error" } });
    } else if (!res.writableEnded) {
      res.destroy();
    }
    state.engine.complete(entry.id, "failed");
  });
  if (body.length > 0) upstreamReq.write(body);
  upstreamReq.end();
}
async function handleUpstreamResponse(entry, ctx, res, upstreamRes, upstreamReq, state) {
  ctx.upstreamRes = upstreamRes;
  upstreamRes.on("error", () => void 0);
  const refreshTimer = () => {
    if (ctx.finished) return;
    if (ctx.upstreamTimer) clearTimeout(ctx.upstreamTimer);
    ctx.upstreamTimer = setTimeout(() => upstreamReq.destroy(new Error("upstream timeout")), UPSTREAM_IDLE_MS);
    ctx.upstreamTimer.unref?.();
  };
  upstreamRes.on("data", refreshTimer);
  refreshTimer();
  const status = upstreamRes.statusCode ?? 502;
  if (status === 429) {
    const collected = await collectStream(upstreamRes, MAX_429_BODY_BYTES);
    if (ctx.finished || ctx.clientClosed || entry.finished) return;
    const classification = classifyRateLimit(collected.toString("utf8"), upstreamRes.headers);
    const retryAfterMs = parseRetryAfterMs(upstreamRes.headers);
    if (ctx.upstreamTimer) clearTimeout(ctx.upstreamTimer);
    ctx.upstreamTimer = void 0;
    ctx.currentAbort = void 0;
    ctx.upstreamReq = void 0;
    ctx.upstreamRes = void 0;
    const decision = state.engine.markUpstream429(entry.id, { classification, retryAfterMs });
    if (decision.retried) return;
    if (ctx.finished || ctx.clientClosed || res.headersSent || res.writableEnded) return;
    const responseHeaders2 = filterResponseHeaders(upstreamRes.headers);
    responseHeaders2["content-length"] = String(collected.length);
    delete responseHeaders2["transfer-encoding"];
    ctx.headersSent = true;
    res.writeHead(status, responseHeaders2);
    res.end(collected);
    const onDone = () => {
      if (ctx.finished) return;
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx, state.bodies);
      state.engine.complete(entry.id, "completed");
    };
    res.once("finish", onDone);
    if (res.writableFinished) onDone();
    return;
  }
  if (ctx.finished || ctx.clientClosed || res.headersSent || res.writableEnded) {
    upstreamRes.destroy();
    upstreamReq.destroy();
    return;
  }
  const responseHeaders = filterResponseHeaders(upstreamRes.headers);
  ctx.headersSent = true;
  res.writeHead(status, responseHeaders);
  upstreamRes.pipe(res);
  upstreamRes.once("error", () => {
    if (ctx.finished) return;
    ctx.finished = true;
    cleanupProxyContext(entry.id, ctx, state.bodies);
    if (!res.writableEnded) res.destroy();
    state.engine.complete(entry.id, "failed");
  });
  const finish = (outcome) => {
    if (ctx.finished) return;
    ctx.finished = true;
    cleanupProxyContext(entry.id, ctx, state.bodies);
    state.engine.complete(entry.id, outcome);
  };
  upstreamRes.once("end", () => finish("completed"));
  res.once("finish", () => finish("completed"));
  res.once("close", () => {
    if (res.writableFinished || ctx.finished) return;
    if (ctx.clientClosed) return;
    ctx.clientClosed = true;
    if (ctx.entry) state.engine.cancelRequest(ctx.entry.id, true);
    else finish("failed");
  });
}
function cleanupProxyContext(entryId, ctx, bodies) {
  bodies.delete(entryId);
  ctx.currentAbort = void 0;
  if (ctx.upstreamTimer) {
    clearTimeout(ctx.upstreamTimer);
    ctx.upstreamTimer = void 0;
  }
  ctx.upstreamReq = void 0;
  ctx.upstreamRes = void 0;
}
function authenticate(req, clients) {
  const raw = req.headers[HEADER_SCHEDULER_TOKEN];
  const token = Array.isArray(raw) ? raw[0] : raw;
  if (!token) return void 0;
  const digest = createHash2("sha256").update(token).digest();
  for (const client of clients) {
    if (client.tokenSha256.length === digest.length && timingSafeEqual(client.tokenSha256, digest)) return client;
  }
  return void 0;
}
function buildUpstreamHeaders(req, bodyLength, routeHeaders) {
  const hopByHop = /* @__PURE__ */ new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "host",
    "content-length"
  ]);
  const headers = {};
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i];
    const lower = key.toLowerCase();
    if (hopByHop.has(lower) || lower.startsWith("x-bpx-") || lower === HEADER_SCHEDULER_TOKEN) continue;
    headers[lower] = req.rawHeaders[i + 1] ?? "";
  }
  if (routeHeaders) {
    for (const [key, value] of Object.entries(routeHeaders)) headers[key.toLowerCase()] = value;
  }
  headers["content-length"] = bodyLength;
  return headers;
}
function filterResponseHeaders(headers) {
  const hopByHop = /* @__PURE__ */ new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
  const filtered = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === void 0) continue;
    const lower = key.toLowerCase();
    if (hopByHop.has(lower) || lower.startsWith("x-bpx-")) continue;
    filtered[lower] = value;
  }
  return filtered;
}
function allowedPathMatches(allowedPaths, requestPath) {
  for (const allowed of allowedPaths) {
    if (allowed.endsWith("/*")) {
      const prefix = allowed.slice(0, -1);
      if (requestPath.startsWith(prefix)) return true;
    } else if (requestPath === allowed) {
      return true;
    }
  }
  return false;
}
function pathAllowed(basePath, requestPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return false;
  }
  if (!requestPath.startsWith("/") || requestPath.startsWith("//")) return false;
  const segments = decoded.split("/");
  if (segments.some((segment) => segment === ".." || segment === ".")) return false;
  const normalizedBase = basePath.replace(/\/+$/, "") || "/";
  if (normalizedBase === "/") return true;
  return requestPath === normalizedBase || requestPath.startsWith(`${normalizedBase}/`) || requestPath === `${normalizedBase}/`;
}
function readBody(req, maxBytes, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value ?? Buffer.alloc(0));
    };
    const timer = setTimeout(() => finish(new Error("request body timeout")), timeoutMs);
    timer.unref?.();
    const onAbort = () => finish(new Error("request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finish(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => finish(void 0, Buffer.concat(chunks)));
    req.once("error", (error) => finish(error));
    req.once("aborted", () => finish(new Error("request aborted")));
  });
}
function collectStream(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on("data", (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
      else {
        stream.destroy();
        resolve(Buffer.concat(chunks).subarray(0, maxBytes));
      }
    });
    stream.once("end", () => resolve(Buffer.concat(chunks)));
    stream.once("error", reject);
  });
}
function respondJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { "content-type": "application/json", "content-length": body.length, ...extraHeaders });
  res.end(body);
}
function safeHeader(req, name, maxLength) {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return void 0;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maxLength).trim();
  return cleaned || void 0;
}
function parseIntHeader(req, name) {
  const value = safeHeader(req, name, 16);
  if (!value) return void 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : void 0;
}
async function readSmallJson(req) {
  const buffer = await readBody(req, 64 * 1024, new AbortController().signal, 1e4);
  const parsed = JSON.parse(buffer.toString("utf8"));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}
async function main() {
  const args = process.argv.slice(2);
  const configIndex = args.indexOf("--config");
  const configPath = configIndex >= 0 ? args[configIndex + 1] : process.env.BPX_COORDINATOR_CONFIG;
  if (!configPath) {
    console.error("Usage: bpx-coordinator --config /path/to/coordinator.json (or BPX_COORDINATOR_CONFIG)");
    process.exit(1);
  }
  const config = loadCoordinatorConfig(configPath);
  const handle = await startCoordinator(config);
  console.log(`bpx coordinator listening on ${handle.url} (${config.routes.length} route(s), ${config.clients.length} client(s))`);
  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
if (isDirectRun()) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
export {
  startCoordinator
};
