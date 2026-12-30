import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Api, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { registerApiProvider, resetApiProviders } from "@earendil-works/pi-ai/compat";
import { createRetryingStreamSimple } from "../src/retry.js";
import { normalizeRetryConfig, resolveEndpointRetryConfig } from "../src/retry-config.js";
import { isRetryableProviderFailure, isTransientProviderFailure, isCancellationMessage, isRetryableInStreamProviderError } from "../src/provider-errors.js";
import { registerProviderStreamSimple, resetProviderStreamDispatchForTests, unregisterProviderStreamSimple } from "../src/provider-stream-dispatch.js";
import { parseManagedConfig } from "../src/config.js";
import { endpointDraftFromProfile, profileFromEndpointDraft } from "../src/endpoint-manager.js";
import { registerGeneratedProviders } from "../src/command.js";
import { startMockUpstream, sleep as realSleep, type MockUpstream } from "./helpers/mock-upstream.js";
import type { EndpointProfile, ManagedConfig, ModelsConfig } from "../src/types.js";

const dirs: string[] = [];
const mocks: MockUpstream[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	resetProviderStreamDispatchForTests();
});

function modelFor(provider: string, id: string, baseUrl = "https://example.test/v1"): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	} as unknown as Model<Api>;
}

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

function startEvent(provider = "p", id = "m") {
	return { type: "start", partial: { role: "assistant", provider, model: id } };
}
function deltaEvent(text: string) {
	return { type: "text_delta", contentIndex: 0, delta: text };
}
function doneEvent(provider = "p", id = "m", text = "ok") {
	return { type: "done", reason: "stop", message: { role: "assistant", provider, model: id, content: [{ type: "text", text }] } };
}
function errorEvent(message: string, reason = "error") {
	return {
		type: "error",
		reason,
		error: { role: "assistant", content: [], stopReason: reason, errorMessage: message },
	};
}

function failingThenSuccess(message: string) {
	let calls = 0;
	const stream = () => {
		const call = calls++;
		if (call === 0) {
			return (async function* () {
				yield startEvent();
				yield errorEvent(message);
			})();
		}
		return (async function* () {
			yield startEvent();
			yield deltaEvent("ok");
			yield doneEvent();
		})();
	};
	return { stream, calls: () => calls };
}

