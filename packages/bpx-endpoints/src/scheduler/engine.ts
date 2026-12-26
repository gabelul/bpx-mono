/**
 * SchedulerEngine — cross-transport queue and concurrency state machine.
 *
 * The engine owns groups, active slots, waiting queues, cooldowns and stats.
 * It never touches HTTP, Pi, files or credentials: the daemon wires dispatch
 * hooks to `node:http`, and tests can drive the same engine in isolation.
 */

import { randomUUID } from "node:crypto";
import type { RateLimitClassification } from "./errors.ts";
import {
	conservativePolicy,
	policyConflictMessages,
	type GroupStats,
	type GroupStatus,
	type RequestInfo,
	type RouteRegistration,
	type RouteRegistrationResponse,
	type SchedulerQueuePolicy,
	type SchedulerStatus,
} from "./protocol.ts";

const WAIT_SAMPLE_LIMIT = 1000;

export interface PersistedGroupStats {
	completed: number;
	failed: number;
	canceled: number;
	timedOut: number;
	upstream429: number;
	retried: number;
	waitSamples: number[];
}

export interface RequestMeta {
	model?: string;
	clientPid?: number;
	sessionId?: string;
	project?: string;
}

export interface RequestHooks {
	/** Called whenever the engine grants a slot, including after a 429 requeue. */
	onDispatch(entry: RequestRecord): void;
	/** Called when a queued request is canceled (queue clear, cancel command, client gone). */
	onCanceled(entry: RequestRecord, state: "queued" | "active"): void;
	/** Called when a queued request exceeds its wait budget. */
	onTimeout(entry: RequestRecord): void;
}

export interface RequestRecord extends RequestInfo {
	state: "queued" | "active";
	group: GroupState;
	route: RouteRecord;
	hooks: RequestHooks;
	remainingQueueMs: number;
	queueWaitMs: number;
	queuedAt: number;
	everDispatched: boolean;
	finished: boolean;
	canceling?: boolean;
	timeoutTimer?: ReturnType<typeof setTimeout>;
}

interface RouteRecord {
	registration: RouteRegistration;
	groupId: string;
	upstreamOrigin: string;
	basePath: string;
	registeredAt: number;
}

export interface GroupState {
	id: string;
	routes: Map<string, RouteRecord>;
	policy: SchedulerQueuePolicy;
	conflicts: string[];
	active: Map<string, RequestRecord>;
	waiting: RequestRecord[];
	/** Lane order for round-robin scheduling; lanes are session id or client pid. */
	rrLaneOrder: string[];
	paused: boolean;
	cooldownUntil: number;
	stats: {
		completed: number;
		failed: number;
		canceled: number;
		timedOut: number;
		upstream429: number;
		retried: number;
	};
	waitSamples: number[];
	cooldownTimer?: ReturnType<typeof setTimeout>;
	pumping: boolean;
	pumpAgain: boolean;
}

export interface AdmitResult {
	ok: boolean;
	entry?: RequestRecord;
	error?: string;
	reason?: "queue_full" | "route_missing";
}

export class SchedulerEngine {
	private readonly routes = new Map<string, RouteRecord>();
	private readonly groups = new Map<string, GroupState>();
	private readonly requests = new Map<string, RequestRecord>();
	private readonly now: () => number;
	private readonly random: () => number;
	private readonly persistedStats = new Map<string, PersistedGroupStats>();
	private disposed = false;

	constructor(options: { now?: () => number; random?: () => number; restoredStats?: Record<string, PersistedGroupStats> } = {}) {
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
	registerRoute(registration: RouteRegistration): RouteRegistrationResponse {
		return this.registerRouteInGroup(registration, registration.concurrencyGroup?.trim() || registration.profileId);
	}

	/** Register a route into a shared concurrency group. */
	registerRouteInGroup(registration: RouteRegistration, groupId: string): RouteRegistrationResponse {
		const parsed = new URL(registration.upstreamBaseUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`upstreamBaseUrl must be http(s): ${registration.upstreamBaseUrl}`);
		}
		const normalizedBasePath = parsed.pathname.replace(/\/+$/, "") || "/";
		const route: RouteRecord = {
			registration: { ...registration, policy: sanitizePolicy(registration.policy) },
			groupId,
			upstreamOrigin: parsed.origin,
			basePath: normalizedBasePath,
			registeredAt: this.now(),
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
			conflicts: [...group.conflicts],
		};
	}

