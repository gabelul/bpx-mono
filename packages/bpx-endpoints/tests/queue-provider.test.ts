import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Api, AssistantMessageEvent, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { normalizeQueueConfig } from "../src/queue-config.js";
import { attachQueueToProvider } from "../src/queue-runtime.js";
import { stopDaemonForTests } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import type { EndpointProfile, ProviderConfig } from "../src/types.js";
import { sleep, startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const dirs: string[] = [];
const mocks: MockUpstream[] = [];

afterEach(async () => {
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "bpx-queue-provider-"));
	dirs.push(dir);
	return dir;
}

function profileFor(id: string, baseUrl: string, api: string, maxConcurrent = 1): EndpointProfile {
	return {
		id,
		enabled: true,
		name: id,
		api,
		baseUrl,
		apiKey: "unused",
		discovery: { mode: "manual", modelsPath: "/models", modelIds: ["test-model"] },
		modelPolicy: { mode: "includeAll", exclude: [] },
		queue: normalizeQueueConfig({ enabled: true, maxConcurrent, maxQueueSize: 16, queueTimeoutMs: 10_000, retryOnBusy: true, maxRetries: 0, retryDelayMs: 50 }, id),
	};
}

function providerFor(baseUrl: string, api: string): ProviderConfig {
	return {
		name: "mock",
		baseUrl,
		apiKey: "unused",
		api,
		models: [
			{
				id: "test-model",
				name: "test-model",
				api,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 1024,
			},
		],
	};
}

function modelFor(api: Api, baseUrl: string): Model<Api> {
	return {
		id: "test-model",
		name: "test-model",
		api,
		provider: "mock",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	} as unknown as Model<Api>;
}

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };

