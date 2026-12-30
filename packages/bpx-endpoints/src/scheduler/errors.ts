/**
 * HTTP 429 classification. The scheduler only requeues errors that look
 * transient; quota, billing and auth failures pass straight through to the
 * client so the queue never hides them.
 */

export type RateLimitClass = "concurrency_busy" | "rate_limit" | "tpm_limit" | "quota" | "billing" | "auth" | "unknown";

export interface RateLimitClassification {
	kind: RateLimitClass;
	retryable: boolean;
	detail: string;
}

const CONCURRENCY_PATTERNS: RegExp[] = [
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
	/\btemporarily\s+(?:at|over)\s+capacity\b/i,
];

const QUOTA_PATTERNS: RegExp[] = [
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
	/subscription/i,
];

const BILLING_PATTERNS: RegExp[] = [
	/billing/i,
	/payment/i,
	/credit\s+balance/i,
	/insufficient\s+(?:funds|balance|credit)/i,
	/account\s+(?:is\s+)?(?:suspended|disabled)/i,
	/add\s+(?:a\s+)?payment/i,
];

const AUTH_PATTERNS: RegExp[] = [/invalid\s+api\s+key/i, /unauthorized/i, /authentication/i, /forbidden/i, /api[ _-]?key.*(?:invalid|expired|missing)/i];

const TPM_PATTERNS: RegExp[] = [/tokens?\s+per\s+min/i, /\btpm\b/i, /token\s+rate/i, /requests?\s+per\s+min/i, /\brpm\b/i];

const RATE_PATTERNS: RegExp[] = [/rate[ _-]?limit/i, /too\s+many\s+requests/i, /slow\s+down/i, /try\s+again\s+later/i];

function compactBody(body: string): string {
	// Prefer a JSON error/message field when the upstream sent JSON; fall back to
	// a whitespace-collapsed prefix. Never echo huge bodies into diagnostics.
	const trimmed = body.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (parsed && typeof parsed === "object") {
				const record = parsed as Record<string, unknown>;
				const candidates = [record.message, record.error, (record.error as Record<string, unknown> | undefined)?.message];
				for (const candidate of candidates) {
					if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 200);
				}
			}
		} catch {
			// not JSON — fall through
		}
	}
	return trimmed.replace(/\s+/g, " ").slice(0, 200);
}

/** Parse Retry-After (seconds or HTTP date) and retry-after-ms into a millisecond delay. */
export function parseRetryAfterMs(headers: Record<string, string | string[] | undefined>, now = Date.now()): number | undefined {
	const retryAfterMs = firstHeader(headers["retry-after-ms"]);
	if (retryAfterMs) {
		const value = Number.parseFloat(retryAfterMs);
		if (Number.isFinite(value) && value >= 0) return Math.ceil(value);
	}
	const retryAfter = firstHeader(headers["retry-after"]);
	if (!retryAfter) return undefined;
	const numeric = Number.parseFloat(retryAfter);
	if (Number.isFinite(numeric) && numeric >= 0) return Math.ceil(numeric * 1000);
	const date = Date.parse(retryAfter);
	if (Number.isFinite(date)) return Math.max(0, date - now);
	return undefined;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
	if (Array.isArray(value)) return value[0];
	return value;
}

/**
 * Classify a 429 response body + headers.
 * The order matters: quota/billing text wins over generic "rate limit" wording
 * so a monthly quota message is never requeued as a transient throttle.
 */
export function classifyRateLimit(body: string, headers: Record<string, string | string[] | undefined> = {}): RateLimitClassification {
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
	// An unknown 429 is only treated as transient when the provider asks us to
	// retry with a delay; otherwise pass it through and let Pi's own policy decide.
	const retryable = parseRetryAfterMs(headers) !== undefined;
	return { kind: "unknown", retryable, detail };
}

const RETRYABLE_CONNECTION_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND"]);
const CONNECTION_TEXT_PATTERNS: RegExp[] = [
	/\bECONNRESET\b/i,
	/\bECONNREFUSED\b/i,
	/\bETIMEDOUT\b/i,
	/\bEPIPE\b/i,
	/\bEAI_AGAIN\b/i,
	/\bENOTFOUND\b/i,
	/socket hang up/i,
	/connection (?:error|reset|refused|closed unexpectedly|lost)\b/i,
	/network (?:error|reset|unreachable)\b/i,
];
const NON_RETRYABLE_TRANSPORT_TEXT: RegExp[] = [
	/operation (?:was )?aborted/i,
	/request (?:was )?aborted/i,
	/\bABORT_ERR\b/i,
	/certificate|self[- ]signed|\bCERT_[A-Z_]+\b|\bERR_TLS_/i,
	/invalid url|\bERR_INVALID_URL\b|malformed url/i,
];

/** Classify a transport failure as a retryable connection error (ECONNRESET, refused, DNS, socket hang up). */
export function isRetryableUpstreamConnectionError(input: unknown): boolean {
	let code: string | undefined;
	let name = "";
	let message = "";
	if (typeof input === "string") {
		message = input;
	} else if (input instanceof Error) {
		message = input.message;
		name = input.name;
		const rawCode = (input as NodeJS.ErrnoException).code;
		if (typeof rawCode === "string" && rawCode) code = rawCode.toUpperCase();
	} else if (input && typeof input === "object") {
		const record = input as Record<string, unknown>;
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
