/**
 * Endpoint queue configuration: normalization, defaults, transport support and
 * shared-group conflict detection. Pure config logic, no Pi UI or daemon deps.
 */

import {
	conservativePolicy,
	policyConflictMessages,
	type SchedulerQueuePolicy,
} from "./scheduler/protocol.ts";
import type { EndpointProfile, EndpointQueueConfig, QueueCoordinatorConfig, QueueStrategy } from "./types.js";

export interface ResolvedEndpointQueueConfig extends EndpointQueueConfig {
	concurrencyGroup: string;
}

/**
 * APIs whose pi-ai adapters honour a custom `fetch` option and therefore pass
 * cleanly through the private scheduler HTTP proxy.
 */
export const QUEUE_PROXY_APIS = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"azure-openai-responses",
	"mistral-conversations",
	"google-generative-ai",
	"google-vertex",
] as const;

/**
 * Transports that cannot be intercepted by fetch. They use the lease mode:
 * the daemon grants an exclusive concurrency slot, the client opens the native
 * WebSocket/AWS stream, and the open lease control channel releases the slot
 * on completion, cancellation or process death.
 */
export const QUEUE_LEASE_APIS = ["openai-codex-responses", "bedrock-converse-stream"] as const;

export const QUEUE_SUPPORTED_APIS = [...QUEUE_PROXY_APIS, ...QUEUE_LEASE_APIS] as const;

export type QueueTransportMode = "proxy" | "lease";

const QUEUE_UNSUPPORTED_REASONS: Record<string, string> = {
	"pi-messages": "is not a verified injectable inference transport",
};

export function isQueueTransportSupported(api: string): boolean {
	return (QUEUE_SUPPORTED_APIS as readonly string[]).includes(api);
}

export function queueTransportMode(api: string): QueueTransportMode | undefined {
	if ((QUEUE_PROXY_APIS as readonly string[]).includes(api)) return "proxy";
	if ((QUEUE_LEASE_APIS as readonly string[]).includes(api)) return "lease";
	return undefined;
}

/** Returns a human-readable reason when the API cannot be queued, otherwise undefined. */
export function queueTransportDiagnostic(api: string): string | undefined {
	if (isQueueTransportSupported(api)) return undefined;
	const reason = QUEUE_UNSUPPORTED_REASONS[api] ?? "is not a supported injectable inference transport";
	return `Endpoint api "${api}" ${reason}. Queueing is disabled for this transport — pick a supported API or turn the queue off for this endpoint.`;
}

/** TypeBox schema is permissive; this normalizes and validates raw queue fields. */
export function normalizeQueueConfig(input: unknown, profileId: string): EndpointQueueConfig | undefined {
	if (input === undefined) return undefined;
	if (input === null || typeof input !== "object" || Array.isArray(input)) {
		throw new Error(`Profile ${profileId}: queue must be an object`);
	}
	const raw = input as Record<string, unknown>;
	const enabled = raw.enabled === undefined ? false : requireBoolean(raw.enabled, profileId, "queue.enabled");
	const maxConcurrent = optionalInteger(raw.maxConcurrent, 1, 1, profileId, "queue.maxConcurrent");
	const maxQueueSize = optionalInteger(raw.maxQueueSize, 64, 0, profileId, "queue.maxQueueSize");
	const queueTimeoutMs = optionalInteger(raw.queueTimeoutMs, 600_000, 1, profileId, "queue.queueTimeoutMs");
	const strategy = normalizeStrategy(raw.strategy, profileId);
	const retryOnBusy = raw.retryOnBusy === undefined ? true : requireBoolean(raw.retryOnBusy, profileId, "queue.retryOnBusy");
	const maxRetries = optionalInteger(raw.maxRetries, 3, 0, profileId, "queue.maxRetries");
	const retryDelayMs = optionalInteger(raw.retryDelayMs, 5_000, 0, profileId, "queue.retryDelayMs");
	let concurrencyGroup: string | undefined;
	if (raw.concurrencyGroup !== undefined) {
		if (typeof raw.concurrencyGroup !== "string") throw new Error(`Profile ${profileId}: queue.concurrencyGroup must be a string`);
		const trimmed = raw.concurrencyGroup.trim();
		if (trimmed.length > 128) throw new Error(`Profile ${profileId}: queue.concurrencyGroup is too long (max 128 chars)`);
		if (/[\u0000-\u001f]/.test(trimmed)) throw new Error(`Profile ${profileId}: queue.concurrencyGroup contains control characters`);
		concurrencyGroup = trimmed || undefined;
	}
	const coordinator = normalizeCoordinator(raw.coordinator, profileId);
	return {
		enabled,
		maxConcurrent,
		maxQueueSize,
		queueTimeoutMs,
		strategy,
		...(concurrencyGroup ? { concurrencyGroup } : {}),
		retryOnBusy,
		maxRetries,
		retryDelayMs,
		...(coordinator ? { coordinator } : {}),
	};
}

/** Effective config for an enabled queue, or undefined when queueing is off/absent. */
export function resolveEndpointQueueConfig(profile: Pick<EndpointProfile, "id" | "queue">): ResolvedEndpointQueueConfig | undefined {
	if (!profile.queue?.enabled) return undefined;
	return effectiveEndpointQueueConfig(profile);
}

