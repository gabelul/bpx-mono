/**
 * Same-provider automatic retry for transient pre-output failures.
 *
 * Wraps one provider's streamSimple: a failed attempt is retried on the same
 * model with exponential backoff only while no content was forwarded. Output
 * already streamed is never replayed, and auth/quota/billing/cancellation or
 * local request-limit failures pass through untouched.
 */

import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { isRetryableProviderFailure } from "./provider-errors.js";
import { DEFAULT_BASE_DELAY_MS, DEFAULT_MAX_RETRIES } from "./retry-config.js";

type StreamFn = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream | AsyncIterable<any>;
type Event = any;

const MAX_DELAY_MS = 30_000;

export interface RetryEvent {
	/** 1-based retry number (not the initial attempt). */
	attempt: number;
	maxRetries: number;
	delayMs: number;
	error: string;
}

export interface CreateRetryingStreamInput {
	stream: StreamFn;
	label?: string;
	maxRetries?: number;
	baseDelayMs?: number;
	/** Diagnostics/test hook; never receives credentials. */
	onRetry?: (event: RetryEvent) => void;
	/** Test hook; defaults to an abort-aware timer. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/**
	 * Whether a pre-output failure is retryable on this stream. Defaults to
	 * isRetryableProviderFailure. Queued profiles narrow it to errors the
	 * scheduler cannot see so the two retry owners don't amplify each other.
	 */
	isRetryable?: (message: string, signal?: AbortSignal) => boolean;
}

export function createRetryingStreamSimple(input: CreateRetryingStreamInput): StreamFn {
	const maxRetries = Math.max(0, Math.floor(input.maxRetries ?? DEFAULT_MAX_RETRIES));
	const baseDelayMs = Math.max(0, Math.floor(input.baseDelayMs ?? DEFAULT_BASE_DELAY_MS));
	return (model, context, options) => {
		const outer = createAssistantMessageEventStream();
		void pumpRetry({ ...input, maxRetries, baseDelayMs, model, context, options, outer });
		return outer as AssistantMessageEventStream;
	};
}

type ResolvedRetryInput = Omit<CreateRetryingStreamInput, "maxRetries" | "baseDelayMs"> & {
	maxRetries: number;
	baseDelayMs: number;
};

async function pumpRetry(input: ResolvedRetryInput & {
	model: Model<Api>;
	context: Context;
	options?: SimpleStreamOptions;
	outer: AssistantMessageEventStream;
}): Promise<void> {
	const { stream, label, maxRetries, baseDelayMs, onRetry, model, context, outer } = input;
	const canRetry = input.isRetryable ?? isRetryableProviderFailure;
	const sleep = input.sleep ?? abortableSleep;
	const signal = input.options?.signal;
	let terminalPushed = false;
	const pushError = (message: string, reason: "error" | "aborted" = "error") => {
		if (terminalPushed) return;
		outer.push(streamErrorEvent(model, message, reason) as never);
		terminalPushed = true;
	};
	const pushAllowedWake = () => {
		if (terminalPushed) return;
		pushError("The operation was aborted", "aborted");
	};
	try {
		for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
			if (signal?.aborted) {
				pushAllowedWake();
				return;
			}
			// Adapter/SDK retries stay disabled so this loop owns the attempt count.
			const attemptOptions = { ...(input.options ?? {}), maxRetries: 0 } as SimpleStreamOptions;
			let iterable: AsyncIterable<Event>;
			try {
				iterable = stream(model, context, attemptOptions) as unknown as AsyncIterable<Event>;
			} catch (error) {
				const message = errorMessage(error);
				if (signal?.aborted) {
					pushAllowedWake();
					return;
				}
				const retry = canRetry(message, signal);
				if (retry && attempt < maxRetries) {
					const delayMs = retryDelayMs(baseDelayMs, attempt);
					onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, error: message });
					if (!(await waitBeforeRetry(sleep, delayMs, signal))) {
						pushAllowedWake();
						return;
					}
					continue;
				}
				pushError(message);
				return;
			}

			const pendingStart: Event[] = [];
			let sourceError: Event | undefined;
			let outputStarted = false;
			let thrown: unknown;
			const flushStart = () => {
				while (pendingStart.length > 0) outer.push(pendingStart.shift()! as never);
			};
			try {
				for await (const event of iterable) {
					if (sourceError) continue; // Drain a pre-output failure so its slot/lease releases.
					if (event.type === "start") {
						if (!outputStarted) pendingStart.push(event);
						continue;
					}
					if (event.type === "error") {
						sourceError = event;
						if (!outputStarted) continue;
						flushStart();
						outer.push(event as never);
						terminalPushed = true;
						return;
					}
					if (event.type === "done") {
						flushStart();
						outer.push(event as never);
						terminalPushed = true;
						return;
					}
					outputStarted = true;
					flushStart();
					outer.push(event as never);
				}
			} catch (error) {
				thrown = error;
			}
			if (terminalPushed) return;
			if (signal?.aborted) {
				pushAllowedWake();
				return;
			}

			const message = sourceError
				? sourceError.error?.errorMessage ?? "provider stream error"
				: thrown !== undefined
					? errorMessage(thrown)
					: `provider ${label ?? model.id} stream ended without a completion event`;
			if (outputStarted) {
				if (sourceError) {
					outer.push(sourceError as never);
					terminalPushed = true;
				} else {
					pushError(message);
				}
				return;
			}
			const aborted = sourceError?.reason === "aborted" || sourceError?.error?.stopReason === "aborted";
			const retry = !aborted && canRetry(message, signal);
			if (retry && attempt < maxRetries) {
				const delayMs = retryDelayMs(baseDelayMs, attempt);
				onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, error: message });
				if (!(await waitBeforeRetry(sleep, delayMs, signal))) {
					pushAllowedWake();
					return;
				}
				continue;
			}
			if (sourceError) {
				flushStart();
				outer.push(sourceError as never);
				terminalPushed = true;
			} else {
				pushError(message);
			}
			return;
		}
	} catch (error) {
		pushError(errorMessage(error));
	} finally {
		if (!terminalPushed && signal?.aborted) pushAllowedWake();
		outer.end();
	}
}

function retryDelayMs(baseDelayMs: number, attempt: number): number {
	const raw = Math.min(baseDelayMs * 2 ** attempt, MAX_DELAY_MS);
	// Slight downward jitter keeps parallel sessions from stampeding together.
	return Math.round(raw * (1 - Math.random() * 0.25));
}

async function waitBeforeRetry(
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
	delayMs: number,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	try {
		await sleep(delayMs, signal);
		return !signal?.aborted;
	} catch {
		return false;
	}
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError());
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, Math.max(0, ms));
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function abortError(): Error {
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}

function streamErrorEvent(model: Model<Api>, message: string, reason: "error" | "aborted"): Event {
	return {
		type: "error",
		reason,
		error: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: reason,
			errorMessage: message,
			timestamp: Date.now(),
		},
	};
}