function openAiSseChunks(): string[] {
	const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "test-model",
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`;
	return [chunk({ role: "assistant", content: "Hello" }), chunk({ content: " world" }), chunk({}, "stop"), "data: [DONE]\n\n"];
}

describe("queued provider streamSimple integration", () => {
	it("routes pi-ai openai-completions streaming through the scheduler and keeps the slot until the stream ends", async () => {
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				await ctx.streamChunks(openAiSseChunks(), 80, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const profile = profileFor("baudwell", upstream.baseUrl, "openai-completions", 1);
		const attached = await attachQueueToProvider({
			providerId: "baudwell",
			profile,
			providerConfig: providerFor(upstream.baseUrl, "openai-completions"),
			paths: getSchedulerPaths(agentDir),
		});
		expect(attached.queued).toBe(true);
		expect(attached.config.baseUrl).toBe(upstream.baseUrl); // upstream URL stays in registration
		const streamSimple = (attached.config as ProviderConfig & { streamSimple?: (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent> }).streamSimple;
		expect(streamSimple).toBeTypeOf("function");
		const runOne = async () => {
			const model = modelFor("openai-completions", upstream.baseUrl);
			let text = "";
			let doneMessage: unknown;
			const stream = streamSimple!(model, context as never, { apiKey: "sk-test-key" } as SimpleStreamOptions);
			for await (const event of stream) {
				if (event.type === "text_delta") text += event.delta;
				if (event.type === "done") doneMessage = event.message;
				if (event.type === "error") throw new Error(event.error.errorMessage ?? "stream error");
			}
			return { text, doneMessage };
		};
		const results = await Promise.all([runOne(), runOne()]);
		expect(results.map((result) => result.text)).toEqual(["Hello world", "Hello world"]);
		expect(results.every((result) => result.doneMessage !== undefined)).toBe(true);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.totalRequests).toBe(2);
		expect(upstream.stats.requests[0]?.headers.authorization).toBe("Bearer sk-test-key");
		expect(upstream.stats.requests[0]?.url).toBe("/v1/chat/completions");
		const runtime = await attachedQueueRuntimeStatus(agentDir, upstream.baseUrl, profile.id);
		expect(runtime?.groups[0]?.stats.completed).toBe(2);
		expect(runtime?.groups[0]?.activeCount).toBe(0);
	}, 20_000);


	it("extends the adapter timeout by the queue wait budget so local waits are not premature client timeouts", async () => {
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				await ctx.streamChunks(openAiSseChunks(), 70, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const profile = profileFor("baudwell", upstream.baseUrl, "openai-completions", 1);
		profile.queue!.queueTimeoutMs = 500;
		const attached = await attachQueueToProvider({
			providerId: "baudwell",
			profile,
			providerConfig: providerFor(upstream.baseUrl, "openai-completions"),
			paths: getSchedulerPaths(agentDir),
		});
		const streamSimple = (attached.config as ProviderConfig & { streamSimple?: (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent> }).streamSimple!;
		const runOne = async () => {
			let text = "";
			const model = modelFor("openai-completions", upstream.baseUrl);
			// A 100ms provider timeout would abort the second request while it waits
			// in the local queue unless the wrapper extends it by queueTimeoutMs (500ms).
			for await (const event of streamSimple(model, context as never, { apiKey: "sk-test-key", timeoutMs: 100 } as SimpleStreamOptions)) {
				if (event.type === "text_delta") text += event.delta;
				if (event.type === "error") throw new Error(event.error.errorMessage ?? "stream error");
			}
			return text;
		};
		const results = await Promise.all([runOne(), runOne()]);
		expect(results).toEqual(["Hello world", "Hello world"]);
		expect(upstream.stats.peakConcurrency).toBe(1);
	}, 20_000);


	it("owns 429 retry attempts through pi-ai adapters and never multiplies upstream calls", async () => {
		// Busy 429: scheduler retries once, adapter retries disabled.
		const busyUpstream = await startMockUpstream({
			handler: async (ctx) => {
				ctx.sendJson(429, { message: "Your stream is busy with another request.", type: "invalid_request_error", code: 429 });
			},
		});
		mocks.push(busyUpstream);
		const busyDir = tempDir();
		const busyProfile = profileFor("busy", busyUpstream.baseUrl, "openai-completions", 1);
		busyProfile.queue!.retryOnBusy = true;
		busyProfile.queue!.maxRetries = 1;
		busyProfile.queue!.retryDelayMs = 30;
		const busyAttached = await attachQueueToProvider({
			providerId: "busy",
			profile: busyProfile,
			providerConfig: providerFor(busyUpstream.baseUrl, "openai-completions"),
			paths: getSchedulerPaths(busyDir),
		});
		const busyStreamSimple = (busyAttached.config as ProviderConfig & { streamSimple?: (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent> }).streamSimple!;
		let busyErrored = false;
		for await (const event of busyStreamSimple(modelFor("openai-completions", busyUpstream.baseUrl), context as never, { apiKey: "sk-test-key" } as SimpleStreamOptions)) {
			if (event.type === "error") busyErrored = true;
		}
		expect(busyErrored).toBe(true);
		expect(busyUpstream.stats.totalRequests).toBe(2);

		// Permanent quota 429: no scheduler retry, no adapter retry.
		const quotaUpstream = await startMockUpstream({
			handler: async (ctx) => {
				ctx.sendJson(429, { error: { message: "Monthly quota exceeded", code: "insufficient_quota" } }, { "retry-after": "1" });
			},
		});
		mocks.push(quotaUpstream);
		const quotaDir = tempDir();
		const quotaProfile = profileFor("quota", quotaUpstream.baseUrl, "openai-completions", 1);
		quotaProfile.queue!.retryOnBusy = true;
		quotaProfile.queue!.maxRetries = 4;
		quotaProfile.queue!.retryDelayMs = 20;
		const quotaAttached = await attachQueueToProvider({
			providerId: "quota",
			profile: quotaProfile,
			providerConfig: providerFor(quotaUpstream.baseUrl, "openai-completions"),
			paths: getSchedulerPaths(quotaDir),
		});
		const quotaStreamSimple = (quotaAttached.config as ProviderConfig & { streamSimple?: (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent> }).streamSimple!;
		let quotaErrored = false;
		for await (const event of quotaStreamSimple(modelFor("openai-completions", quotaUpstream.baseUrl), context as never, { apiKey: "sk-test-key" } as SimpleStreamOptions)) {
			if (event.type === "error") quotaErrored = true;
		}
		expect(quotaErrored).toBe(true);
		expect(quotaUpstream.stats.totalRequests).toBe(1);
	}, 20_000);

	const OPEN_SCALE_BUSY =
		"Every agent your Lite plan runs at once is busy, extra agent slots included. Retry shortly, or run more at once on a bigger plan: https://app.openscale.so/app/unlimited";

	function sseErrorFrame(message: string): string {
		return `data: ${JSON.stringify({ error: { message } })}\n\n`;
	}

	async function attachQueued(opts: {
		profileId: string;
		upstream: MockUpstream;
		agentDir: string;
		retryOnBusy?: boolean;
		maxRetries: number;
		retryDelayMs: number;
	}) {
		const profile = profileFor(opts.profileId, opts.upstream.baseUrl, "openai-completions", 1);
		profile.queue!.retryOnBusy = opts.retryOnBusy ?? true;
		profile.queue!.maxRetries = opts.maxRetries;
		profile.queue!.retryDelayMs = opts.retryDelayMs;
		const attached = await attachQueueToProvider({
			providerId: opts.profileId,
			profile,
			providerConfig: providerFor(opts.upstream.baseUrl, "openai-completions"),
			paths: getSchedulerPaths(opts.agentDir),
		});
		return (attached.config as ProviderConfig & {
			streamSimple?: (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent>;
		}).streamSimple!;
	}

	async function collectQueuedStream(
		streamSimple: (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent>,
		baseUrl: string,
		signal?: AbortSignal,
	) {
		const events: string[] = [];
		let text = "";
		let error: string | undefined;
		for await (const event of streamSimple(modelFor("openai-completions", baseUrl), context as never, {
			apiKey: "sk-test-key",
			...(signal ? { signal } : {}),
		} as SimpleStreamOptions)) {
			events.push(event.type);
			if (event.type === "text_delta") text += event.delta;
			if (event.type === "error") error = event.error.errorMessage;
		}
		return { events, text, error };
	}

	it("retries an OpenScale capacity error frame inside a 200 SSE stream and re-enters the queue", async () => {
		let calls = 0;
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) await ctx.streamChunks([sseErrorFrame(OPEN_SCALE_BUSY)], 0, { "content-type": "text/event-stream" });
				else await ctx.streamChunks(openAiSseChunks(), 0, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const streamSimple = await attachQueued({ profileId: "openscale-sse-busy", upstream, agentDir, maxRetries: 1, retryDelayMs: 20 });
		const result = await collectQueuedStream(streamSimple, upstream.baseUrl);
		expect(result.error).toBeUndefined();
		expect(result.text).toBe("Hello world");
		expect(result.events.filter((type) => type === "start")).toHaveLength(1);
		expect(result.events.filter((type) => type === "done")).toHaveLength(1);
		expect(upstream.stats.totalRequests).toBe(2);
	}, 20_000);

	it("retries an in-stream model-at-capacity frame on a queued profile", async () => {
		const capacity = "The model is temporarily at capacity. Retry after the Retry-After interval with backoff.";
		let calls = 0;
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) await ctx.streamChunks([sseErrorFrame(capacity)], 0, { "content-type": "text/event-stream" });
				else await ctx.streamChunks(openAiSseChunks(), 0, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const streamSimple = await attachQueued({ profileId: "openscale-sse-capacity", upstream, agentDir, maxRetries: 1, retryDelayMs: 20 });
		const result = await collectQueuedStream(streamSimple, upstream.baseUrl);
		expect(result.error).toBeUndefined();
		expect(result.text).toBe("Hello world");
		expect(upstream.stats.totalRequests).toBe(2);
	}, 20_000);

	it("retries an in-stream interrupted-response frame on a queued profile", async () => {
		const interrupted = "Sorry, the response was interrupted. Please retry.";
		let calls = 0;
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) await ctx.streamChunks([sseErrorFrame(interrupted)], 0, { "content-type": "text/event-stream" });
				else await ctx.streamChunks(openAiSseChunks(), 0, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const streamSimple = await attachQueued({ profileId: "openscale-sse-interrupted", upstream, agentDir, maxRetries: 1, retryDelayMs: 20 });
		const result = await collectQueuedStream(streamSimple, upstream.baseUrl);
		expect(result.error).toBeUndefined();
		expect(result.text).toBe("Hello world");
		expect(upstream.stats.totalRequests).toBe(2);
	}, 20_000);

	it("exhausts the queue retry budget on repeated in-stream busy frames and surfaces the busy error", async () => {
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				await ctx.streamChunks([sseErrorFrame(OPEN_SCALE_BUSY)], 0, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const streamSimple = await attachQueued({ profileId: "openscale-sse-exhausted", upstream, agentDir, maxRetries: 1, retryDelayMs: 20 });
		const result = await collectQueuedStream(streamSimple, upstream.baseUrl);
		expect(result.error).toBe(OPEN_SCALE_BUSY);
		expect(upstream.stats.totalRequests).toBe(2);
	}, 20_000);

	it("never replays an in-stream busy error after response content was forwarded", async () => {
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				const partial = `data: ${JSON.stringify({
					id: "chatcmpl-1",
					object: "chat.completion.chunk",
					created: 1,
					model: "test-model",
					choices: [{ index: 0, delta: { role: "assistant", content: "Partial" }, finish_reason: null }],
				})}\n\n`;
				await ctx.streamChunks([partial, sseErrorFrame(OPEN_SCALE_BUSY)], 0, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const streamSimple = await attachQueued({ profileId: "openscale-sse-partial", upstream, agentDir, maxRetries: 3, retryDelayMs: 20 });
		const result = await collectQueuedStream(streamSimple, upstream.baseUrl);
		expect(result.text).toBe("Partial");
		expect(result.error).toBe(OPEN_SCALE_BUSY);
		expect(upstream.stats.totalRequests).toBe(1);
	}, 20_000);

	it("does not retry in-stream quota or auth errors and leaves retries off when retryOnBusy is disabled", async () => {
		for (const message of ["Monthly quota exceeded", "Invalid API key"]) {
			const upstream = await startMockUpstream({
				handler: async (ctx) => {
					await ctx.streamChunks([sseErrorFrame(message)], 0, { "content-type": "text/event-stream" });
				},
			});
			mocks.push(upstream);
			const agentDir = tempDir();
			const streamSimple = await attachQueued({ profileId: `openscale-sse-permanent-${mocks.length}`, upstream, agentDir, maxRetries: 2, retryDelayMs: 20 });
			const result = await collectQueuedStream(streamSimple, upstream.baseUrl);
			expect(result.error).toBe(message);
			expect(upstream.stats.totalRequests).toBe(1);
		}

		const busyUpstream = await startMockUpstream({
			handler: async (ctx) => {
				await ctx.streamChunks([sseErrorFrame(OPEN_SCALE_BUSY)], 0, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(busyUpstream);
		const agentDir = tempDir();
		const streamSimple = await attachQueued({ profileId: "openscale-sse-disabled", upstream: busyUpstream, agentDir, retryOnBusy: false, maxRetries: 2, retryDelayMs: 20 });
		const result = await collectQueuedStream(streamSimple, busyUpstream.baseUrl);
		expect(result.error).toBe(OPEN_SCALE_BUSY);
		expect(busyUpstream.stats.totalRequests).toBe(1);
	}, 20_000);

	it("stops an in-stream busy retry during backoff when the request is aborted", async () => {
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				await ctx.streamChunks([sseErrorFrame(OPEN_SCALE_BUSY)], 0, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const streamSimple = await attachQueued({ profileId: "openscale-sse-abort", upstream, agentDir, maxRetries: 3, retryDelayMs: 5_000 });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 150);
		await collectQueuedStream(streamSimple, upstream.baseUrl, controller.signal);
		expect(upstream.stats.totalRequests).toBe(1);
	}, 20_000);

	it("re-attaching the provider config while a queued stream is active keeps one daemon and one slot, and disabling restores the legacy config", async () => {
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				await ctx.streamChunks(openAiSseChunks(), 120, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = tempDir();
		const paths = getSchedulerPaths(agentDir);
		const profile = profileFor("baudwell", upstream.baseUrl, "openai-completions", 1);
		const attachedA = await attachQueueToProvider({
			providerId: "baudwell",
			profile,
			providerConfig: providerFor(upstream.baseUrl, "openai-completions"),
			paths,
		});
		expect(attachedA.queued).toBe(true);
		type Stream = (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent>;
		const streamA = (attachedA.config as ProviderConfig & { streamSimple?: Stream }).streamSimple!;
		const runOne = async (streamSimple: Stream) => {
			let text = "";
			for await (const event of streamSimple(modelFor("openai-completions", upstream.baseUrl), context as never, { apiKey: "sk-test-key" } as SimpleStreamOptions)) {
				if (event.type === "text_delta") text += event.delta;
				if (event.type === "error") throw new Error(event.error.errorMessage ?? "stream error");
			}
			return text;
		};
		const first = runOne(streamA);
		await sleep(80);
		expect(upstream.stats.totalRequests).toBe(1);
		const stateBefore = await import("../src/scheduler/state.js").then((m) => m.getLiveDaemonState(paths));
		expect(stateBefore).toBeTruthy();
		// Replacing the registered provider config (what a refresh does) must reuse
		// the shared route/slot rather than spawning a second daemon or bypassing.
		const attachedB = await attachQueueToProvider({
			providerId: "baudwell",
			profile,
			providerConfig: providerFor(upstream.baseUrl, "openai-completions"),
			paths,
		});
		expect(attachedB.queued).toBe(true);
		const streamB = (attachedB.config as ProviderConfig & { streamSimple?: Stream }).streamSimple!;
		const second = runOne(streamB);
		const texts = await Promise.all([first, second]);
		expect(texts.length).toBe(2);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.totalRequests).toBe(2);
		const stateAfter = await import("../src/scheduler/state.js").then((m) => m.getLiveDaemonState(paths));
		expect(stateAfter?.instanceId).toBe(stateBefore?.instanceId);
		const status = await attachedQueueRuntimeStatus(agentDir, upstream.baseUrl, profile.id);
		expect(status?.groups).toHaveLength(1);
		expect(status?.groups[0]?.stats.completed).toBe(2);
		// Turning the queue off returns the untouched provider config with no wrapper.
		const disabled = await attachQueueToProvider({
			providerId: "baudwell",
			profile: { ...profile, queue: undefined },
			providerConfig: providerFor(upstream.baseUrl, "openai-completions"),
			paths,
		});
		expect(disabled.queued).toBe(false);
		expect((disabled.config as { streamSimple?: unknown }).streamSimple).toBeUndefined();
		expect(disabled.diagnostics).toEqual([]);
	}, 20_000);

	it("keeps upstream paths and auth headers for openai-responses and anthropic-messages", async () => {
		const cases: Array<{ api: "openai-responses" | "anthropic-messages"; expectedPath: string; baseUrlSuffix: string }> = [
			{ api: "openai-responses", expectedPath: "/v1/responses", baseUrlSuffix: "/v1" },
			{ api: "anthropic-messages", expectedPath: "/v1/messages", baseUrlSuffix: "" },
		];
		for (const testCase of cases) {
			const upstream = await startMockUpstream({
				handler: async (ctx) => {
					ctx.sendJson(500, { error: { message: "mock stop" } });
				},
			});
			mocks.push(upstream);
			const agentDir = tempDir();
			const modelBaseUrl = `http://127.0.0.1:${upstream.port}${testCase.baseUrlSuffix}`;
			const profile = profileFor(testCase.api, modelBaseUrl, testCase.api, 1);
			const attached = await attachQueueToProvider({
				providerId: testCase.api,
				profile,
				providerConfig: providerFor(modelBaseUrl, testCase.api),
				paths: getSchedulerPaths(agentDir),
			});
			expect(attached.queued).toBe(true);
			const streamSimple = (attached.config as ProviderConfig & { streamSimple?: (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent> }).streamSimple!;
			const model = modelFor(testCase.api, modelBaseUrl);
			try {
				for await (const _event of streamSimple(model, context as never, { apiKey: "sk-test-key" } as SimpleStreamOptions)) {
					// drain; adapters emit an error event for the 500 response
				}
			} catch {
				// adapter may throw on a non-stream body; the upstream request still happened
			}
			expect(upstream.stats.totalRequests).toBe(1);
			const request = upstream.stats.requests[0]!;
			expect(request.url).toBe(testCase.expectedPath);
			const auth = `${request.headers.authorization ?? ""} ${request.headers["x-api-key"] ?? ""}`;
			expect(auth).toContain("sk-test-key");
		}
	}, 30_000);
});

async function attachedQueueRuntimeStatus(agentDir: string, upstreamBaseUrl: string, profileId: string) {
	const { SchedulerRuntime } = await import("../src/scheduler/client.js");
	const runtime = new SchedulerRuntime({
		paths: getSchedulerPaths(agentDir),
		routes: [
			{
				profileId,
				endpointApi: "openai-completions",
				upstreamBaseUrl,
				policy: { maxConcurrent: 1, maxQueueSize: 16, queueTimeoutMs: 10_000, strategy: "fifo", retryOnBusy: true, maxRetries: 0, retryDelayMs: 50 },
			},
		],
	});
	await runtime.ensureReady();
	// tiny delay to let the daemon record the completed stream counters
	await sleep(40);
	return runtime.getStatus();
}
