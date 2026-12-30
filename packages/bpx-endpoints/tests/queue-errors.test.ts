import { describe, expect, it } from "vitest";
import { classifyRateLimit, isRetryableUpstreamConnectionError, parseRetryAfterMs } from "../src/scheduler/errors.js";

describe("429 classification", () => {
	it("recognizes Baudwell's stream-busy concurrency error as retryable", () => {
		const result = classifyRateLimit(JSON.stringify({ message: "Your stream is busy with another request.", type: "invalid_request_error", code: 429 }));
		expect(result.kind).toBe("concurrency_busy");
		expect(result.retryable).toBe(true);
		expect(result.detail).toMatch(/stream is busy/i);
	});

	it("recognizes OpenScale agent-slot capacity errors as retryable concurrency busy", () => {
		const message = "Every agent your Lite plan runs at once is busy, extra agent slots included. Retry shortly, or run more at once on a bigger plan: https://app.openscale.so/app/unlimited";
		const result = classifyRateLimit(message);
		expect(result.kind).toBe("concurrency_busy");
		expect(result.retryable).toBe(true);
	});

	it("recognizes model-at-capacity wording as retryable concurrency busy", () => {
		expect(classifyRateLimit("The model is temporarily at capacity. Retry after the Retry-After interval with backoff.")).toMatchObject({
			kind: "concurrency_busy",
			retryable: true,
		});
		expect(classifyRateLimit("Deployment is over capacity, retry shortly")).toMatchObject({ kind: "concurrency_busy", retryable: true });
		expect(classifyRateLimit("Monthly quota reached. The model is temporarily at capacity.")).toMatchObject({ kind: "quota", retryable: false });
	});

	it("does not treat standalone retry-shortly or plan-upgrade wording as concurrency busy", () => {
		expect(classifyRateLimit("429 Rate limit exceeded. Retry shortly.")).toMatchObject({ kind: "rate_limit", retryable: true });
		expect(classifyRateLimit("Extra agent slots are available on a bigger plan")).toMatchObject({ kind: "unknown", retryable: false });
	});

	it("distinguishes transient rate limits from permanent quota/billing/auth errors", () => {
		expect(classifyRateLimit("Rate limit exceeded, try again later")).toMatchObject({ kind: "rate_limit", retryable: true });
		expect(classifyRateLimit("You have exceeded tokens per minute (TPM) limit")).toMatchObject({ kind: "tpm_limit", retryable: true });
		expect(classifyRateLimit(JSON.stringify({ error: { message: "Monthly quota reached for your plan", code: "insufficient_quota" } }))).toMatchObject({ kind: "quota", retryable: false });
		expect(classifyRateLimit("Daily quota exceeded")).toMatchObject({ kind: "quota", retryable: false });
		expect(classifyRateLimit("Please add a payment method; billing failure")).toMatchObject({ kind: "billing", retryable: false });
		expect(classifyRateLimit("Invalid API key")).toMatchObject({ kind: "auth", retryable: false });
	});

	it("treats unknown 429s as retryable only when the provider asks for a retry delay", () => {
		expect(classifyRateLimit("Something odd happened")).toMatchObject({ kind: "unknown", retryable: false });
		expect(classifyRateLimit("Something odd happened", { "retry-after": "2" })).toMatchObject({ kind: "unknown", retryable: true });
	});

	it("quota wording wins over generic rate-limit wording", () => {
		const result = classifyRateLimit("rate limit: monthly usage limit reached");
		expect(result.kind).toBe("quota");
		expect(result.retryable).toBe(false);
	});
});

describe("Retry-After parsing", () => {
	it("parses seconds, retry-after-ms and HTTP dates", () => {
		expect(parseRetryAfterMs({ "retry-after": "5" })).toBe(5000);
		expect(parseRetryAfterMs({ "retry-after": "0.25" })).toBe(250);
		expect(parseRetryAfterMs({ "retry-after-ms": "1250" })).toBe(1250);
		const now = Date.parse("2026-01-01T00:00:00Z");
		expect(parseRetryAfterMs({ "retry-after": "Thu, 01 Jan 2026 00:00:07 GMT" }, now)).toBe(7000);
		expect(parseRetryAfterMs({})).toBeUndefined();
	});
});

describe("connection failure classification", () => {
	it("accepts Node connection error codes and socket-reset wording", () => {
		for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND"]) {
			const error = Object.assign(new Error(`connect failed (${code})`), { code });
			expect(isRetryableUpstreamConnectionError(error), code).toBe(true);
		}
		expect(isRetryableUpstreamConnectionError("read ECONNRESET")).toBe(true);
		expect(isRetryableUpstreamConnectionError("socket hang up")).toBe(true);
		expect(
			isRetryableUpstreamConnectionError(
				"Connection error.: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
			),
		).toBe(true);
	});

	it("rejects aborts, certificate failures, malformed URLs and permanent provider errors", () => {
		expect(isRetryableUpstreamConnectionError("The operation was aborted")).toBe(false);
		expect(isRetryableUpstreamConnectionError("Request was aborted")).toBe(false);
		const cert = Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" });
		expect(isRetryableUpstreamConnectionError(cert)).toBe(false);
		const invalid = Object.assign(new Error("Invalid URL"), { code: "ERR_INVALID_URL" });
		expect(isRetryableUpstreamConnectionError(invalid)).toBe(false);
		expect(isRetryableUpstreamConnectionError("Insufficient quota after ECONNRESET")).toBe(false);
		expect(isRetryableUpstreamConnectionError("Invalid API key")).toBe(false);
		expect(isRetryableUpstreamConnectionError("Something odd happened")).toBe(false);
		expect(isRetryableUpstreamConnectionError(Object.assign(new Error("Invalid API key"), { code: "ECONNRESET" }))).toBe(false);
		expect(isRetryableUpstreamConnectionError(Object.assign(new Error("ECONNRESET"), { name: "AbortError" }))).toBe(false);
	});

	it("falls back to message wording for unrecognized transport codes", () => {
		expect(isRetryableUpstreamConnectionError(Object.assign(new Error("socket hang up"), { code: "ERR_STREAM_CLOSED" }))).toBe(true);
		expect(isRetryableUpstreamConnectionError(Object.assign(new Error("read ECONNRESET"), { code: "SOME_WRAPPER_CODE" }))).toBe(true);
	});
});
