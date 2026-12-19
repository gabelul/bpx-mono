/**
 * Explicit opt-in cross-provider fallback routing.
 *
 * Fallback wraps a provider's streamSimple above the transport layer. It only
 * retries on a classified transient failure before any output is forwarded;
 * auth, quota/billing, cancellation, partial output and incompatible targets
 * never switch providers. Each target resolves its own credentials and queue
 * wrapper, and the source stream is drained completely before the next attempt
 * starts so two inference slots are never held at once.
 */

import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { classifyRateLimit } from "./scheduler/errors.js";

type StreamFn = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream | AsyncIterable<any>;

export interface FallbackTargetStream {
	label: string;
	model: Model<Api>;
	streamSimple: StreamFn;
	apiKey?: string;
	headers?: Record<string, string>;
	resolveAuth?: () => Promise<{ apiKey: string; headers?: Record<string, string> }>;
}

export interface CreateFallbackStreamInput {
	primaryLabel: string;
	primaryStream: StreamFn;
	targets: FallbackTargetStream[];
	/** Optional callback for diagnostics/tests; never receives credentials. */
	onFallback?: (event: { from: string; to: string; error: string }) => void;
}

type Event = any;

export function createFallbackStreamSimple(input: CreateFallbackStreamInput): StreamFn {
	return (model, context, options) => {
		const outer = createAssistantMessageEventStream();
		void pumpFallback({ ...input, model, context, options, outer });
		return outer as AssistantMessageEventStream;
	};
}

async function pumpFallback(input: CreateFallbackStreamInput & {
	model: Model<Api>;
	context: Context;
	options?: SimpleStreamOptions;
	outer: AssistantMessageEventStream;
}): Promise<void> {
	const { primaryLabel, primaryStream, targets, onFallback, model, context, options, outer } = input;
	const primaryKey = `${model.provider}/${model.id}`;
	const timeoutMs = typeof options?.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : undefined;
	const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
	const deadlineController = new AbortController();
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	if (timeoutMs !== undefined) {
		deadlineTimer = setTimeout(() => deadlineController.abort(deadlineError()), timeoutMs);
		deadlineTimer.unref?.();
	}
	const externalSignal = options?.signal;
	const combinedSignal = externalSignal
		? AbortSignal.any([externalSignal, deadlineController.signal])
		: deadlineController.signal;
	const visited = new Set<string>([primaryKey]);
	type Attempt = { label: string; model: Model<Api>; stream: StreamFn; target?: FallbackTargetStream; primaryOptions?: SimpleStreamOptions };
	const attempts: Attempt[] = [
		{ label: primaryLabel || primaryKey, model, stream: primaryStream, primaryOptions: options },
	];
	for (const target of targets) {
		if (visited.has(target.label)) continue;
		if (!targetSupportsContext(target.model, context)) continue;
		visited.add(target.label);
		attempts.push({ label: target.label, model: target.model, stream: target.streamSimple, target });
	}
	let lastError = "";
	let terminalPushed = false;
	const flush = (pending: Event[], event: Event | undefined = undefined) => {
		while (pending.length > 0) outer.push(pending.shift()! as never);
		if (event !== undefined) outer.push(event as never);
	};
	try {
		for (let index = 0; index < attempts.length; index += 1) {
			const attempt = attempts[index]!;
			if (deadlineController.signal.aborted) throw deadlineError();
			if (combinedSignal.aborted) throw abortError();
			let attemptOptions: SimpleStreamOptions;
			try {
				attemptOptions = await optionsForAttempt(attempt, options, combinedSignal, deadline);
			} catch (error) {
				if (combinedSignal.aborted) throw deadlineController.signal.aborted ? deadlineError() : abortError();
				const message = error instanceof Error ? error.message : String(error);
				lastError = message;
				if (index + 1 < attempts.length) {
					const next = attempts[index + 1]!;
					onFallback?.({ from: attempt.label, to: next.label, error: message });
					continue;
				}
				throw error;
			}
			let iterable: AsyncIterable<Event>;
			try {
				iterable = attempt.stream(attempt.model, context, attemptOptions) as unknown as AsyncIterable<Event>;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!combinedSignal.aborted && index + 1 < attempts.length && fallbackEligible(message, combinedSignal)) {
					lastError = message;
					const next = attempts[index + 1]!;
					onFallback?.({ from: attempt.label, to: next.label, error: message });
					continue;
				}
				throw error;
			}
			const pendingStart: Event[] = [];
			let sourceError: Event | undefined;
			let sourceDone: Event | undefined;
			let outputStarted = false;
			let sawTerminal = false;
			for await (const event of iterable) {
				if (event.type === "start") {
					if (!outputStarted) pendingStart.push(event);
					continue;
				}
				if (event.type === "error") {
					sourceError = event;
					sawTerminal = true;
					if (!outputStarted) {
						// Drain the rest of the source stream so its lease/proxy slot
						// finishes releasing before the next target acquires a slot.
						continue;
					}
					flush(pendingStart, event);
					terminalPushed = true;
					break;
				}
				if (event.type === "done") {
					flush(pendingStart, event);
					sourceDone = event;
					sawTerminal = true;
					terminalPushed = true;
					break;
				}
				outputStarted = true;
				flush(pendingStart, event);
			}
			if (sourceDone) return;
			if (sourceError) {
				const message = sourceError.error?.errorMessage ?? "provider stream error";
				if (terminalPushed) return;
				const aborted = sourceError.reason === "aborted" || sourceError.error?.stopReason === "aborted" || isCancellationMessage(message);
				const eligible = !aborted && !combinedSignal.aborted && fallbackEligible(message, combinedSignal);
				if (eligible && index + 1 < attempts.length) {
					lastError = message;
					const next = attempts[index + 1]!;
					onFallback?.({ from: attempt.label, to: next.label, error: message });
					continue;
				}
				flush(pendingStart, sourceError);
				terminalPushed = true;
				return;
			}
			if (!sawTerminal) throw new Error(`provider ${attempt.label} stream ended without a completion event`);
		}
		if (!terminalPushed) {
			const error = new Error(lastError || "fallback exhausted without a successful response");
			outer.push(streamErrorEvent(model, error.message) as never);
			terminalPushed = true;
		}
	} catch (error) {
		if (!terminalPushed) {
			const message = deadlineController.signal.aborted
				? "fallback deadline exceeded"
				: externalSignal?.aborted
					? "The operation was aborted"
					: error instanceof Error
						? error.message
						: String(error);
			outer.push(streamErrorEvent(model, message) as never);
		}
	} finally {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		outer.end();
	}
}