/** Effective config regardless of `enabled` (used by UI and diagnostics). */
export function effectiveEndpointQueueConfig(profile: Pick<EndpointProfile, "id" | "queue">): ResolvedEndpointQueueConfig {
	const queue = profile.queue;
	return {
		enabled: queue?.enabled ?? false,
		maxConcurrent: queue?.maxConcurrent ?? 1,
		maxQueueSize: queue?.maxQueueSize ?? 64,
		queueTimeoutMs: queue?.queueTimeoutMs ?? 600_000,
		strategy: queue?.strategy ?? "fifo",
		concurrencyGroup: queue?.concurrencyGroup?.trim() || profile.id,
		retryOnBusy: queue?.retryOnBusy ?? true,
		maxRetries: queue?.maxRetries ?? 3,
		retryDelayMs: queue?.retryDelayMs ?? 5_000,
		...(queue?.coordinator ? { coordinator: queue.coordinator } : {}),
	};
}

export function queuePolicyFromConfig(config: ResolvedEndpointQueueConfig): SchedulerQueuePolicy {
	return {
		maxConcurrent: config.maxConcurrent,
		maxQueueSize: config.maxQueueSize,
		queueTimeoutMs: config.queueTimeoutMs,
		strategy: config.strategy,
		retryOnBusy: config.retryOnBusy,
		maxRetries: config.maxRetries,
		retryDelayMs: config.retryDelayMs,
	};
}

export interface QueueGroupConflict {
	group: string;
	profileIds: string[];
	messages: string[];
	effectivePolicy: SchedulerQueuePolicy;
}

/** Detect enabled profiles sharing a concurrency group with different settings. */
export function detectQueueGroupConflicts(profiles: Iterable<Pick<EndpointProfile, "id" | "enabled" | "queue">>): QueueGroupConflict[] {
	const groups = new Map<string, Array<{ profileId: string; policy: SchedulerQueuePolicy }>>();
	for (const profile of profiles) {
		if (!profile.enabled) continue;
		const resolved = resolveEndpointQueueConfig(profile);
		if (!resolved || resolved.coordinator) continue;
		const entries = groups.get(resolved.concurrencyGroup) ?? [];
		entries.push({ profileId: profile.id, policy: queuePolicyFromConfig(resolved) });
		groups.set(resolved.concurrencyGroup, entries);
	}
	const conflicts: QueueGroupConflict[] = [];
	for (const [group, entries] of groups) {
		if (entries.length < 2) continue;
		const messages = policyConflictMessages(entries);
		if (messages.length === 0) continue;
		conflicts.push({
			group,
			profileIds: entries.map((entry) => entry.profileId).sort(),
			messages,
			effectivePolicy: conservativePolicy(entries.map((entry) => entry.policy)),
		});
	}
	return conflicts.sort((a, b) => a.group.localeCompare(b.group));
}

export function normalizeCoordinator(value: unknown, profileId: string): QueueCoordinatorConfig | undefined {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`Profile ${profileId}: queue.coordinator must be an object`);
	const raw = value as Record<string, unknown>;
	const url = typeof raw.url === "string" ? raw.url.trim() : "";
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`Profile ${profileId}: queue.coordinator.url must be a valid URL`);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`Profile ${profileId}: queue.coordinator.url must be http(s)`);
	const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
	if (parsed.protocol !== "https:" && !loopback) throw new Error(`Profile ${profileId}: queue.coordinator.url must use https for non-loopback hosts`);
	if (parsed.username || parsed.password) throw new Error(`Profile ${profileId}: queue.coordinator.url must not contain credentials; use token`);
	const routeId = typeof raw.routeId === "string" ? raw.routeId.trim() : "";
	if (!routeId || routeId.length > 64 || !/^[A-Za-z0-9._-]+$/.test(routeId)) throw new Error(`Profile ${profileId}: queue.coordinator.routeId must be 1-64 letters, digits, dot, underscore or dash`);
	const token = typeof raw.token === "string" ? raw.token.trim() : "";
	if (!token) throw new Error(`Profile ${profileId}: queue.coordinator.token is required (supports $VAR / !command references)`);
	if (/[\u0000-\u001f]/.test(token)) throw new Error(`Profile ${profileId}: queue.coordinator.token contains control characters`);
	const caFile = typeof raw.caFile === "string" && raw.caFile.trim() ? raw.caFile.trim() : undefined;
	return { url: parsed.origin + parsed.pathname.replace(/\/+$/, ""), routeId, token, ...(caFile ? { caFile } : {}) };
}

function normalizeStrategy(value: unknown, profileId: string): QueueStrategy {
	if (value === undefined) return "fifo";
	if (typeof value !== "string") {
		throw new Error(`Profile ${profileId}: queue.strategy must be "fifo" or "round-robin"`);
	}
	const normalized = value.trim().toLowerCase();
	if (normalized === "fifo") return "fifo";
	if (normalized === "round-robin" || normalized === "round_robin" || normalized === "roundrobin") return "round-robin";
	throw new Error(`Profile ${profileId}: queue.strategy "${String(value)}" is not supported (use "fifo" or "round-robin")`);
}

function optionalInteger(value: unknown, fallback: number, min: number, profileId: string, field: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
		throw new Error(`Profile ${profileId}: ${field} must be an integer >= ${min}`);
	}
	return value;
}

function requireBoolean(value: unknown, profileId: string, field: string): boolean {
	if (typeof value !== "boolean") throw new Error(`Profile ${profileId}: ${field} must be a boolean`);
	return value;
}
