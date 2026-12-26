/**
 * Per-profile same-provider retry settings. Defaults apply when a profile has
 * no explicit retry block; `retry: { enabled: false }` turns the wrapper off.
 */

import type { EndpointProfile, EndpointRetryConfig } from "./types.js";

export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_BASE_DELAY_MS = 1_000;
export const MAX_RETRY_COUNT = 10;
export const MAX_BASE_DELAY_MS = 60_000;

export interface ResolvedRetryConfig {
	enabled: boolean;
	maxRetries: number;
	baseDelayMs: number;
}

export function resolveEndpointRetryConfig(profile?: Pick<EndpointProfile, "retry">): ResolvedRetryConfig {
	const retry = profile?.retry;
	return {
		enabled: retry?.enabled ?? true,
		maxRetries: retry?.maxRetries ?? DEFAULT_MAX_RETRIES,
		baseDelayMs: retry?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
	};
}

export function normalizeRetryConfig(input: unknown, profileId: string): EndpointRetryConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`Profile ${profileId}: retry must be an object`);
	const raw = input as Record<string, unknown>;
	const enabled = raw.enabled === undefined ? true : requireBoolean(raw.enabled, profileId, "retry.enabled");
	const maxRetries = optionalInteger(raw.maxRetries, DEFAULT_MAX_RETRIES, 0, MAX_RETRY_COUNT, profileId, "retry.maxRetries");
	const baseDelayMs = optionalInteger(raw.baseDelayMs, DEFAULT_BASE_DELAY_MS, 0, MAX_BASE_DELAY_MS, profileId, "retry.baseDelayMs");
	return { enabled, maxRetries, baseDelayMs };
}

function requireBoolean(value: unknown, profileId: string, field: string): boolean {
	if (typeof value !== "boolean") throw new Error(`Profile ${profileId}: ${field} must be a boolean`);
	return value;
}

function optionalInteger(value: unknown, fallback: number, min: number, max: number, profileId: string, field: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
		throw new Error(`Profile ${profileId}: ${field} must be an integer between ${min} and ${max}`);
	}
	return value;
}