async function optionsForAttempt(
	attempt: { target?: FallbackTargetStream; primaryOptions?: SimpleStreamOptions },
	sourceOptions: SimpleStreamOptions | undefined,
	signal: AbortSignal,
	deadline: number | undefined,
): Promise<SimpleStreamOptions> {
	let next: SimpleStreamOptions;
	if (attempt.target) {
		const target = attempt.target;
		const auth = target.resolveAuth
			? await target.resolveAuth()
			: { apiKey: target.apiKey ?? "unused", headers: target.headers };
		next = fallbackOptions(auth, sourceOptions, signal);
	} else {
		next = { ...(attempt.primaryOptions ?? sourceOptions ?? {}), signal };
	}
	const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
	if (remaining !== undefined) {
		if (remaining <= 0) throw deadlineError();
		if (typeof next.timeoutMs === "number" && next.timeoutMs > 0) {
			next = { ...next, timeoutMs: Math.min(next.timeoutMs, remaining) };
		}
	}
	return next;
}

function fallbackOptions(
	auth: { apiKey: string; headers?: Record<string, string> },
	source: SimpleStreamOptions | undefined,
	signal: AbortSignal,
): SimpleStreamOptions {
	const next: Record<string, unknown> = { ...(source ?? {}) };
	delete next.fetch;
	delete next.headers;
	delete next.apiKey;
	next.apiKey = auth.apiKey;
	if (auth.headers) next.headers = { ...auth.headers };
	next.maxRetries = 0;
	next.signal = signal;
	return next as SimpleStreamOptions;
}

/** Only classify transient failures as fallback-worthy; permanent billing/auth/quota never fall back. */
export function fallbackEligible(message: string, signal?: AbortSignal): boolean {
	if (signal?.aborted) return false;
	if (!message) return false;
	if (isCancellationMessage(message)) return false;
	const classification = classifyRateLimit(message);
	if (classification.kind === "quota" || classification.kind === "billing" || classification.kind === "auth") return false;
	if (classification.retryable) return true;
	if (/\b(?:invalid\s+api\s+key|unauthorized|forbidden|authentication|billing|quota|insufficient_quota|payment|credit\s+balance|account\s+(?:is\s+)?(?:suspended|disabled))\b/i.test(message)) {
		return false;
	}
	return /\b(?:429|500|502|503|504|529)\b|overloaded|service\s+unavailable|temporar(?:y|ily)|timed?\s*out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket\s+hang\s+up|network\s+error|fetch\s+failed/i.test(message);
}

export function targetSupportsContext(model: Model<Api>, context: Context): boolean {
	const needsImage = context.messages.some((message) => {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) return false;
		return content.some((item) => item && typeof item === "object" && (item as { type?: unknown }).type === "image");
	});
	if (needsImage && !model.input.includes("image")) return false;
	// Conservative context-window precheck: avoid sending a prompt to a much
	// smaller model when the serialized request already clearly exceeds it.
	let sizeChars = 0;
	try {
		sizeChars = JSON.stringify(context).length;
	} catch {
		sizeChars = 0;
	}
	if (sizeChars > 0 && sizeChars / 4 > model.contextWindow) return false;
	return true;
}

function streamErrorEvent(model: Model<Api>, message: string): Event {
	return {
		type: "error",
		reason: "error",
		error: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "error",
			errorMessage: message,
			timestamp: Date.now(),
		},
	};
}

function isCancellationMessage(message: string): boolean {
	return /queue_canceled|(?:request|stream|operation)\s+(?:was\s+)?(?:cancel(?:l)?ed|aborted)|\bAbortError\b/i.test(message);
}

function deadlineError(): Error {
	const error = new Error("fallback deadline exceeded");
	error.name = "TimeoutError";
	return error;
}

function abortError(): Error {
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}
