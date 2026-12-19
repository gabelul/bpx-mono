/**
 * Shared scheduler protocol — types, headers, defaults and policy math.
 *
 * This module is deliberately Pi-free and Node-only so the same protocol is
 * reusable outside bpx-endpoints (Pitwall, a future standalone daemon client).
 */

import { createHmac } from "node:crypto";

export const SCHEDULER_PROTOCOL_VERSION = 1;
export const DEFAULT_SCHEDULER_IDLE_MS = 300_000;

/** Scheduler auth header. The daemon listens only on a private local socket/named pipe and requires it on every request. */
export const HEADER_SCHEDULER_TOKEN = "x-bpx-scheduler-token";
/** Metadata headers added by clients and stripped before upstream forwarding. */
export const HEADER_MODEL = "x-bpx-model";
export const HEADER_CLIENT_PID = "x-bpx-client-pid";
export const HEADER_CLIENT_SESSION = "x-bpx-client-session";
export const HEADER_CLIENT_PROJECT = "x-bpx-client-project";
export const HEADER_ERROR_CODE = "x-bpx-error-code";
export const HEADER_ROUTE_MISSING = "route_missing";
export const ERROR_CODE_SCHEDULER_AUTH = "scheduler_auth";
export const CHALLENGE_MAC_PREFIX = "bpx-scheduler-auth-v1:";

export type QueueStrategy = "fifo" | "round-robin";

export interface SchedulerQueuePolicy {
	maxConcurrent: number;
	maxQueueSize: number;
	queueTimeoutMs: number;
	strategy: QueueStrategy;
	retryOnBusy: boolean;
	maxRetries: number;
	retryDelayMs: number;
}

export const DEFAULT_QUEUE_POLICY: SchedulerQueuePolicy = {
	maxConcurrent: 1,
	maxQueueSize: 64,
	queueTimeoutMs: 600_000,
	strategy: "fifo",
	retryOnBusy: true,
	maxRetries: 3,
	retryDelayMs: 5_000,
};

export interface RouteRegistration {
	routeId: string;
	profileId: string;
	endpointLabel?: string;
	endpointApi: string;
	upstreamBaseUrl: string;
	/** Shared concurrency budget key; defaults to the profile id. Never an API key. */
	concurrencyGroup?: string;
	/** Hard request-body cap in bytes enforced before queue admission; undefined uses the daemon default. */
	maxRequestBodyBytes?: number;
	policy: SchedulerQueuePolicy;
}

export interface RouteRegistrationResponse {
	routeId: string;
	groupId: string;
	policy: SchedulerQueuePolicy;
	conflicts: string[];
}

export interface GroupStats {
	completed: number;
	failed: number;
	canceled: number;
	timedOut: number;
	upstream429: number;
	retried: number;
	avgWaitMs: number;
	p95WaitMs: number;
	waitSamples: number;
}

export interface RequestInfo {
	id: string;
	routeId: string;
	profileId: string;
	groupId: string;
	model?: string;
	clientPid?: number;
	sessionId?: string;
	project?: string;
	retries: number;
	enqueuedAt: number;
	dispatchAt?: number;
	ageMs: number;
	waitMs: number;
	queuePosition?: number;
}

export interface GroupStatus {
	id: string;
	profileIds: string[];
	routes: string[];
	policy: SchedulerQueuePolicy;
	conflicts: string[];
	activeCount: number;
	waitingCount: number;
	paused: boolean;
	cooldownRemainingMs: number;
	stats: GroupStats;
	active: RequestInfo[];
	waiting: RequestInfo[];
}

export interface SchedulerStatus {
	protocolVersion: number;
	instanceId: string;
	pid: number;
	startedAt: number;
	uptimeMs: number;
	idleTimeoutMs: number;
	groups: GroupStatus[];
	totals: {
		groups: number;
		active: number;
		waiting: number;
	};
}

export interface DaemonStateFile {
	protocolVersion: number;
	instanceId: string;
	pid: number;
	socketPath?: string;
	/** Legacy TCP loopback state from older daemons; new daemons write socketPath only. */
	port?: number;
	token: string;
	startedAt: number;
	idleTimeoutMs: number;
}

export interface DaemonHealth {
	ok: true;
	protocolVersion: number;
	instanceId: string;
	pid: number;
	startedAt: number;
	idleTimeoutMs: number;
}

export interface CommandResult {
	ok: boolean;
	count?: number;
	message?: string;
	error?: string;
}

/** Compare the policy fields that affect shared concurrency behavior. */
export function policiesEqual(a: SchedulerQueuePolicy, b: SchedulerQueuePolicy): boolean {
	return (
		a.maxConcurrent === b.maxConcurrent &&
		a.maxQueueSize === b.maxQueueSize &&
		a.queueTimeoutMs === b.queueTimeoutMs &&
		a.strategy === b.strategy &&
		a.retryOnBusy === b.retryOnBusy &&
		a.maxRetries === b.maxRetries &&
		a.retryDelayMs === b.retryDelayMs
	);
}

/**
 * Conservative effective policy for routes sharing a concurrency group.
 * Conflicting settings never multiply capacity: limits take the minimum,
 * retry-on-busy requires every member to allow it, and delay takes the max.
 */
export function conservativePolicy(policies: SchedulerQueuePolicy[]): SchedulerQueuePolicy {
	if (policies.length === 0) return { ...DEFAULT_QUEUE_POLICY };
	return {
		maxConcurrent: Math.min(...policies.map((policy) => policy.maxConcurrent)),
		maxQueueSize: Math.min(...policies.map((policy) => policy.maxQueueSize)),
		queueTimeoutMs: Math.min(...policies.map((policy) => policy.queueTimeoutMs)),
		strategy: policies.every((policy) => policy.strategy === "round-robin") ? "round-robin" : "fifo",
		retryOnBusy: policies.every((policy) => policy.retryOnBusy),
		maxRetries: Math.min(...policies.map((policy) => policy.maxRetries)),
		retryDelayMs: Math.max(...policies.map((policy) => policy.retryDelayMs)),
	};
}

/** Human-readable conflict descriptions for routes that disagree inside one group. */
export function policyConflictMessages(entries: Array<{ profileId: string; policy: SchedulerQueuePolicy }>): string[] {
	if (entries.length < 2) return [];
	const fields: Array<keyof SchedulerQueuePolicy> = [
		"maxConcurrent",
		"maxQueueSize",
		"queueTimeoutMs",
		"strategy",
		"retryOnBusy",
		"maxRetries",
		"retryDelayMs",
	];
	const messages: string[] = [];
	for (const field of fields) {
		const values = entries.map((entry) => String(entry.policy[field]));
		if (new Set(values).size <= 1) continue;
		const detail = entries.map((entry) => `${entry.profileId}=${String(entry.policy[field])}`).join(", ");
		messages.push(`${field} differs (${detail})`);
	}
	return messages;
}

export interface DaemonState {
	protocolVersion: number;
	instanceId: string;
	pid: number;
	port: number;
	token: string;
	startedAt: number;
	idleTimeoutMs: number;
}

export function daemonBaseUrl(state: Pick<DaemonStateFile, "socketPath" | "port">): string {
	return state.socketPath ? `unix://${state.socketPath}` : `http://127.0.0.1:${state.port}`;
}

export function challengeMac(token: string, nonce: string): string {
	return createHmac("sha256", token).update(`${CHALLENGE_MAC_PREFIX}${nonce}`).digest("hex");
}
