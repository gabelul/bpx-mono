/**
 * Shared provider-failure classification for cross-provider fallback and
 * same-provider retry. Kept transport-neutral: callers supply the provider's
 * error text (and optional caller signal), not HTTP responses or SDK objects.
 */

import { classifyRateLimit } from "./scheduler/errors.js";

const CANCELLATION_PATTERN = /queue_canceled|(?:request|stream|operation)\s+(?:was\s+)?(?:cancel(?:l)?ed|aborted)|\bAbortError\b/i;
const TIMEOUT_PATTERN = /\btimed?\s*out\b|\btimeout\b|deadline\s+exceeded/i;
const CONNECTION_PATTERN =
	/ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket\s+hang\s+up|connection\s+(?:error|refused|lost|reset|closed|failed)|network\s+(?:error|failure)|fetch\s+failed|other\s+side\s+closed|reset\s+before\s+headers|ended\s+without|stream\s+ended\s+before|premature/i;
const INTERRUPTED_STREAM_PATTERN =
	/\b(?:stream|response|generation|output|connection)\b.{0,40}\b(?:interrupted|cut\s+short|disconnected|prematurely)\b|\binterrupted\b.{0,40}\b(?:please\s+)?retry\b/i;
const SERVER_TRANSIENT_PATTERN = /\b(?:408|500|502|503|504|529)\b|overloaded|service\s+unavailable|temporar(?:y|ily)|server\s+error|internal\s+error/i;
const PERMANENT_STATUS_PATTERN = /\b(?:400|401|402|403|404|413|422)\b/;
const PERMANENT_PATTERN =
	/\b(?:invalid\s+api\s+key|unauthorized|forbidden|authentication|billing|quota|insufficient_quota|payment|credit\s+balance|account\s+(?:is\s+)?(?:suspended|disabled)|context[_\s-]?(?:length|window)(?:[_\s-]?(?:exceeded|overflow|error))?|maximum\s+context|prompt\s+is\s+too\s+long)\b|request_too_large|bpx-endpoints request limit exceeded/i;

/** True when wording means caller/local cancellation, not an internal timeout abort. */
export function isCancellationMessage(message: string): boolean {
	if (!message) return false;
	return CANCELLATION_PATTERN.test(message) && !TIMEOUT_PATTERN.test(message);
}

/** True when wording identifies a timeout (even if it also says "operation was aborted"). */
export function isTimeoutMessage(message: string): boolean {
	return TIMEOUT_PATTERN.test(message);
}

/** Whether a failure is transient enough to retry on the same provider. */
export function isRetryableProviderFailure(message: string, signal?: AbortSignal): boolean {
	if (signal?.aborted || !message) return false;
	if (isCancellationMessage(message)) return false;
	if (PERMANENT_STATUS_PATTERN.test(message)) return false;
	if (PERMANENT_PATTERN.test(message)) return false;
	const classification = classifyRateLimit(message);
	// Provider concurrency/capacity busy responses (including 429s such as
	// OpenScale's "Every agent your Lite plan runs at once is busy") recover
	// after a short backoff, so retry them on the same endpoint.
	if (classification.kind === "concurrency_busy") return true;
	// Transient 429 rate limits (requests or tokens per minute) retry on the same
	// endpoint under the profile's retry budget; quota, billing, auth and unknown
	// 429s still pass through to the scheduler or Pi's agent policy.
	if (/\b429\b/.test(message)) return classification.retryable;
	if (classification.kind !== "unknown") return false;
	return isTimeoutMessage(message) || INTERRUPTED_STREAM_PATTERN.test(message) || CONNECTION_PATTERN.test(message) || SERVER_TRANSIENT_PATTERN.test(message);
}

/**
 * Whether an in-stream error frame on a 200 SSE response is a transient
 * capacity/interruption error worth replaying before any output was forwarded.
 */
export function isRetryableInStreamProviderError(message: string, signal?: AbortSignal): boolean {
	if (signal?.aborted || !message) return false;
	if (isCancellationMessage(message)) return false;
	if (PERMANENT_STATUS_PATTERN.test(message) || PERMANENT_PATTERN.test(message)) return false;
	if (classifyRateLimit(message).kind === "concurrency_busy") return true;
	return INTERRUPTED_STREAM_PATTERN.test(message);
}

/** Whether a failure may move to another provider (includes transient 429s). */
export function isTransientProviderFailure(message: string, signal?: AbortSignal): boolean {
	if (signal?.aborted || !message) return false;
	if (isCancellationMessage(message)) return false;
	if (PERMANENT_STATUS_PATTERN.test(message)) return false;
	if (PERMANENT_PATTERN.test(message)) return false;
	const classification = classifyRateLimit(message);
	if (classification.kind === "quota" || classification.kind === "billing" || classification.kind === "auth") return false;
	if (classification.retryable) return true;
	return INTERRUPTED_STREAM_PATTERN.test(message)
		|| /\b(?:429|500|502|503|504|529)\b|overloaded|service\s+unavailable|temporar(?:y|ily)|timed?\s*out|timeout/i.test(message)
		|| CONNECTION_PATTERN.test(message);
}