	getRoute(
		routeId: string,
	): {
		routeId: string;
		profileId: string;
		groupId: string;
		upstreamOrigin: string;
		basePath: string;
		endpointApi: string;
		maxRequestBodyBytes?: number;
	} | undefined {
		const route = this.routes.get(routeId);
		if (!route) return undefined;
		return {
			routeId,
			profileId: route.registration.profileId,
			groupId: route.groupId,
			upstreamOrigin: route.upstreamOrigin,
			basePath: route.basePath,
			endpointApi: route.registration.endpointApi,
			...(route.registration.maxRequestBodyBytes !== undefined ? { maxRequestBodyBytes: route.registration.maxRequestBodyBytes } : {}),
		};
	}

	admit(routeId: string, meta: RequestMeta, hooks: RequestHooks): AdmitResult {
		if (this.disposed) return { ok: false, reason: "route_missing", error: "scheduler engine is disposed" };
		const route = this.routes.get(routeId);
		if (!route) return { ok: false, reason: "route_missing", error: `route ${routeId} is not registered` };
		const group = this.groups.get(route.groupId);
		if (!group) return { ok: false, reason: "route_missing", error: `group for route ${routeId} is missing` };
		const now = this.now();
		const wouldDispatchImmediately =
			!group.paused && group.cooldownUntil <= now && group.active.size < group.policy.maxConcurrent && group.waiting.length === 0;
		if (!wouldDispatchImmediately && group.waiting.length >= group.policy.maxQueueSize) {
			return { ok: false, reason: "queue_full", error: `queue is full (${group.policy.maxQueueSize} pending) for group ${group.id}` };
		}
		const entry: RequestRecord = {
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
			finished: false,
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
	markUpstream429(
		entryId: string,
		input: { classification: RateLimitClassification; retryAfterMs?: number },
	): { retried: boolean; retries: number; delayMs?: number } {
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
	markUpstreamConnectionFailure(entryId: string): { retried: boolean; retries: number; delayMs?: number } {
		const entry = this.requests.get(entryId);
		if (!entry || entry.finished) return { retried: false, retries: 0 };
		return this.requeueUpstreamEntry(entry, true, undefined);
	}

	private requeueUpstreamEntry(
		entry: RequestRecord,
		classificationRetryable: boolean,
		retryAfterMs?: number,
	): { retried: boolean; retries: number; delayMs?: number } {
		if (entry.state !== "active" || entry.canceling) return { retried: false, retries: entry.retries };
		const group = entry.group;
		const policy = group.policy;
		const retryable = classificationRetryable && policy.retryOnBusy && entry.retries < policy.maxRetries;
		if (!retryable) return { retried: false, retries: entry.retries };
		const now = this.now();
		group.active.delete(entry.id);
		entry.retries += 1;
		entry.state = "queued";
		entry.dispatchAt = undefined;
		entry.queuedAt = now;
		group.stats.retried += 1;
		const delayMs = retryAfterMs !== undefined ? Math.max(0, Math.ceil(retryAfterMs)) : this.backoffDelay(policy, entry.retries);
		group.cooldownUntil = Math.max(group.cooldownUntil, now + delayMs);
		// Requeue at the front so a request that already waited gets its slot
		// before late arrivals, while cooldown keeps the whole group quiet. In
		// round-robin mode its lane also returns to the front, so a retried
		// request is not sent behind fresh lanes after the cooldown.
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

	complete(entryId: string, outcome: "completed" | "failed" | "canceled"): void {
		const entry = this.requests.get(entryId);
		if (!entry || entry.finished) return;
		this.finishEntry(entry, outcome);
	}

	cancelRequest(entryId: string, allowActive: boolean): { ok: boolean; state?: "queued" | "active"; error?: string } {
		const entry = this.requests.get(entryId);
		if (!entry || entry.finished) return { ok: false, error: `request ${entryId} not found` };
		if (entry.state === "active") {
			if (!allowActive) {
				return { ok: false, state: "active", error: "active request cancellation requires explicit confirmation" };
			}
			if (entry.canceling) return { ok: true, state: "active" };
			// Keep the active slot until the daemon confirms the upstream socket
			// actually closed; releasing earlier could overlap a provider that
			// still counts the dying stream. The daemon calls complete(..., "canceled").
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
			// hook failures must not wedge the queue
		}
		this.pumpGroup(group);
		return { ok: true, state: "queued" };
	}

	/** Cancel every queued (not active) request in a group. Returns the count. */
	clearGroup(target: string): { ok: boolean; count?: number; error?: string; groupId?: string } {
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
				// ignore
			}
		}
		return { ok: true, count, groupId: group.id };
	}

	pauseGroup(target: string): { ok: boolean; error?: string; groupId?: string } {
		const group = this.resolveGroup(target);
		if (!group) return { ok: false, error: `no queued endpoint or group matches ${target}` };
		group.paused = true;
		return { ok: true, groupId: group.id };
	}

	resumeGroup(target: string): { ok: boolean; error?: string; groupId?: string } {
		const group = this.resolveGroup(target);
		if (!group) return { ok: false, error: `no queued endpoint or group matches ${target}` };
		group.paused = false;
		this.pumpGroup(group);
		return { ok: true, groupId: group.id };
	}

	resetStats(groupTarget?: string): { ok: boolean; count?: number; error?: string } {
		const groups = groupTarget ? [this.resolveGroup(groupTarget)].filter((group): group is GroupState => group !== undefined) : [...this.groups.values()];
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
	exportStats(): Record<string, PersistedGroupStats> {
		const output: Record<string, PersistedGroupStats> = {};
		for (const id of [...this.persistedStats.keys()].sort()) {
			const stored = this.persistedStats.get(id);
			if (stored) output[id] = { ...stored, waitSamples: [...stored.waitSamples] };
		}
		for (const group of this.groups.values()) {
			output[group.id] = { ...group.stats, waitSamples: [...group.waitSamples] };
		}
		const sorted: Record<string, PersistedGroupStats> = {};
		for (const id of Object.keys(output).sort()) sorted[id] = output[id]!;
		return sorted;
	}

	isIdle(): boolean {
		for (const group of this.groups.values()) {
			if (group.active.size > 0 || group.waiting.length > 0) return false;
		}
		return true;
	}

	snapshot(): Omit<SchedulerStatus, "protocolVersion" | "instanceId" | "pid" | "startedAt" | "uptimeMs" | "idleTimeoutMs"> {
		const now = this.now();
		let activeTotal = 0;
		let waitingTotal = 0;
		const groups: GroupStatus[] = [];
		for (const group of [...this.groups.values()].sort((a, b) => a.id.localeCompare(b.id))) {
			const active: RequestInfo[] = [];
			for (const entry of group.active.values()) {
				active.push(requestInfo(entry, now));
			}
			const waiting: RequestInfo[] = group.waiting.map((entry, index) => ({ ...requestInfo(entry, now), queuePosition: index + 1 }));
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
				waiting,
			});
		}
		return { groups, totals: { groups: groups.length, active: activeTotal, waiting: waitingTotal } };
	}

	dispose(): void {
		this.disposed = true;
		for (const group of this.groups.values()) {
			if (group.cooldownTimer) clearTimeout(group.cooldownTimer);
			for (const entry of group.waiting) if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
			for (const entry of group.active.values()) if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
		}
		this.requests.clear();
	}

	private createGroup(id: string): GroupState {
		const restored = this.persistedStats.get(id);
		const stats = restored
			? {
					completed: restored.completed,
					failed: restored.failed,
					canceled: restored.canceled,
					timedOut: restored.timedOut,
					upstream429: restored.upstream429,
					retried: restored.retried,
				}
			: emptyStats();
		return {
			id,
			routes: new Map(),
			policy: conservativePolicy([]),
			conflicts: [],
			active: new Map(),
			waiting: [],
			rrLaneOrder: [],
			paused: false,
			cooldownUntil: 0,
			stats,
			waitSamples: restored ? [...restored.waitSamples] : [],
			pumping: false,
			pumpAgain: false,
		};
	}

	private recomputePolicy(group: GroupState): void {
		const entries = [...group.routes.values()].map((route) => ({
			profileId: route.registration.profileId,
			policy: route.registration.policy,
		}));
		// Dedupe identical profile entries (same profile can own several upstream routes).
		const byProfile = new Map<string, SchedulerQueuePolicy>();
		for (const entry of entries) byProfile.set(entry.profileId, entry.policy);
		const unique = [...byProfile.entries()].map(([profileId, policy]) => ({ profileId, policy }));
		group.policy = conservativePolicy(unique.map((entry) => entry.policy));
		group.conflicts = policyConflictMessages(unique);
	}

	private resolveGroup(target: string): GroupState | undefined {
		const direct = this.groups.get(target);
		if (direct) return direct;
		for (const route of this.routes.values()) {
			if (route.registration.profileId === target) return this.groups.get(route.groupId);
		}
		return undefined;
	}

	private pumpGroup(group: GroupState): void {
		if (this.disposed) return;
		if (group.pumping) {
			group.pumpAgain = true;
			return;
		}
		group.pumping = true;
		try {
			for (;;) {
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
					entry.timeoutTimer = undefined;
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

	private pickWaitingEntry(group: GroupState): RequestRecord | undefined {
		if (group.policy.strategy !== "round-robin") return group.waiting.shift();
		this.pruneLanes(group);
		for (let laneIndex = 0; laneIndex < group.rrLaneOrder.length; laneIndex += 1) {
			const lane = group.rrLaneOrder[laneIndex]!;
			const entryIndex = group.waiting.findIndex((entry) => !entry.finished && entry.state === "queued" && laneKey(entry) === lane);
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
		return undefined;
	}

	private noteLaneQueued(group: GroupState, entry: RequestRecord): void {
		const lane = laneKey(entry);
		if (!group.rrLaneOrder.includes(lane)) group.rrLaneOrder.push(lane);
	}

	private prependLane(group: GroupState, entry: RequestRecord): void {
		const lane = laneKey(entry);
		const index = group.rrLaneOrder.indexOf(lane);
		if (index >= 0) group.rrLaneOrder.splice(index, 1);
		group.rrLaneOrder.unshift(lane);
	}

	private pruneLanes(group: GroupState): void {
		const activeLanes = new Set(group.waiting.filter((entry) => !entry.finished && entry.state === "queued").map(laneKey));
		group.rrLaneOrder = group.rrLaneOrder.filter((lane) => activeLanes.has(lane));
	}

	private scheduleCooldownPump(group: GroupState, delayMs: number): void {
		if (group.cooldownTimer) return;
		const timer = setTimeout(() => {
			group.cooldownTimer = undefined;
			this.pumpGroup(group);
		}, Math.max(1, delayMs));
		timer.unref?.();
		group.cooldownTimer = timer;
	}

	private armQueueTimeout(entry: RequestRecord): void {
		if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
		const delay = Math.max(0, entry.remainingQueueMs);
		const timer = setTimeout(() => {
			entry.timeoutTimer = undefined;
			if (entry.finished || entry.state !== "queued") return;
			this.timeoutEntry(entry);
		}, delay);
		timer.unref?.();
		entry.timeoutTimer = timer;
	}

	private timeoutEntry(entry: RequestRecord): void {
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
			// ignore
		}
		this.pumpGroup(group);
	}

	private finishEntry(entry: RequestRecord, outcome: "completed" | "failed" | "canceled"): void {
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

	private markFinished(entry: RequestRecord): void {
		entry.finished = true;
		if (entry.timeoutTimer) {
			clearTimeout(entry.timeoutTimer);
			entry.timeoutTimer = undefined;
		}
	}

	private backoffDelay(policy: SchedulerQueuePolicy, retryNumber: number): number {
		const base = Math.max(0, policy.retryDelayMs);
		const exponential = Math.min(base * 2 ** Math.max(0, retryNumber - 1), 60_000);
		const jitter = Math.floor(this.random() * Math.min(1000, Math.max(0, base === 0 ? 0 : base)));
		return exponential + jitter;
	}
}

function sanitizePolicy(policy: SchedulerQueuePolicy): SchedulerQueuePolicy {
	return {
		maxConcurrent: Math.max(1, Math.floor(policy.maxConcurrent)),
		maxQueueSize: Math.max(0, Math.floor(policy.maxQueueSize)),
		queueTimeoutMs: Math.max(1, Math.floor(policy.queueTimeoutMs)),
		strategy: policy.strategy === "round-robin" ? "round-robin" : "fifo",
		retryOnBusy: policy.retryOnBusy,
		maxRetries: Math.max(0, Math.floor(policy.maxRetries)),
		retryDelayMs: Math.max(0, Math.floor(policy.retryDelayMs)),
	};
}

function laneKey(entry: Pick<RequestRecord, "sessionId" | "clientPid">): string {
	const session = entry.sessionId?.trim();
	if (session) return `session:${session}`;
	if (entry.clientPid !== undefined) return `pid:${entry.clientPid}`;
	return "anonymous";
}

function removeFromArray<T>(array: T[], item: T): void {
	const index = array.indexOf(item);
	if (index >= 0) array.splice(index, 1);
}

function requestInfo(entry: RequestRecord, now: number): RequestInfo {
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
		waitMs: Math.max(0, waitMs),
	};
}

function emptyStats(): GroupState["stats"] {
	return { completed: 0, failed: 0, canceled: 0, timedOut: 0, upstream429: 0, retried: 0 };
}

function sanitizePersistedStats(value: unknown): PersistedGroupStats {
	const raw = (value ?? {}) as Partial<PersistedGroupStats>;
	const count = (input: unknown) => (typeof input === "number" && Number.isFinite(input) && input >= 0 ? Math.floor(input) : 0);
	const samples = Array.isArray(raw.waitSamples)
		? raw.waitSamples.filter((sample): sample is number => typeof sample === "number" && Number.isFinite(sample) && sample >= 0).slice(-WAIT_SAMPLE_LIMIT)
		: [];
	return {
		completed: count(raw.completed),
		failed: count(raw.failed),
		canceled: count(raw.canceled),
		timedOut: count(raw.timedOut),
		upstream429: count(raw.upstream429),
		retried: count(raw.retried),
		waitSamples: samples,
	};
}

function buildStats(group: GroupState): GroupStats {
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