async function collect(stream: AsyncIterable<any>) {
	const events: any[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

describe("provider failure classification", () => {
	it("treats connection errors and explicit timeouts as retryable", () => {
		expect(isRetryableProviderFailure("Connection error.: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()")).toBe(true);
		expect(isRetryableProviderFailure("Request timed out.: The operation was aborted. (20)")).toBe(true);
		expect(isRetryableProviderFailure("socket hang up")).toBe(true);
		expect(isRetryableProviderFailure("fetch failed: ECONNREFUSED")).toBe(true);
		expect(isRetryableProviderFailure("503 service unavailable")).toBe(true);
	});

	it("does not treat cancellation or permanent failures as same-provider retryable, but retries transient 429 rate limits", () => {
		expect(isCancellationMessage("The operation was aborted")).toBe(true);
		expect(isCancellationMessage("Request timed out.: The operation was aborted. (20)")).toBe(false);
		expect(isRetryableProviderFailure("The operation was aborted")).toBe(false);
		expect(isRetryableProviderFailure("Request cancelled")).toBe(false);
		expect(isRetryableProviderFailure("401 invalid api key")).toBe(false);
		expect(isRetryableProviderFailure("monthly quota reached")).toBe(false);
		expect(isRetryableProviderFailure("billing problem")).toBe(false);
		expect(isRetryableProviderFailure("context_length_exceeded")).toBe(false);
		expect(isRetryableProviderFailure("bpx-endpoints request limit exceeded (request_too_large): 2 MB exceeds 1 MB cap")).toBe(false);
		expect(isRetryableProviderFailure("429 stream is busy with another request")).toBe(true);
		expect(isRetryableProviderFailure("429 service unavailable")).toBe(false);
		expect(isRetryableProviderFailure("401 connection error")).toBe(false);
		expect(isRetryableProviderFailure("400 connection error")).toBe(false);
		expect(isRetryableProviderFailure("413 request timed out")).toBe(false);
		expect(isRetryableProviderFailure("429 Rate limit exceeded. Retry shortly.")).toBe(true);
		expect(isRetryableProviderFailure("429 Tokens per minute exceeded. Retry shortly.")).toBe(true);
		expect(
			isRetryableProviderFailure(
				'429: {"message":"Too many requests. Please try again later.","type":"bad_response_status_code","param":"","code":"bad_response_status_code"}',
			),
		).toBe(true);
		expect(isRetryableProviderFailure("429 {\"error\":{\"message\":\"Monthly quota exceeded\",\"code\":\"insufficient_quota\"}}")).toBe(false);
	});

	it("recognizes OpenScale's agent-slot busy message as same-provider retryable and fallback-eligible", () => {
		const message = "429 Every agent your Lite plan runs at once is busy, extra agent slots included. Retry shortly, or run more at once on a bigger plan: https://app.openscale.so/app/unlimited";
		expect(isRetryableProviderFailure(message)).toBe(true);
		expect(isTransientProviderFailure(message)).toBe(true);
		expect(isRetryableProviderFailure("Every agent your Lite plan runs at once is busy")).toBe(true);
		expect(isRetryableProviderFailure("Every agent on your plan is busy")).toBe(true);
	});

	it("recognizes a model-at-capacity message as same-provider retryable and fallback-eligible", () => {
		const message = "The model is temporarily at capacity. Retry after the Retry-After interval with backoff.";
		expect(isRetryableProviderFailure(message)).toBe(true);
		expect(isTransientProviderFailure(message)).toBe(true);
	});

	it("recognizes an interrupted response message as same-provider retryable and fallback-eligible", () => {
		const message = "Sorry, the response was interrupted. Please retry.";
		expect(isRetryableProviderFailure(message)).toBe(true);
		expect(isTransientProviderFailure(message)).toBe(true);
		expect(isRetryableInStreamProviderError(message)).toBe(true);
		expect(isRetryableInStreamProviderError("Monthly quota reached. The response was interrupted.")).toBe(false);
	});

	it("rejects unrelated retry-shortly, plan-upgrade and permanent mixed errors", () => {
		const notRetryable = [
			"Extra agent slots are available on a bigger plan",
			"Monthly quota reached. Every agent is busy.",
			"403 stream is busy",
			"context_length_exceeded: stream is busy",
		];
		for (const message of notRetryable) {
			expect(isRetryableProviderFailure(message), message).toBe(false);
		}
		const notFallback = [
			"Extra agent slots are available on a bigger plan",
			"Monthly quota reached. Every agent is busy.",
			"403 stream is busy",
			"context_length_exceeded: stream is busy",
		];
		for (const message of notFallback) {
			expect(isTransientProviderFailure(message), message).toBe(false);
		}
	});

	it("keeps 429s fallback-eligible and ignores aborted caller signals", () => {
		expect(isTransientProviderFailure("429 stream is busy with another request")).toBe(true);
		expect(isTransientProviderFailure("Connection error.: ECONNRESET")).toBe(true);
		expect(isTransientProviderFailure("401 connection error")).toBe(false);
		expect(isTransientProviderFailure("400 connection error")).toBe(false);
		const controller = new AbortController();
		controller.abort();
		expect(isTransientProviderFailure("ECONNRESET", controller.signal)).toBe(false);
		expect(isRetryableProviderFailure("ECONNRESET", controller.signal)).toBe(false);
	});
});

describe("same-provider retry wrapper", () => {
	it("retries an ECONNRESET error event and forwards only the winning start", async () => {
		const { stream, calls } = failingThenSuccess("Connection error.: ECONNRESET: The socket connection was closed unexpectedly.");
		const delays: number[] = [];
		const retries: any[] = [];
		const wrapped = createRetryingStreamSimple({
			stream,
			maxRetries: 2,
			baseDelayMs: 100,
			onRetry: (event) => retries.push(event),
			sleep: async (ms) => { delays.push(ms); },
		});
		const events = await collect(wrapped(modelFor("p", "m"), context) as never);
		expect(calls()).toBe(2);
		expect(events.map((event) => event.type)).toEqual(["start", "text_delta", "done"]);
		expect(events[1].delta).toBe("ok");
		expect(delays).toHaveLength(1);
		expect(delays[0]).toBeGreaterThan(0);
		expect(delays[0]).toBeLessThanOrEqual(100);
		expect(retries[0]).toMatchObject({ attempt: 1, maxRetries: 2 });
		expect(retries[0].error).toContain("ECONNRESET");
	});

	it("retries a timed-out provider error whose text says operation was aborted", async () => {
		const { stream, calls } = failingThenSuccess("Request timed out.: The operation was aborted. (20)");
		const wrapped = createRetryingStreamSimple({ stream, maxRetries: 1, baseDelayMs: 0, sleep: async () => undefined });
		const events = await collect(wrapped(modelFor("p", "m"), context) as never);
		expect(calls()).toBe(2);
		expect(events.at(-1)?.type).toBe("done");
	});

	it("retries a transient 429 rate-limit response under the same-provider budget", async () => {
		const { stream, calls } = failingThenSuccess(
			'429: {"message":"Too many requests. Please try again later.","type":"bad_response_status_code","param":"","code":"bad_response_status_code"}',
		);
		const wrapped = createRetryingStreamSimple({ stream, maxRetries: 2, baseDelayMs: 0, sleep: async () => undefined });
		const events = await collect(wrapped(modelFor("p", "m"), context) as never);
		expect(calls()).toBe(2);
		expect(events.at(-1)?.type).toBe("done");
	});

	it("retries OpenScale's agent-slot busy message after a backoff delay", async () => {
		const { stream, calls } = failingThenSuccess("Every agent your Lite plan runs at once is busy, extra agent slots included. Retry shortly, or run more at once on a bigger plan: https://app.openscale.so/app/unlimited");
		const delays: number[] = [];
		const wrapped = createRetryingStreamSimple({
			stream,
			maxRetries: 1,
			baseDelayMs: 50,
			sleep: async (ms) => { delays.push(ms); },
		});
		const events = await collect(wrapped(modelFor("p", "m"), context) as never);
		expect(calls()).toBe(2);
		expect(delays).toHaveLength(1);
		expect(delays[0]).toBeGreaterThan(0);
		expect(delays[0]).toBeLessThanOrEqual(50);
		expect(events.at(-1)?.type).toBe("done");
	});

	it("drains the failed stream before starting the retry", async () => {
		let drained = false;
		let targetStartedBeforeDrain = false;
		let calls = 0;
		const stream = () => {
			const call = calls++;
			if (call === 0) {
				return (async function* () {
					yield startEvent();
					yield errorEvent("ECONNRESET");
					await realSleep(20);
					drained = true;
				})();
			}
			if (!drained) targetStartedBeforeDrain = true;
			return (async function* () {
				yield startEvent();
				yield doneEvent();
			})();
		};
		const wrapped = createRetryingStreamSimple({ stream, maxRetries: 1, baseDelayMs: 0, sleep: async () => undefined });
		const events = await collect(wrapped(modelFor("p", "m"), context) as never);
		expect(events.at(-1)?.type).toBe("done");
		expect(drained).toBe(true);
		expect(targetStartedBeforeDrain).toBe(false);
	});

	it("stops at maxRetries and forwards the final original error", async () => {
		const messages = ["ECONNRESET", "502 bad gateway", "ETIMEDOUT final"];
		let calls = 0;
		const stream = () => (async function* () {
			yield startEvent();
			yield errorEvent(messages[calls++] ?? "too many calls");
		})();
		const retries: any[] = [];
		const wrapped = createRetryingStreamSimple({
			stream,
			maxRetries: 2,
			baseDelayMs: 0,
			sleep: async () => undefined,
			onRetry: (event) => retries.push(event),
		});
		const events = await collect(wrapped(modelFor("p", "m"), context) as never);
		expect(calls).toBe(3);
		expect(retries.map((event) => event.attempt)).toEqual([1, 2]);
		expect(events.at(-1)?.type).toBe("error");
		expect(events.at(-1)?.error.errorMessage).toBe("ETIMEDOUT final");
	});

	it("does not retry once content was forwarded", async () => {
		let calls = 0;
		const stream = () => {
			calls += 1;
			return (async function* () {
				yield startEvent();
				yield deltaEvent("partial");
				yield errorEvent("ECONNRESET");
			})();
		};
		const retries: any[] = [];
		const wrapped = createRetryingStreamSimple({
			stream,
			maxRetries: 3,
			baseDelayMs: 0,
			sleep: async () => undefined,
			onRetry: (event) => retries.push(event),
		});
		const events = await collect(wrapped(modelFor("p", "m"), context) as never);
		expect(calls).toBe(1);
		expect(retries).toHaveLength(0);
		expect(events.map((event) => event.type)).toEqual(["start", "text_delta", "error"]);
		expect(events[1].delta).toBe("partial");
	});

	it("does not retry permanent failures or caller cancellation", async () => {
		const messages = [
			"401 invalid api key",
			"monthly quota reached",
			"billing problem",
			"context_length_exceeded",
			"bpx-endpoints request limit exceeded (request_too_large): 2 MB exceeds 1 MB cap",
			"The operation was aborted",
			"Request cancelled",
			"429 service unavailable",
		];
		for (const message of messages) {
			let calls = 0;
			const stream = () => {
				calls += 1;
				return (async function* () {
					yield startEvent();
					yield errorEvent(message);
				})();
			};
			const wrapped = createRetryingStreamSimple({ stream, maxRetries: 3, baseDelayMs: 0, sleep: async () => undefined });
			const events = await collect(wrapped(modelFor("p", "m"), context) as never);
			expect(calls, message).toBe(1);
			expect(events.at(-1)?.error.errorMessage, message).toBe(message);
		}
	});

	it("aborts during backoff and never starts another attempt", async () => {
		const controller = new AbortController();
		const { stream, calls } = failingThenSuccess("ECONNRESET");
		const wrapped = createRetryingStreamSimple({
			stream,
			maxRetries: 3,
			baseDelayMs: 1_000,
			onRetry: () => controller.abort(),
			sleep: (ms, signal) => new Promise((resolve, reject) => {
				if (signal?.aborted) return reject(new Error("aborted"));
				const timer = setTimeout(resolve, ms);
				signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
			}),
		});
		const events = await collect(wrapped(modelFor("p", "m"), context, { signal: controller.signal } as SimpleStreamOptions) as never);
		expect(calls()).toBe(1);
		const last = events.at(-1);
		expect(last?.type).toBe("error");
		expect(last?.reason).toBe("aborted");
		expect(last?.error.errorMessage).toBe("The operation was aborted");
	});

	it("retries synchronous and iterator throws as well as terminal-less streams", async () => {
		let syncCalls = 0;
		const syncStream = () => {
			const call = syncCalls++;
			if (call === 0) throw new Error("Connection error.: ECONNRESET");
			return (async function* () { yield startEvent(); yield doneEvent(); })();
		};
		const syncEvents = await collect(createRetryingStreamSimple({ stream: syncStream, maxRetries: 1, baseDelayMs: 0, sleep: async () => undefined })(modelFor("p", "m"), context) as never);
		expect(syncCalls).toBe(2);
		expect(syncEvents.at(-1)?.type).toBe("done");

		let iterCalls = 0;
		const iterStream = () => {
			const call = iterCalls++;
			if (call === 0) return (async function* () { yield startEvent(); throw new Error("socket hang up"); })();
			return (async function* () { yield startEvent(); yield doneEvent(); })();
		};
		const iterEvents = await collect(createRetryingStreamSimple({ stream: iterStream, maxRetries: 1, baseDelayMs: 0, sleep: async () => undefined })(modelFor("p", "m"), context) as never);
		expect(iterCalls).toBe(2);
		expect(iterEvents.at(-1)?.type).toBe("done");

		let endCalls = 0;
		const endStream = () => {
			const call = endCalls++;
			if (call === 0) return (async function* () { yield startEvent(); })();
			return (async function* () { yield startEvent(); yield doneEvent(); })();
		};
		const endEvents = await collect(createRetryingStreamSimple({ stream: endStream, maxRetries: 1, baseDelayMs: 0, sleep: async () => undefined })(modelFor("p", "m"), context) as never);
		expect(endCalls).toBe(2);
		expect(endEvents.at(-1)?.type).toBe("done");
	});

	it("sets adapter maxRetries to 0 so the wrapper owns the attempt count", async () => {
		const seen: Array<number | undefined> = [];
		const stream = (_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
			seen.push(options?.maxRetries);
			return (async function* () { yield startEvent(); yield doneEvent(); })();
		};
		const wrapped = createRetryingStreamSimple({ stream: stream as never, maxRetries: 0 });
		await collect(wrapped(modelFor("p", "m"), context, { maxRetries: 4 } as SimpleStreamOptions) as never);
		expect(seen).toEqual([0]);
	});
});

describe("retry config", () => {
	it("defaults to enabled with two retries and a 1s base delay", () => {
		expect(resolveEndpointRetryConfig(undefined)).toEqual({ enabled: true, maxRetries: 2, baseDelayMs: 1_000 });
	});

	it("normalizes, validates and round-trips through the profile draft", () => {
		expect(normalizeRetryConfig({}, "p")).toEqual({ enabled: true, maxRetries: 2, baseDelayMs: 1_000 });
		expect(() => normalizeRetryConfig({ maxRetries: -1 }, "p")).toThrow(/retry\.maxRetries/);
		expect(() => normalizeRetryConfig({ maxRetries: 11 }, "p")).toThrow(/retry\.maxRetries/);
		expect(() => normalizeRetryConfig({ baseDelayMs: 60_001 }, "p")).toThrow(/retry\.baseDelayMs/);
		expect(() => normalizeRetryConfig({ enabled: "yes" }, "p")).toThrow(/retry\.enabled/);

		const parsed = parseManagedConfig({
			version: 1,
			profiles: {
				p: {
					id: "p",
					name: "P",
					api: "openai-completions",
					baseUrl: "https://example.test/v1",
					retry: { enabled: false, maxRetries: 4, baseDelayMs: 250 },
				},
			},
		});
		expect(parsed.profiles.p?.retry).toEqual({ enabled: false, maxRetries: 4, baseDelayMs: 250 });

		const profile: EndpointProfile = parsed.profiles.p!;
		const draft = endpointDraftFromProfile(profile);
		expect(draft.retry).toEqual({ enabled: false, maxRetries: 4, baseDelayMs: 250 });
		expect(profileFromEndpointDraft(draft).retry).toEqual({ enabled: false, maxRetries: 4, baseDelayMs: 250 });
	});
});

describe("provider stream dispatcher", () => {
	it("routes by model.provider and delegates unmatched providers to the prior api provider", () => {
		const calls: string[] = [];
		const prior = () => { calls.push("prior"); return { tag: "prior" } as never; };
		registerApiProvider({ api: "bpx-test-api", stream: prior, streamSimple: prior } as never, "bpx-test");
		const handlerA = () => { calls.push("a"); return { tag: "a" } as never; };
		const handlerB = () => { calls.push("b"); return { tag: "b" } as never; };
		const dispatcherA = registerProviderStreamSimple("provider-a", "bpx-test-api", handlerA as never);
		const dispatcherB = registerProviderStreamSimple("provider-b", "bpx-test-api", handlerB as never);
		expect(dispatcherA).toBe(dispatcherB);
		const model = (provider: string) => ({ ...modelFor(provider, "m"), api: "bpx-test-api" }) as Model<Api>;
		expect(dispatcherA(model("provider-a"), context)).toEqual({ tag: "a" });
		expect(dispatcherB(model("provider-b"), context)).toEqual({ tag: "b" });
		expect(dispatcherA(model("unmanaged"), context)).toEqual({ tag: "prior" });
		unregisterProviderStreamSimple("provider-a");
		expect(dispatcherA(model("provider-a"), context)).toEqual({ tag: "prior" });
		resetProviderStreamDispatchForTests();
		resetApiProviders();
	});
});

describe("retry registration integration", () => {
	it("retries a dropped upstream connection on an unqueued managed endpoint", async () => {
		let requests = 0;
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				requests += 1;
				if (requests === 1) {
					ctx.req.socket.destroy();
					return;
				}
				const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
					`data: ${JSON.stringify({ id: "chatcmpl-retry", object: "chat.completion.chunk", created: 1, model: "test-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				await ctx.streamChunks([chunk({ role: "assistant", content: "ok" }), chunk({}, "stop"), "data: [DONE]\n\n"], 0, {
					"content-type": "text/event-stream; charset=utf-8",
				});
			},
		});
		mocks.push(upstream);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-retry-"));
		dirs.push(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
		const profile: EndpointProfile = {
			id: "retry-mock",
			enabled: true,
			name: "Retry Mock",
			api: "openai-completions",
			baseUrl: upstream.baseUrl,
			apiKey: "sk-retry-secret",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: ["test-model"] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			retry: { maxRetries: 2, baseDelayMs: 1 },
		};
		const managed: ManagedConfig = { version: 1, profiles: { [profile.id]: profile } };
		const model = {
			id: "test-model",
			name: "test-model",
			api: "openai-completions",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		};
		const generated: ModelsConfig = {
			providers: {
				"retry-mock": { name: "Retry Mock", api: "openai-completions", baseUrl: upstream.baseUrl, apiKey: "sk-retry-secret", models: [model] },
			},
		};
		writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed));
		writeFileSync(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify(generated));
		const registered = new Map<string, any>();
		const fakePi = {
			registerProvider: (id: string, config: unknown) => registered.set(id, config),
			unregisterProvider: (id: string) => registered.delete(id),
		};
		await registerGeneratedProviders(fakePi as never);
		const config = registered.get("retry-mock");
		expect(config?.streamSimple).toBeTypeOf("function");
		const events: any[] = [];
		for await (const event of config.streamSimple(modelFor("retry-mock", "test-model", upstream.baseUrl), context, { apiKey: "sk-retry-secret" } as SimpleStreamOptions)) {
			events.push(event);
		}
		expect(upstream.stats.totalRequests).toBe(2);
		expect(events.some((event) => event.type === "text_delta" && event.delta === "ok")).toBe(true);
		expect(events.at(-1)?.type).toBe("done");
	}, 20_000);

	it("keeps per-provider handlers on a shared api and leaves unmanaged providers on the built-in adapter", async () => {
		let firstDrops = true;
		const upstreamA = await startMockUpstream({
			handler: async (ctx) => {
				if (firstDrops) {
					firstDrops = false;
					ctx.req.socket.destroy();
					return;
				}
				const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
					`data: ${JSON.stringify({ id: "chatcmpl-a", object: "chat.completion.chunk", created: 1, model: "model-a", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				await ctx.streamChunks([chunk({ role: "assistant", content: "from-a" }), chunk({}, "stop"), "data: [DONE]\n\n"], 0, {
					"content-type": "text/event-stream; charset=utf-8",
				});
			},
		});
		const upstreamB = await startMockUpstream({
			handler: async (ctx) => {
				const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
					`data: ${JSON.stringify({ id: "chatcmpl-b", object: "chat.completion.chunk", created: 1, model: "model-b", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				await ctx.streamChunks([chunk({ role: "assistant", content: "from-b" }), chunk({}, "stop"), "data: [DONE]\n\n"], 0, {
					"content-type": "text/event-stream; charset=utf-8",
				});
			},
		});
		mocks.push(upstreamA, upstreamB);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-retry-multi-"));
		dirs.push(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
		const base = (id: string, baseUrl: string): EndpointProfile => ({
			id,
			enabled: true,
			name: id,
			api: "openai-completions",
			baseUrl,
			apiKey: "sk-test",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: [`${id}-model`] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			retry: { maxRetries: 1, baseDelayMs: 1 },
		});
		const profileA = base("alpha", upstreamA.baseUrl);
		const profileB = base("beta", upstreamB.baseUrl);
		const modelConfig = (id: string) => ({
			id,
			name: id,
			api: "openai-completions",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		});
		const generated: ModelsConfig = {
			providers: {
				alpha: { name: "alpha", api: "openai-completions", baseUrl: upstreamA.baseUrl, apiKey: "sk-test", models: [modelConfig("alpha-model")] },
				beta: { name: "beta", api: "openai-completions", baseUrl: upstreamB.baseUrl, apiKey: "sk-test", models: [modelConfig("beta-model")] },
			},
		};
		const managed: ManagedConfig = { version: 1, profiles: { alpha: profileA, beta: profileB } };
		writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed));
		writeFileSync(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify(generated));
		const registered = new Map<string, any>();
		const fakePi = {
			registerProvider: (id: string, config: unknown) => registered.set(id, config),
			unregisterProvider: (id: string) => registered.delete(id),
		};
		await registerGeneratedProviders(fakePi as never);
		const configA = registered.get("alpha");
		const configB = registered.get("beta");
		expect(configA?.streamSimple).toBe(configB?.streamSimple);
		const aEvents = await collect(configA.streamSimple(modelFor("alpha", "alpha-model", upstreamA.baseUrl), context, { apiKey: "sk-test" } as SimpleStreamOptions));
		expect(upstreamA.stats.totalRequests).toBe(2);
		expect(aEvents.some((event) => event.type === "text_delta" && event.delta === "from-a")).toBe(true);
		const bEvents = await collect(configB.streamSimple(modelFor("beta", "beta-model", upstreamB.baseUrl), context, { apiKey: "sk-test" } as SimpleStreamOptions));
		expect(upstreamB.stats.totalRequests).toBe(1);
		expect(bEvents.some((event) => event.type === "text_delta" && event.delta === "from-b")).toBe(true);
		// An unmanaged provider sharing the API string falls through to the built-in adapter.
		const unmanagedEvents = await collect(configB.streamSimple(modelFor("unmanaged", "other-model", upstreamB.baseUrl), context, { apiKey: "sk-test" } as SimpleStreamOptions));
		expect(upstreamB.stats.totalRequests).toBe(2);
		expect(unmanagedEvents.some((event) => event.type === "text_delta" && event.delta === "from-b")).toBe(true);
	}, 20_000);

	it("removes a stale retry handler when an endpoint re-registers with retry disabled", async () => {
		let alphaRequests = 0;
		const upstreamA = await startMockUpstream({
			handler: async (ctx) => {
				alphaRequests += 1;
				if (alphaRequests === 1 || alphaRequests === 3) {
					ctx.req.socket.destroy();
					return;
				}
				const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
					`data: ${JSON.stringify({ id: "chatcmpl-a", object: "chat.completion.chunk", created: 1, model: "alpha-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				await ctx.streamChunks([chunk({ role: "assistant", content: "from-a" }), chunk({}, "stop"), "data: [DONE]\n\n"], 0, {
					"content-type": "text/event-stream; charset=utf-8",
				});
			},
		});
		let betaRequests = 0;
		const upstreamB = await startMockUpstream({
			handler: async (ctx) => {
				betaRequests += 1;
				if (betaRequests === 2) {
					ctx.req.socket.destroy();
					return;
				}
				const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
					`data: ${JSON.stringify({ id: "chatcmpl-b", object: "chat.completion.chunk", created: 1, model: "beta-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				await ctx.streamChunks([chunk({ role: "assistant", content: "from-b" }), chunk({}, "stop"), "data: [DONE]\n\n"], 0, {
					"content-type": "text/event-stream; charset=utf-8",
				});
			},
		});
		mocks.push(upstreamA, upstreamB);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-retry-stale-"));
		dirs.push(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
		const base = (id: string, baseUrl: string): EndpointProfile => ({
			id,
			enabled: true,
			name: id,
			api: "openai-completions",
			baseUrl,
			apiKey: "sk-test",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: [`${id}-model`] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			retry: { maxRetries: 1, baseDelayMs: 1 },
		});
		const profileA = base("alpha", upstreamA.baseUrl);
		const profileB = base("beta", upstreamB.baseUrl);
		const model = (id: string) => ({
			id,
			name: id,
			api: "openai-completions",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		});
		const generated: ModelsConfig = {
			providers: {
				alpha: { name: "alpha", api: "openai-completions", baseUrl: upstreamA.baseUrl, apiKey: "sk-test", models: [model("alpha-model")] },
				beta: { name: "beta", api: "openai-completions", baseUrl: upstreamB.baseUrl, apiKey: "sk-test", models: [model("beta-model")] },
			},
		};
		const managed: ManagedConfig = { version: 1, profiles: { alpha: profileA, beta: profileB } };
		writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed));
		writeFileSync(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify(generated));
		const registered = new Map<string, any>();
		const fakePi = {
			registerProvider: (id: string, config: unknown) => registered.set(id, config),
			unregisterProvider: (id: string) => registered.delete(id),
		};
		await registerGeneratedProviders(fakePi as never);
		const oldDispatcher = registered.get("alpha")?.streamSimple;
		const dispatcherB = registered.get("beta")?.streamSimple;
		expect(oldDispatcher).toBeTypeOf("function");
		expect(oldDispatcher).toBe(dispatcherB);

		const alphaFirst = await collect(oldDispatcher(modelFor("alpha", "alpha-model", upstreamA.baseUrl), context, { apiKey: "sk-test" } as SimpleStreamOptions));
		expect(upstreamA.stats.totalRequests).toBe(2);
		expect(alphaFirst.some((event) => event.type === "text_delta" && event.delta === "from-a")).toBe(true);
		const betaFirst = await collect(oldDispatcher(modelFor("beta", "beta-model", upstreamB.baseUrl), context, { apiKey: "sk-test" } as SimpleStreamOptions));
		expect(upstreamB.stats.totalRequests).toBe(1);
		expect(betaFirst.some((event) => event.type === "text_delta" && event.delta === "from-b")).toBe(true);

		// Re-register alpha without retry while beta on the same API stays enabled.
		profileA.retry = { enabled: false };
		writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed));
		await registerGeneratedProviders(fakePi as never);
		expect(registered.get("alpha")?.streamSimple).toBeUndefined();
		expect(registered.get("beta")?.streamSimple).toBe(oldDispatcher);

		// The previously returned dispatcher must no longer route alpha to a retry handler.
		const alphaSecond = await collect(oldDispatcher(modelFor("alpha", "alpha-model", upstreamA.baseUrl), context, { apiKey: "sk-test" } as SimpleStreamOptions));
		expect(upstreamA.stats.totalRequests).toBe(3);
		expect(alphaSecond.at(-1)?.type).toBe("error");
		// Beta's handler is still live through the shared dispatcher and retries a dropped socket.
		const betaSecond = await collect(oldDispatcher(modelFor("beta", "beta-model", upstreamB.baseUrl), context, { apiKey: "sk-test" } as SimpleStreamOptions));
		expect(upstreamB.stats.totalRequests).toBe(3);
		expect(betaSecond.some((event) => event.type === "text_delta" && event.delta === "from-b")).toBe(true);
		expect(betaSecond.at(-1)?.type).toBe("done");
	}, 20_000);

	it("does not wrap a generated provider that has no managed profile", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-retry-custom-"));
		dirs.push(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
		const profile: EndpointProfile = {
			id: "managed",
			enabled: true,
			name: "managed",
			api: "openai-completions",
			baseUrl: "https://managed.example.test/v1",
			apiKey: "sk-test",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: ["managed-model"] },
			modelPolicy: { mode: "includeAll", exclude: [] },
		};
		const model = (id: string) => ({
			id,
			name: id,
			api: "openai-completions",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		});
		const managed: ManagedConfig = { version: 1, profiles: { managed: profile } };
		const generated: ModelsConfig = {
			providers: {
				managed: { name: "managed", api: "openai-completions", baseUrl: "https://managed.example.test/v1", apiKey: "sk-test", models: [model("managed-model")] },
				"custom-unmanaged": { name: "custom", api: "openai-completions", baseUrl: "https://custom.example.test/v1", apiKey: "sk-custom", models: [model("custom-model")] },
			},
		};
		writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed));
		writeFileSync(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify(generated));
		const registered = new Map<string, any>();
		const fakePi = {
			registerProvider: (id: string, config: unknown) => registered.set(id, config),
			unregisterProvider: (id: string) => registered.delete(id),
		};
		await registerGeneratedProviders(fakePi as never);
		expect(registered.get("managed")?.streamSimple).toBeTypeOf("function");
		expect(registered.get("custom-unmanaged")).toBeDefined();
		expect(registered.get("custom-unmanaged")?.streamSimple).toBeUndefined();
	}, 20_000);
});
