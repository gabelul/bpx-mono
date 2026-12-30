// Generated from src/scheduler/daemon.ts — rebuild with npm run build:daemon (esbuild). Do not edit by hand.

// src/scheduler/daemon.ts
import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { appendFileSync } from "node:fs";
import { closeSync, openSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { request as httpRequest2 } from "node:http";
import { request as httpsRequest } from "node:https";
import { join as join2 } from "node:path";
import { randomBytes as randomBytes2, randomUUID as randomUUID2, timingSafeEqual as timingSafeEqual2 } from "node:crypto";

// src/scheduler/engine.ts
import { randomUUID } from "node:crypto";

// src/scheduler/protocol.ts
import { createHmac } from "node:crypto";
var SCHEDULER_PROTOCOL_VERSION = 1;
var DEFAULT_SCHEDULER_IDLE_MS = 3e5;
var HEADER_SCHEDULER_TOKEN = "x-bpx-scheduler-token";
var HEADER_MODEL = "x-bpx-model";
var HEADER_CLIENT_PID = "x-bpx-client-pid";
var HEADER_CLIENT_SESSION = "x-bpx-client-session";
var HEADER_CLIENT_PROJECT = "x-bpx-client-project";
var HEADER_ERROR_CODE = "x-bpx-error-code";
var HEADER_ROUTE_MISSING = "route_missing";
var ERROR_CODE_SCHEDULER_AUTH = "scheduler_auth";
var CHALLENGE_MAC_PREFIX = "bpx-scheduler-auth-v1:";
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
function daemonBaseUrl(state) {
  return state.socketPath ? `unix://${state.socketPath}` : `http://127.0.0.1:${state.port}`;
}
function challengeMac(token2, nonce) {
  return createHmac("sha256", token2).update(`${CHALLENGE_MAC_PREFIX}${nonce}`).digest("hex");
}

// src/scheduler/engine.ts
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

// src/scheduler/state.ts
import { existsSync, readFileSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
function schedulerSocketPath(dir) {
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 24);
  if (process.platform === "win32") return `\\\\.\\pipe\\bpx-endpoints-${hash}`;
  const base = existsSync("/tmp") ? "/tmp" : tmpdir();
  return join(base, `bpx-sched-${hash}.sock`);
}
function resolveAgentDir(agentDir) {
  return agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}
function getSchedulerPaths(agentDir) {
  const dir = join(resolveAgentDir(agentDir), "bpx-endpoints", "scheduler");
  return {
    dir,
    state: join(dir, "daemon.json"),
    lock: join(dir, "daemon.lock"),
    spawnLock: join(dir, "spawn.lock"),
    log: join(dir, "daemon.log"),
    stats: join(dir, "stats.json"),
    socket: schedulerSocketPath(dir)
  };
}
function readDaemonState(paths) {
  try {
    const raw = JSON.parse(readFileSync(paths.state, "utf8"));
    const hasSocket = typeof raw.socketPath === "string" && raw.socketPath.length > 0;
    const hasPort = typeof raw.port === "number" && Number.isFinite(raw.port) && raw.port > 0;
    if (raw.protocolVersion !== SCHEDULER_PROTOCOL_VERSION || typeof raw.instanceId !== "string" || typeof raw.pid !== "number" || !hasSocket && !hasPort || typeof raw.token !== "string" || typeof raw.startedAt !== "number") {
      return void 0;
    }
    return {
      protocolVersion: raw.protocolVersion,
      instanceId: raw.instanceId,
      pid: raw.pid,
      ...hasSocket ? { socketPath: raw.socketPath } : {},
      ...hasPort ? { port: raw.port } : {},
      token: raw.token,
      startedAt: raw.startedAt,
      idleTimeoutMs: typeof raw.idleTimeoutMs === "number" ? raw.idleTimeoutMs : DEFAULT_SCHEDULER_IDLE_MS
    };
  } catch {
    return void 0;
  }
}
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function daemonHttpRequest(state, method, path, options = {}) {
  return new Promise((resolve, reject) => {
    const payload = options.body === void 0 ? void 0 : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body);
    const headers = {
      ...options.headers ?? {},
      accept: "application/json"
    };
    if (options.includeAuth !== false) headers[HEADER_SCHEDULER_TOKEN] = state.token;
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = payload.length;
    }
    const endpoint = state.socketPath ? { socketPath: state.socketPath } : { host: "127.0.0.1", port: state.port };
    const req = httpRequest(
      {
        ...endpoint,
        method,
        path,
        headers,
        timeout: options.timeoutMs ?? 5e3,
        // Never reuse a pooled connection across daemon addresses: a stale
        // socket path can be rebound, and keep-alive would keep talking to
        // the old listener.
        agent: false
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("scheduler request timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function verifyDaemonIdentity(state, timeoutMs = 1200) {
  try {
    const nonce = randomBytes(16).toString("hex");
    const response = await daemonHttpRequest(state, "POST", "/v1/challenge", {
      body: JSON.stringify({ nonce }),
      timeoutMs,
      includeAuth: false
    });
    if (response.status !== 200) return false;
    const parsed = JSON.parse(response.body.toString("utf8"));
    if (typeof parsed.mac !== "string") return false;
    const expected = Buffer.from(challengeMac(state.token, nonce), "utf8");
    const actual = Buffer.from(parsed.mac, "utf8");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}
async function probeDaemonHealth(state, timeoutMs = 1200) {
  if (!isProcessAlive(state.pid)) return void 0;
  if (!await verifyDaemonIdentity(state, timeoutMs)) return void 0;
  try {
    const response = await daemonHttpRequest(state, "GET", "/v1/health", { timeoutMs });
    if (response.status !== 200) return void 0;
    const health = JSON.parse(response.body.toString("utf8"));
    if (health.ok !== true || health.protocolVersion !== SCHEDULER_PROTOCOL_VERSION || health.instanceId !== state.instanceId || health.pid !== state.pid) {
      return void 0;
    }
    return health;
  } catch {
    return void 0;
  }
}

// src/scheduler/daemon.ts
var RUNTIME_DIR = process.env.BPX_SCHEDULER_RUNTIME_DIR ?? getSchedulerPaths().dir;
var PATHS = (() => {
  const base = getSchedulerPaths();
  return { ...base, dir: RUNTIME_DIR, state: join2(RUNTIME_DIR, "daemon.json"), lock: join2(RUNTIME_DIR, "daemon.lock"), spawnLock: join2(RUNTIME_DIR, "spawn.lock"), log: join2(RUNTIME_DIR, "daemon.log"), stats: join2(RUNTIME_DIR, "stats.json"), socket: schedulerSocketPath(RUNTIME_DIR) };
})();
var IDLE_TIMEOUT_MS = parsePositiveInt(process.env.BPX_SCHEDULER_IDLE_MS, DEFAULT_SCHEDULER_IDLE_MS);
var MAX_BODY_BYTES = parsePositiveInt(process.env.BPX_SCHEDULER_MAX_BODY_BYTES, 128 * 1024 * 1024);
var MAX_CONTROL_BODY_BYTES = 256 * 1024;
var MAX_429_BODY_BYTES = 1024 * 1024;
var LOCK_STALE_MS = 15e3;
var UPLOAD_TIMEOUT_MS = parsePositiveInt(process.env.BPX_SCHEDULER_UPLOAD_TIMEOUT_MS, 12e4);
var UPSTREAM_IDLE_TIMEOUT_MS = process.env.BPX_SCHEDULER_UPSTREAM_IDLE_MS === "0" ? 0 : parsePositiveInt(process.env.BPX_SCHEDULER_UPSTREAM_IDLE_MS, 30 * 6e4);
var instanceId = randomUUID2();
var token = randomBytes2(32).toString("hex");
var startedAt = Date.now();
var engine = new SchedulerEngine();
var bodies = /* @__PURE__ */ new Map();
var leases = /* @__PURE__ */ new Map();
var server;
var lastActivity = Date.now();
var shuttingDown = false;
var statsWriteChain = Promise.resolve();
var lastSavedStats = "";
var statsTimer;
function parsePositiveInt(value, fallback) {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
function touch() {
  lastActivity = Date.now();
}
function log(message) {
  const line = `[bpx-scheduler ${(/* @__PURE__ */ new Date()).toISOString()}] ${message}
`;
  try {
    appendFileSync(PATHS.log, line, { encoding: "utf8", mode: 384 });
  } catch {
  }
  process.stderr.write(line);
}
async function main() {
  process.umask(63);
  await mkdir(PATHS.dir, { recursive: true, mode: 448 });
  try {
    await chmod(PATHS.dir, 448);
  } catch {
  }
  if (await existingDaemonHealthy()) {
    process.exit(0);
  }
  const acquired = await acquireDaemonLock();
  if (!acquired) {
    process.exit(0);
  }
  try {
    if (await existingDaemonHealthy()) {
      await releaseDaemonLock();
      process.exit(0);
    }
    engine = new SchedulerEngine({ restoredStats: await loadPersistedStats() });
    await startServer();
  } catch (error) {
    await releaseDaemonLock();
    throw error;
  }
}
async function loadPersistedStats() {
  try {
    const raw = JSON.parse(await readFile(PATHS.stats, "utf8"));
    if (raw.version !== 1 || !isRecord(raw.groups)) return {};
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
function flushStats(force = false) {
  statsWriteChain = statsWriteChain.then(async () => {
    const groups = engine.exportStats();
    const payload = `${JSON.stringify({ version: 1, savedAt: Date.now(), groups })}
`;
    if (!force && payload === lastSavedStats) return;
    lastSavedStats = payload;
    const tmp = `${PATHS.stats}.tmp-${process.pid}`;
    await writeFile(tmp, payload, { encoding: "utf8", mode: 384 });
    await rename(tmp, PATHS.stats);
    try {
      await chmod(PATHS.stats, 384);
    } catch {
    }
  }).catch((error) => {
    log(`stats save failed: ${sanitizeError(error)}`);
  });
  return statsWriteChain;
}
async function existingDaemonHealthy() {
  const state = readDaemonState(PATHS);
  if (!state) return false;
  if (!isProcessAlive(state.pid)) return false;
  return await probeDaemonHealth(state, 1e3) !== void 0;
}
async function acquireDaemonLock() {
  const deadline = Date.now() + 3e3;
  for (; ; ) {
    try {
      const fd = openSync(PATHS.lock, "wx", 384);
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return true;
    } catch (error) {
      const code = error.code;
      const contention = code === "EEXIST" || process.platform === "win32" && (code === "EPERM" || code === "EACCES");
      if (!contention) throw error;
      let ownerPid;
      let age = 0;
      let readable = false;
      try {
        const raw = JSON.parse(await readFile(PATHS.lock, "utf8"));
        ownerPid = raw.pid;
        age = Date.now() - (raw.at ?? 0);
        readable = true;
      } catch {
        try {
          const { statSync: statSync2 } = await import("node:fs");
          age = Date.now() - statSync2(PATHS.lock).mtimeMs;
        } catch {
          age = 0;
        }
      }
      const stale = readable && ownerPid !== void 0 ? !isProcessAlive(ownerPid) : age > LOCK_STALE_MS;
      if (stale) {
        await unlink(PATHS.lock).catch(() => void 0);
        await sleep(25);
        continue;
      }
      if (Date.now() >= deadline) return false;
      await sleep(50);
    }
  }
}
async function releaseDaemonLock() {
  try {
    const raw = JSON.parse(await readFile(PATHS.lock, "utf8"));
    if (raw.pid === process.pid) await unlink(PATHS.lock).catch(() => void 0);
  } catch {
  }
}
async function startServer() {
  server = createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      log(`request error: ${sanitizeError(error)}`);
      if (!res.headersSent && !res.writableEnded) {
        respondJson(res, 500, { error: { message: "scheduler internal error", type: "scheduler_error" } });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 6e4;
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  if (process.platform !== "win32") {
    await unlink(PATHS.socket).catch(() => void 0);
  }
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(PATHS.socket, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
  if (process.platform !== "win32") {
    try {
      await chmod(PATHS.socket, 384);
    } catch {
    }
  }
  const state = {
    protocolVersion: SCHEDULER_PROTOCOL_VERSION,
    instanceId,
    pid: process.pid,
    socketPath: PATHS.socket,
    token,
    startedAt,
    idleTimeoutMs: IDLE_TIMEOUT_MS
  };
  await writeStateFile(state);
  installProcessHooks();
  const checkEvery = Math.max(250, Math.min(5e3, Math.floor(IDLE_TIMEOUT_MS / 4)));
  const idleTimer = setInterval(() => {
    if (shuttingDown) return;
    if (Date.now() - lastActivity < IDLE_TIMEOUT_MS) return;
    if (!engine.isIdle()) return;
    void shutdown("idle");
  }, checkEvery);
  idleTimer.unref?.();
  statsTimer = setInterval(() => {
    void flushStats();
  }, 1e3);
  statsTimer.unref?.();
  log(`listening on ${daemonBaseUrl(state)} pid=${process.pid} idleMs=${IDLE_TIMEOUT_MS}`);
}
async function writeStateFile(state) {
  const tmp = `${PATHS.state}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}
`, { encoding: "utf8", mode: 384 });
  await rename(tmp, PATHS.state);
  try {
    await chmod(PATHS.state, 384);
  } catch {
  }
}
function installProcessHooks() {
  const cleanupAndExit = (signal) => {
    if (shuttingDown) return;
    log(`received ${signal}, shutting down`);
    void shutdown(signal, 0);
  };
  process.once("SIGTERM", () => cleanupAndExit("SIGTERM"));
  process.once("SIGINT", () => cleanupAndExit("SIGINT"));
  process.once("uncaughtException", (error) => {
    log(`uncaught exception: ${sanitizeError(error)}`);
    void shutdown("uncaughtException", 1);
  });
  process.once("unhandledRejection", (error) => {
    log(`unhandled rejection: ${sanitizeError(error)}`);
  });
}
async function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (statsTimer) clearInterval(statsTimer);
  await flushStats(true);
  engine.dispose();
  bodies.clear();
  try {
    const state = readDaemonState(PATHS);
    if (state?.instanceId === instanceId) {
      await rm(PATHS.state, { force: true });
    }
    await releaseDaemonLock();
  } catch {
  }
  if (server) {
    const closing = new Promise((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await Promise.race([closing, sleep(400)]);
  }
  if (process.platform !== "win32") {
    await unlink(PATHS.socket).catch(() => void 0);
  }
  log(`stopped (${reason})`);
  process.exit(exitCode);
}
async function handleRequest(req, res) {
  const remote = req.socket.remoteAddress;
  if (remote && remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
    respondJson(res, 403, { error: { message: "local socket clients only", type: "forbidden" } });
    return;
  }
  let requestUrl;
  try {
    requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    respondJson(res, 400, { error: { message: "invalid request URL", type: "bad_request" } });
    return;
  }
  const pathname = requestUrl.pathname;
  if (pathname === "/v1/challenge" && req.method === "POST") {
    await handleChallenge(req, res);
    return;
  }
  if (!authenticate(req)) {
    respondJson(res, 401, { error: { message: "invalid scheduler token", type: "unauthorized" } }, { [HEADER_ERROR_CODE]: ERROR_CODE_SCHEDULER_AUTH });
    return;
  }
  if (pathname.startsWith("/proxy/")) {
    await handleProxyRequest(req, res, requestUrl);
    return;
  }
  if (pathname === "/v1/health" && req.method === "GET") {
    const health = {
      ok: true,
      protocolVersion: SCHEDULER_PROTOCOL_VERSION,
      instanceId,
      pid: process.pid,
      startedAt,
      idleTimeoutMs: IDLE_TIMEOUT_MS
    };
    respondJson(res, 200, health);
    return;
  }
  if (pathname === "/v1/status" && req.method === "GET") {
    const snapshot = engine.snapshot();
    const status = {
      protocolVersion: SCHEDULER_PROTOCOL_VERSION,
      instanceId,
      pid: process.pid,
      startedAt,
      uptimeMs: Date.now() - startedAt,
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      ...snapshot
    };
    respondJson(res, 200, status);
    return;
  }
  if (pathname === "/v1/routes" && req.method === "POST") {
    await handleRegisterRoute(req, res);
    return;
  }
  if (pathname === "/v1/leases" && req.method === "POST") {
    await handleLeaseAcquire(req, res);
    return;
  }
  if (pathname.startsWith("/v1/leases/") && req.method === "POST") {
    const rest = pathname.slice("/v1/leases/".length);
    const slash = rest.indexOf("/");
    const leaseId = slash < 0 ? rest : rest.slice(0, slash);
    const action = slash < 0 ? "" : rest.slice(slash + 1);
    await handleLeaseAction(req, res, leaseId, action);
    return;
  }
  if (pathname.startsWith("/v1/commands/") && req.method === "POST") {
    await handleCommand(req, res, pathname.slice("/v1/commands/".length));
    return;
  }
  respondJson(res, 404, { error: { message: "unknown scheduler endpoint", type: "not_found" } });
}
function authenticate(req) {
  const header = req.headers[HEADER_SCHEDULER_TOKEN];
  const presented = Array.isArray(header) ? header[0] : header;
  if (!presented) return false;
  const expected = Buffer.from(token, "utf8");
  const actual = Buffer.from(presented, "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual2(expected, actual);
}
async function handleChallenge(req, res) {
  try {
    const raw = await readBody(req, 4096, void 0, 5e3);
    const parsed = JSON.parse(raw.toString("utf8"));
    if (typeof parsed.nonce !== "string" || !/^[A-Za-z0-9_-]{8,256}$/.test(parsed.nonce)) {
      respondJson(res, 400, { error: { message: "invalid nonce", type: "bad_request" } });
      return;
    }
    respondJson(res, 200, { mac: challengeMac(token, parsed.nonce) });
  } catch {
    respondJson(res, 400, { error: { message: "invalid challenge body", type: "bad_request" } });
  }
}
async function handleRegisterRoute(req, res) {
  touch();
  let parsed;
  try {
    parsed = JSON.parse((await readBody(req, MAX_CONTROL_BODY_BYTES)).toString("utf8"));
  } catch (error) {
    respondJson(res, 400, { error: { message: `invalid route registration: ${sanitizeError(error)}`, type: "bad_request" } });
    return;
  }
  try {
    const registration = validateRouteRegistration(parsed);
    const result = engine.registerRoute(registration);
    respondJson(res, 200, result);
  } catch (error) {
    respondJson(res, 400, { error: { message: sanitizeError(error), type: "bad_request" } });
  }
}
function writeLeaseLine(ctx, message) {
  if (ctx.finished || ctx.res.writableEnded || ctx.res.destroyed) return;
  if (!ctx.res.headersSent) {
    ctx.res.writeHead(200, {
      "content-type": "application/x-ndjson",
      "cache-control": "no-store"
    });
  }
  ctx.res.write(`${JSON.stringify(message)}
`);
}
function cleanupLease(leaseId, ctx) {
  if (ctx.cancelTimer) {
    clearTimeout(ctx.cancelTimer);
    ctx.cancelTimer = void 0;
  }
  ctx.finished = true;
  ctx.active = false;
  if (leases.get(leaseId) === ctx) leases.delete(leaseId);
}
async function handleLeaseAcquire(req, res) {
  touch();
  let parsed;
  try {
    parsed = JSON.parse((await readBody(req, MAX_CONTROL_BODY_BYTES)).toString("utf8"));
  } catch (error) {
    respondJson(res, 400, { error: { message: `invalid lease request: ${sanitizeError(error)}`, type: "bad_request" } });
    return;
  }
  if (!isRecord(parsed) || typeof parsed.routeId !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(parsed.routeId)) {
    respondJson(res, 400, { error: { message: "routeId is required", type: "bad_request" } });
    return;
  }
  const routeId = parsed.routeId;
  const route = engine.getRoute(routeId);
  if (!route) {
    respondJson(res, 404, { error: { message: `route ${routeId} is not registered`, type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
    return;
  }
  const meta = {
    model: safeHeader(req, HEADER_MODEL, 128),
    clientPid: parseIntHeader(req, HEADER_CLIENT_PID),
    sessionId: safeHeader(req, HEADER_CLIENT_SESSION, 128),
    project: safeHeader(req, HEADER_CLIENT_PROJECT, 128)
  };
  const ctx = { res, finished: false, active: false, canceling: false };
  const hooks = {
    onDispatch(entry) {
      touch();
      ctx.active = true;
      ctx.entryId = entry.id;
      leases.set(entry.id, ctx);
      writeLeaseLine(ctx, {
        type: "granted",
        leaseId: entry.id,
        routeId: entry.routeId,
        groupId: entry.groupId,
        model: entry.model,
        retries: entry.retries
      });
    },
    onCanceled(entry, state) {
      touch();
      if (state === "active") {
        ctx.canceling = true;
        ctx.active = true;
        writeLeaseLine(ctx, { type: "canceled", leaseId: entry.id, reason: "scheduler cancel" });
        ctx.cancelTimer = setTimeout(() => {
          if (ctx.finished) return;
          cleanupLease(entry.id, ctx);
          engine.complete(entry.id, "canceled");
          if (!res.writableEnded) res.end();
        }, 2e3);
        ctx.cancelTimer.unref?.();
        return;
      }
      cleanupLease(entry.id, ctx);
      if (!res.headersSent && !res.writableEnded) {
        respondJson(res, 503, { error: { message: "bpx-endpoints queued lease canceled", type: "queue_canceled" } });
      } else {
        writeLeaseLine(ctx, { type: "canceled", leaseId: entry.id, reason: "scheduler cancel" });
        if (!res.writableEnded) res.end();
      }
    },
    onTimeout(entry) {
      touch();
      cleanupLease(entry.id, ctx);
      if (!res.headersSent && !res.writableEnded) {
        respondJson(res, 504, {
          error: {
            message: `bpx-endpoints queue timeout for ${route.profileId} after ${entry.remainingQueueMs}ms remaining`,
            type: "queue_timeout"
          }
        });
      } else {
        writeLeaseLine(ctx, { type: "timeout", leaseId: entry.id });
        if (!res.writableEnded) res.end();
      }
    }
  };
  const admitted = engine.admit(routeId, meta, hooks);
  if (!admitted.ok || !admitted.entry) {
    if (admitted.reason === "route_missing") {
      respondJson(res, 404, { error: { message: admitted.error ?? "route missing", type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
    } else {
      respondJson(res, 429, { error: { message: admitted.error ?? "queue full", type: "queue_full", code: "queue_full" } });
    }
    return;
  }
  ctx.entryId = admitted.entry.id;
  leases.set(ctx.entryId, ctx);
  ctx.active = admitted.entry.state === "active";
  res.once("close", () => {
    if (ctx.finished) return;
    const leaseId = ctx.entryId;
    if (!leaseId) return;
    const wasActive = ctx.active;
    cleanupLease(leaseId, ctx);
    if (wasActive) engine.complete(leaseId, "canceled");
    else engine.cancelRequest(leaseId, false);
  });
  if (req.aborted || res.destroyed) {
    const leaseId = ctx.entryId;
    if (leaseId) {
      const wasActive = ctx.active;
      cleanupLease(leaseId, ctx);
      if (wasActive) engine.complete(leaseId, "canceled");
      else engine.cancelRequest(leaseId, false);
    }
  }
}
async function handleLeaseAction(req, res, leaseId, action) {
  touch();
  if (!leaseId) {
    respondJson(res, 400, { error: { message: "lease id is required", type: "bad_request" } });
    return;
  }
  let payload = {};
  try {
    const raw = await readBody(req, MAX_CONTROL_BODY_BYTES);
    if (raw.length > 0) payload = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    respondJson(res, 400, { error: { message: `invalid lease action body: ${sanitizeError(error)}`, type: "bad_request" } });
    return;
  }
  if (action === "busy") {
    const ctx = leases.get(leaseId);
    if (!ctx || ctx.finished) {
      respondJson(res, 404, { error: { message: `lease ${leaseId} not found`, type: "lease_missing" } });
      return;
    }
    const errorText = typeof payload.errorText === "string" ? payload.errorText.slice(0, 4e3) : "";
    const classification = classifyRateLimit(errorText);
    let retryAfterMs = typeof payload.retryAfterMs === "number" && Number.isFinite(payload.retryAfterMs) && payload.retryAfterMs >= 0 ? Math.ceil(payload.retryAfterMs) : void 0;
    if (retryAfterMs === void 0) {
      const match = /retry[-\s]?after[:\s]+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?)?/i.exec(errorText);
      if (match) {
        const value = Number.parseFloat(match[1]);
        if (Number.isFinite(value) && value >= 0) retryAfterMs = Math.ceil(match[2] && /^ms|milli/i.test(match[2]) ? value : value * 1e3);
      }
    }
    const connectionFailure = classification.kind === "unknown" && isRetryableUpstreamConnectionError(errorText);
    if (retryAfterMs !== void 0 && classification.kind === "unknown") classification.retryable = true;
    ctx.active = false;
    const result = connectionFailure ? engine.markUpstreamConnectionFailure(leaseId) : engine.markUpstream429(leaseId, { classification, retryAfterMs });
    if (!result.retried) ctx.active = true;
    respondJson(res, 200, { ok: true, ...result });
    return;
  }
  if (action === "release") {
    const ctx = leases.get(leaseId);
    if (!ctx || ctx.finished) {
      respondJson(res, 200, { ok: true, leaseId, alreadyReleased: true });
      return;
    }
    const rawOutcome = payload.outcome;
    const outcome = rawOutcome === "failed" || rawOutcome === "canceled" ? rawOutcome : "completed";
    const controlRes = ctx.res;
    cleanupLease(leaseId, ctx);
    engine.complete(leaseId, outcome);
    if (!controlRes.writableEnded) controlRes.end();
    respondJson(res, 200, { ok: true, leaseId, outcome });
    return;
  }
  respondJson(res, 404, { error: { message: `unknown lease action ${action}`, type: "not_found" } });
}
async function handleCommand(req, res, command) {
  if (command !== "shutdown") touch();
  let payload = {};
  if (req.method === "POST") {
    try {
      const raw = await readBody(req, MAX_CONTROL_BODY_BYTES);
      if (raw.length > 0) payload = JSON.parse(raw.toString("utf8"));
    } catch (error) {
      respondJson(res, 400, { error: { message: `invalid command body: ${sanitizeError(error)}`, type: "bad_request" } });
      return;
    }
  }
  const target = typeof payload.endpointId === "string" ? payload.endpointId : typeof payload.target === "string" ? payload.target : typeof payload.group === "string" ? payload.group : "";
  let result;
  switch (command) {
    case "pause":
      result = engine.pauseGroup(target);
      break;
    case "resume":
      result = engine.resumeGroup(target);
      break;
    case "clear":
      result = engine.clearGroup(target);
      break;
    case "cancel": {
      const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
      result = engine.cancelRequest(requestId, payload.allowActive === true);
      break;
    }
    case "reset-stats":
      result = engine.resetStats(target || void 0);
      await flushStats(true);
      break;
    case "shutdown":
      respondJson(res, 200, { ok: true });
      void shutdown("command");
      return;
    default:
      respondJson(res, 404, { error: { message: `unknown command ${command}`, type: "not_found" } });
      return;
  }
  respondJson(res, result.ok ? 200 : 409, result);
}
function validateRouteRegistration(value) {
  if (!isRecord(value)) throw new Error("route registration must be an object");
  const routeId = requiredString(value.routeId, "routeId", /^[A-Za-z0-9_.-]{1,128}$/);
  const profileId = requiredString(value.profileId, "profileId", /^[^\s\u0000-\u001f]{1,128}$/);
  const endpointApi = requiredString(value.endpointApi, "endpointApi", /^[^\s\u0000-\u001f]{1,64}$/);
  const upstreamBaseUrl = requiredString(value.upstreamBaseUrl, "upstreamBaseUrl", /^https?:\/\/\S+$/i);
  new URL(upstreamBaseUrl);
  const policy = normalizePolicy(value.policy);
  const registration = {
    routeId,
    profileId,
    endpointApi,
    upstreamBaseUrl,
    policy
  };
  if (typeof value.endpointLabel === "string" && value.endpointLabel.trim()) registration.endpointLabel = value.endpointLabel.trim().slice(0, 128);
  if (typeof value.concurrencyGroup === "string" && value.concurrencyGroup.trim()) {
    const group = value.concurrencyGroup.trim();
    if (group.length > 128 || /[\u0000-\u001f]/.test(group)) throw new Error("concurrencyGroup is invalid");
    registration.concurrencyGroup = group;
  }
  if (value.maxRequestBodyBytes !== void 0) {
    const limit = positiveInteger(value.maxRequestBodyBytes, MAX_BODY_BYTES, "maxRequestBodyBytes", 1);
    if (limit > MAX_BODY_BYTES) throw new Error(`maxRequestBodyBytes exceeds daemon limit ${MAX_BODY_BYTES}`);
    registration.maxRequestBodyBytes = limit;
  }
  return registration;
}
function normalizePolicy(value) {
  if (!isRecord(value)) return { ...DEFAULT_QUEUE_POLICY };
  const maxConcurrent = positiveInteger(value.maxConcurrent, DEFAULT_QUEUE_POLICY.maxConcurrent, "maxConcurrent", 1);
  const maxQueueSize = nonNegativeInteger(value.maxQueueSize, DEFAULT_QUEUE_POLICY.maxQueueSize, "maxQueueSize");
  const queueTimeoutMs = positiveInteger(value.queueTimeoutMs, DEFAULT_QUEUE_POLICY.queueTimeoutMs, "queueTimeoutMs", 1);
  const maxRetries = nonNegativeInteger(value.maxRetries, DEFAULT_QUEUE_POLICY.maxRetries, "maxRetries");
  const retryDelayMs = nonNegativeInteger(value.retryDelayMs, DEFAULT_QUEUE_POLICY.retryDelayMs, "retryDelayMs");
  if (value.strategy !== void 0 && value.strategy !== "fifo" && value.strategy !== "round-robin") throw new Error('strategy must be "fifo" or "round-robin"');
  if (value.retryOnBusy !== void 0 && typeof value.retryOnBusy !== "boolean") throw new Error("retryOnBusy must be a boolean");
  return {
    maxConcurrent,
    maxQueueSize,
    queueTimeoutMs,
    strategy: value.strategy === "round-robin" ? "round-robin" : "fifo",
    retryOnBusy: value.retryOnBusy === void 0 ? DEFAULT_QUEUE_POLICY.retryOnBusy : value.retryOnBusy,
    maxRetries,
    retryDelayMs
  };
}
async function handleProxyRequest(req, res, requestUrl) {
  touch();
  const proxyPrefix = "/proxy/";
  const afterPrefix = requestUrl.pathname.slice(proxyPrefix.length);
  const slashIndex = afterPrefix.indexOf("/");
  const routeId = slashIndex < 0 ? afterPrefix : afterPrefix.slice(0, slashIndex);
  const upstreamPath = slashIndex < 0 ? "/" : afterPrefix.slice(slashIndex);
  if (!routeId) {
    respondJson(res, 400, { error: { message: "missing route id", type: "bad_request" } });
    return;
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "CONNECT" || method === "TRACE") {
    respondJson(res, 405, { error: { message: "method not allowed", type: "method_not_allowed" } });
    return;
  }
  const route = engine.getRoute(routeId);
  if (!route) {
    respondJson(res, 404, { error: { message: `route ${routeId} is not registered`, type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
    return;
  }
  if (!pathAllowed(route.basePath, upstreamPath)) {
    respondJson(res, 403, { error: { message: "path is outside the registered upstream base path", type: "forbidden" } });
    return;
  }
  if (route.maxRequestBodyBytes !== void 0) {
    const declaredHeader = req.headers["content-length"];
    const declared = Array.isArray(declaredHeader) ? Number.parseInt(declaredHeader[0] ?? "", 10) : Number.parseInt(declaredHeader ?? "", 10);
    if (Number.isFinite(declared) && declared > route.maxRequestBodyBytes) {
      respondJson(res, 413, {
        error: {
          message: `request body too large for ${route.profileId}: ${route.maxRequestBodyBytes} byte cap`,
          type: "payload_too_large"
        }
      });
      return;
    }
  }
  const query = requestUrl.search;
  const meta = {
    model: safeHeader(req, HEADER_MODEL, 128),
    clientPid: parseIntHeader(req, HEADER_CLIENT_PID),
    sessionId: safeHeader(req, HEADER_CLIENT_SESSION, 128),
    project: safeHeader(req, HEADER_CLIENT_PROJECT, 128)
  };
  const ctx = {
    clientClosed: false,
    finished: false,
    headersSent: false
  };
  const hooks = {
    onDispatch(entry) {
      touch();
      void dispatchUpstream(entry, ctx, req, res, route, upstreamPath, query).catch((error) => {
        log(`dispatch failed: ${sanitizeError(error)}`);
        if (!ctx.finished) {
          ctx.finished = true;
          cleanupProxyContext(entry.id, ctx);
          if (!res.headersSent && !res.writableEnded && !ctx.clientClosed) {
            respondJson(res, 502, { error: { message: "scheduler dispatch failed", type: "scheduler_error" } });
          } else if (!res.writableEnded) {
            res.destroy();
          }
          engine.complete(entry.id, "failed");
        }
      });
    },
    onCanceled(entry, state) {
      touch();
      ctx.finished = true;
      if (state === "active") {
        ctx.currentAbort?.abort();
        const upstreamReq = ctx.upstreamReq;
        const upstreamRes = ctx.upstreamRes;
        if (upstreamReq || upstreamRes) {
          let released = false;
          let graceTimer;
          const release = () => {
            if (released) return;
            released = true;
            if (fallbackTimer) clearTimeout(fallbackTimer);
            if (graceTimer) clearTimeout(graceTimer);
            cleanupProxyContext(entry.id, ctx);
            engine.complete(entry.id, "canceled");
          };
          const scheduleRelease = () => {
            if (graceTimer) return;
            graceTimer = setTimeout(release, 50);
            graceTimer.unref?.();
          };
          const fallbackTimer = setTimeout(release, 1500);
          fallbackTimer.unref?.();
          upstreamReq?.once("close", scheduleRelease);
          upstreamRes?.once("close", scheduleRelease);
          upstreamReq?.destroy();
          upstreamRes?.destroy();
        } else {
          cleanupProxyContext(entry.id, ctx);
          engine.complete(entry.id, "canceled");
        }
        if (!res.writableEnded) {
          if (ctx.headersSent) res.destroy();
          else if (!ctx.clientClosed) respondJson(res, 503, { error: { message: "bpx-endpoints request canceled", type: "queue_canceled" } });
        }
      } else {
        cleanupProxyContext(entry.id, ctx);
        if (!ctx.clientClosed && !res.headersSent && !res.writableEnded) {
          respondJson(res, 503, { error: { message: "bpx-endpoints queued request canceled", type: "queue_canceled" } });
        }
      }
    },
    onTimeout(entry) {
      touch();
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx);
      if (!ctx.clientClosed && !res.headersSent && !res.writableEnded) {
        respondJson(res, 504, {
          error: {
            message: `bpx-endpoints queue timeout for ${route.profileId} after ${entry.remainingQueueMs}ms remaining`,
            type: "queue_timeout"
          }
        });
      }
    }
  };
  const admitted = engine.admit(routeId, meta, hooks);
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
    if (!ctx.entry) return;
    engine.cancelRequest(ctx.entry.id, true);
  });
  if (req.aborted || res.destroyed) {
    ctx.clientClosed = true;
    engine.cancelRequest(admitted.entry.id, true);
  }
}
async function dispatchUpstream(entry, ctx, req, res, route, upstreamPath, query) {
  if (ctx.finished || ctx.clientClosed || entry.finished || entry.state !== "active") return;
  const attemptAbort = new AbortController();
  ctx.currentAbort = attemptAbort;
  let body = bodies.get(entry.id);
  if (body === void 0) {
    try {
      body = await readBody(req, route.maxRequestBodyBytes ?? MAX_BODY_BYTES, attemptAbort.signal, UPLOAD_TIMEOUT_MS);
    } catch (error) {
      if (ctx.finished || ctx.clientClosed || entry.finished) return;
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx);
      const tooLarge = error instanceof Error && error.message === "request body too large";
      const uploadTimeout = error instanceof Error && error.message === "request body timeout";
      if (!res.headersSent && !res.writableEnded) {
        respondJson(res, tooLarge ? 413 : uploadTimeout ? 408 : 400, {
          error: {
            message: tooLarge ? route.maxRequestBodyBytes !== void 0 ? `request body too large for ${route.profileId}: ${route.maxRequestBodyBytes} byte cap` : "request body too large for scheduler" : uploadTimeout ? "request body upload timed out" : "failed to read request body",
            type: tooLarge ? "payload_too_large" : uploadTimeout ? "upload_timeout" : "bad_request"
          }
        });
      }
      engine.complete(entry.id, "failed");
      return;
    }
    if (ctx.finished || ctx.clientClosed || entry.finished) return;
  }
  bodies.set(entry.id, body);
  if (entry.finished || entry.state !== "active" || ctx.clientClosed) return;
  let upstreamUrl;
  try {
    upstreamUrl = new URL(`${route.upstreamOrigin}${upstreamPath}${query}`);
  } catch {
    ctx.finished = true;
    cleanupProxyContext(entry.id, ctx);
    if (!res.headersSent) respondJson(res, 502, { error: { message: "invalid upstream URL", type: "upstream_error" } });
    engine.complete(entry.id, "failed");
    return;
  }
  const headers = buildUpstreamHeaders(req, body.length);
  const transport = upstreamUrl.protocol === "https:" ? httpsRequest : httpRequest2;
  const upstreamReq = transport(upstreamUrl, { method: req.method, headers }, (upstreamRes) => {
    void handleUpstreamResponse(entry, ctx, res, upstreamRes, upstreamReq).catch((error) => {
      log(`upstream response failed: ${sanitizeError(error)}`);
      if (ctx.finished) return;
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx);
      if (!res.headersSent && !res.writableEnded) {
        respondJson(res, 502, { error: { message: "bpx-endpoints upstream response failed", type: "upstream_error" } });
      } else if (!res.writableEnded) {
        res.destroy();
      }
      engine.complete(entry.id, "failed");
    });
  });
  ctx.upstreamReq = upstreamReq;
  armUpstreamIdleTimer(entry, ctx, res);
  const onAbort = () => {
    upstreamReq.destroy();
    ctx.currentAbort?.signal.removeEventListener("abort", onAbort);
  };
  attemptAbort.signal.addEventListener("abort", onAbort, { once: true });
  upstreamReq.on("error", (error) => {
    if (ctx.finished) return;
    if (ctx.currentAbort !== attemptAbort) return;
    if (ctx.clientClosed || attemptAbort.signal.aborted) {
      ctx.finished = true;
      cleanupProxyContext(entry.id, ctx);
      engine.complete(entry.id, "canceled");
      return;
    }
    if (entry.state === "active" && !entry.finished && !entry.canceling && !ctx.clientClosed && !ctx.headersSent && !ctx.upstreamRes && !res.headersSent && !res.writableEnded && isRetryableUpstreamConnectionError(error)) {
      if (ctx.upstreamIdleTimer) {
        clearTimeout(ctx.upstreamIdleTimer);
        ctx.upstreamIdleTimer = void 0;
      }
      if (ctx.currentAbort === attemptAbort) ctx.currentAbort = void 0;
      if (ctx.upstreamReq === upstreamReq) ctx.upstreamReq = void 0;
      ctx.upstreamRes = void 0;
      attemptAbort.signal.removeEventListener("abort", onAbort);
      const decision = engine.markUpstreamConnectionFailure(entry.id);
      if (decision.retried) return;
    }
    ctx.finished = true;
    cleanupProxyContext(entry.id, ctx);
    if (!res.headersSent && !res.writableEnded) {
      respondJson(res, 502, { error: { message: `bpx-endpoints upstream connection failed: ${sanitizeError(error)}`, type: "upstream_error" } });
    } else if (!res.writableEnded) {
      res.destroy();
    }
    engine.complete(entry.id, "failed");
  });
  if (body.length > 0) upstreamReq.write(body);
  upstreamReq.end();
}
async function handleUpstreamResponse(entry, ctx, res, upstreamRes, upstreamReq) {
  ctx.upstreamRes = upstreamRes;
  ctx.upstreamRes.on("error", () => {
  });
  upstreamRes.on("data", () => {
    if (!ctx.finished) refreshUpstreamIdleTimer(entry, ctx, res);
  });
  const status = upstreamRes.statusCode ?? 502;
  if (status === 429) {
    const collected = await collectStream(upstreamRes, MAX_429_BODY_BYTES);
    if (ctx.finished || ctx.clientClosed || entry.finished) return;
    const classification = classifyRateLimit(collected.toString("utf8"), upstreamRes.headers);
    const retryAfterMs = parseRetryAfterMs(upstreamRes.headers);
    if (ctx.upstreamIdleTimer) {
      clearTimeout(ctx.upstreamIdleTimer);
      ctx.upstreamIdleTimer = void 0;
    }
    ctx.currentAbort = void 0;
    ctx.upstreamReq = void 0;
    ctx.upstreamRes = void 0;
    const decision = engine.markUpstream429(entry.id, { classification, retryAfterMs });
    if (decision.retried) {
      return;
    }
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
      cleanupProxyContext(entry.id, ctx);
      engine.complete(entry.id, "completed");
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
    cleanupProxyContext(entry.id, ctx);
    if (!res.writableEnded) res.destroy();
    engine.complete(entry.id, "failed");
  });
  const finish = (outcome) => {
    if (ctx.finished) return;
    ctx.finished = true;
    cleanupProxyContext(entry.id, ctx);
    engine.complete(entry.id, outcome);
  };
  upstreamRes.once("end", () => finish("completed"));
  res.once("finish", () => finish("completed"));
  res.once("close", () => {
    if (res.writableFinished || ctx.finished) return;
    if (ctx.clientClosed) return;
    ctx.clientClosed = true;
    if (ctx.entry) engine.cancelRequest(ctx.entry.id, true);
    else finish("failed");
  });
}
function cleanupProxyContext(entryId, ctx) {
  bodies.delete(entryId);
  if (ctx.currentAbort) {
    ctx.currentAbort = void 0;
  }
  if (ctx.upstreamIdleTimer) {
    clearTimeout(ctx.upstreamIdleTimer);
    ctx.upstreamIdleTimer = void 0;
  }
  ctx.upstreamReq = void 0;
  ctx.upstreamRes = void 0;
}
function refreshUpstreamIdleTimer(entry, ctx, res) {
  if (UPSTREAM_IDLE_TIMEOUT_MS <= 0 || ctx.finished) return;
  if (ctx.upstreamIdleTimer) clearTimeout(ctx.upstreamIdleTimer);
  const timer = setTimeout(() => {
    if (ctx.finished) return;
    ctx.finished = true;
    ctx.currentAbort?.abort();
    ctx.upstreamReq?.destroy();
    ctx.upstreamRes?.destroy();
    if (!res.headersSent && !res.writableEnded && !ctx.clientClosed) {
      respondJson(res, 504, { error: { message: "bpx-endpoints upstream idle timeout", type: "upstream_timeout" } });
    } else if (!res.writableEnded) {
      res.destroy();
    }
    cleanupProxyContext(entry.id, ctx);
    engine.complete(entry.id, "failed");
  }, UPSTREAM_IDLE_TIMEOUT_MS);
  timer.unref?.();
  ctx.upstreamIdleTimer = timer;
}
function armUpstreamIdleTimer(entry, ctx, res) {
  if (UPSTREAM_IDLE_TIMEOUT_MS <= 0 || ctx.finished) return;
  if (ctx.upstreamIdleTimer) clearTimeout(ctx.upstreamIdleTimer);
  const timer = setTimeout(() => {
    if (ctx.finished) return;
    ctx.finished = true;
    ctx.currentAbort?.abort();
    ctx.upstreamReq?.destroy();
    ctx.upstreamRes?.destroy();
    if (!res.headersSent && !res.writableEnded && !ctx.clientClosed) {
      respondJson(res, 504, { error: { message: "bpx-endpoints upstream idle timeout", type: "upstream_timeout" } });
    } else if (!res.writableEnded) {
      res.destroy();
    }
    cleanupProxyContext(entry.id, ctx);
    engine.complete(entry.id, "failed");
  }, UPSTREAM_IDLE_TIMEOUT_MS);
  timer.unref?.();
  ctx.upstreamIdleTimer = timer;
}
function buildUpstreamHeaders(req, bodyLength) {
  const skip = /* @__PURE__ */ new Set([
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
  const output = {};
  const raw = req.rawHeaders ?? [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index];
    const value = raw[index + 1];
    const lower = name.toLowerCase();
    if (skip.has(lower) || lower.startsWith("x-bpx-")) continue;
    const existing = output[name];
    if (existing === void 0) output[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else output[name] = [existing, value];
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (bodyLength > 0 || method === "POST" || method === "PUT" || method === "PATCH") {
    output["content-length"] = String(bodyLength);
  }
  return output;
}
function filterResponseHeaders(headers) {
  const skip = /* @__PURE__ */ new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
  const output = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === void 0) continue;
    const lower = name.toLowerCase();
    if (skip.has(lower) || lower.startsWith("x-bpx-")) continue;
    output[name] = value;
  }
  return output;
}
function pathAllowed(basePath, requestedPath) {
  if (!requestedPath.startsWith("/")) return false;
  let decoded;
  try {
    decoded = decodeURIComponent(requestedPath);
  } catch {
    return false;
  }
  if (decoded.includes("\0")) return false;
  if (/(^|\/)\.\.(\/|$)/.test(decoded)) return false;
  if (basePath === "/") return true;
  return requestedPath === basePath || requestedPath.startsWith(`${basePath}/`);
}
function safeHeader(req, name, maxLength) {
  const raw = req.headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return void 0;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength);
  return cleaned || void 0;
}
function parseIntHeader(req, name) {
  const value = safeHeader(req, name, 24);
  if (!value) return void 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : void 0;
}
function readBody(req, limit, signal, timeoutMs = UPLOAD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const uploadTimer = setTimeout(() => finish(new Error("request body timeout")), Math.max(1, timeoutMs));
    uploadTimer.unref?.();
    const cleanup = () => {
      clearTimeout(uploadTimer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value ?? Buffer.alloc(0));
    };
    const onData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limit) {
        finish(new Error("request body too large"));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => finish(void 0, Buffer.concat(chunks));
    const onError = (error) => finish(error);
    const onAborted = () => finish(new Error("request aborted"));
    const onAbort = () => finish(new Error("request aborted"));
    if (signal?.aborted) return finish(new Error("request aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function collectStream(stream, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.off("aborted", onAborted);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value ?? Buffer.alloc(0));
    };
    const onData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limit) {
        stream.resume();
        finish(new Error("upstream response body too large"));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => finish(void 0, Buffer.concat(chunks));
    const onError = (error) => finish(error);
    const onAborted = () => finish(new Error("upstream response aborted"));
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.on("aborted", onAborted);
  });
}
function respondJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body));
  const headers = {
    "content-type": "application/json",
    "content-length": payload.length,
    ...extraHeaders
  };
  if (!res.headersSent) res.writeHead(status, headers);
  res.end(payload);
}
function requiredString(value, field, pattern) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${field} is invalid`);
  return value;
}
function positiveInteger(value, fallback, field, min) {
  if (value === void 0) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Error(`${field} must be an integer >= ${min}`);
  return value;
}
function nonNegativeInteger(value, fallback, field) {
  if (value === void 0) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error(`${field} must be a non-negative integer`);
  return value;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function sanitizeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n]+/g, " ").slice(0, 200);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
main().catch(async (error) => {
  log(`failed to start: ${sanitizeError(error)}`);
  await releaseDaemonLock().catch(() => void 0);
  process.exit(1);
});
