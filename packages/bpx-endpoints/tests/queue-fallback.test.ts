import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Api, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { createFallbackStreamSimple, fallbackEligible, type FallbackTargetStream } from "../src/fallback.js";
import { normalizeQueueConfig } from "../src/queue-config.js";
import { parseManagedConfig } from "../src/config.js";
import { endpointDraftFromProfile, profileFromEndpointDraft } from "../src/endpoint-manager.js";
import { registerGeneratedProviders as registerForFailClosed } from "../src/command.js";
import { registerGeneratedProviders } from "../src/command.js";
import { stopDaemonForTests } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import type { EndpointProfile, ManagedConfig, ModelsConfig } from "../src/types.js";
import { startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const dirs: string[] = [];
const mocks: MockUpstream[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

function modelFor(provider: string, id: string, input: ("text" | "image")[] = ["text"], baseUrl = "https://example.test/v1"): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: false,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	} as unknown as Model<Api>;
}

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

function fakeStream(events: unknown[], options: { throwAfter?: boolean } = {}) {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(async () => {
		for (const event of events) stream.push(event as never);
		if (options.throwAfter) throw new Error("stream threw");
		stream.end();
	});
	return stream;
}

function startEvent(provider: string, id: string) {
	return { type: "start", partial: { role: "assistant", provider, model: id } };
}
function deltaEvent(text: string) {
	return { type: "text_delta", contentIndex: 0, delta: text };
}
function doneEvent(provider: string, id: string) {
	return { type: "done", reason: "stop", message: { role: "assistant", provider, model: id, content: [{ type: "text", text: "ok" }] } };
}
function errorEvent(message: string) {
	return { type: "error", reason: "error", error: { errorMessage: message } };
}

async function collect(stream: AsyncIterable<unknown>) {
	const events: any[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

describe("cross-provider fallback wrapper", () => {
	it("falls back only after the source stream has fully drained and no output was forwarded", async () => {
		let sourceFinished = false;
		let targetStartedBeforeSourceFinished = false;
		let targetCalls = 0;
		const primary = () => {
			let sent = false;
			return {
				async *[Symbol.asyncIterator]() {
					yield startEvent("primary", "m1");
					yield errorEvent("429 stream is busy with another request");
					await new Promise((resolve) => setTimeout(resolve, 20));
					sent = true;
					sourceFinished = sent;
				},
			};
		};
		const target: FallbackTargetStream = {
			label: "backup/m2",
			model: modelFor("backup", "m2"),
			apiKey: "sk-target",
			headers: { authorization: "Bearer sk-target" },
			streamSimple: () => {
				targetCalls += 1;
				if (!sourceFinished) targetStartedBeforeSourceFinished = true;
				return fakeStream([startEvent("backup", "m2"), deltaEvent("hello"), doneEvent("backup", "m2")]);
			},
		};
		const fallback = createFallbackStreamSimple({ primaryLabel: "primary/m1", primaryStream: primary as never, targets: [target] });
		const events = await collect(fallback(modelFor("primary", "m1"), context) as never);
		expect(events.map((event) => event.type)).toEqual(["start", "text_delta", "done"]);
		expect(events[0].partial.provider).toBe("backup");
		expect(events[1].delta).toBe("hello");
		expect(targetCalls).toBe(1);
		expect(targetStartedBeforeSourceFinished).toBe(false);
	});

	it("does not fall back on quota, billing, auth or abort errors", async () => {
		for (const message of [
			"429 insufficient_quota monthly quota reached",
			"402 billing payment required",
			"401 invalid api key unauthorized",
			"acme wiring is broken", // unknown non-transient
		]) {
			let backupCalled = 0;
			const fallback = createFallbackStreamSimple({
				primaryLabel: "p/m",
				primaryStream: (() => fakeStream([startEvent("p", "m"), errorEvent(message)])) as never,
				targets: [
					{
						label: "b/m",
						model: modelFor("b", "m"),
						apiKey: "unused",
						streamSimple: () => {
							backupCalled += 1;
							return fakeStream([doneEvent("b", "m")]);
						},
					},
				],
			});
			const events = await collect(fallback(modelFor("p", "m"), context) as never);
			expect(backupCalled).toBe(0);
			expect(events.at(-1).type).toBe("error");
			expect(events.at(-1).error.errorMessage).toContain(message.slice(0, 10));
		}
		let abortedBackup = 0;
		const controller = new AbortController();
		const fallback = createFallbackStreamSimple({
			primaryLabel: "p/m",
			primaryStream: (() => fakeStream([errorEvent("429 too many requests")])) as never,
			targets: [
				{
					label: "b/m",
					model: modelFor("b", "m"),
					apiKey: "unused",
					streamSimple: () => {
						abortedBackup += 1;
						return fakeStream([doneEvent("b", "m")]);
					},
				},
			],
		});
		const events: any[] = [];
		for await (const event of fallback(modelFor("p", "m"), context, { signal: controller.signal } as SimpleStreamOptions) as unknown as AsyncIterable<any>) {
			events.push(event);
			controller.abort();
		}
		expect(abortedBackup).toBe(1);
		// A pre-aborted signal must not fall back at all.
		const preAborted = new AbortController();
		preAborted.abort();
		let preAbortedBackup = 0;
		const second = createFallbackStreamSimple({
			primaryLabel: "p/m",
			primaryStream: (() => fakeStream([errorEvent("429 too many requests")])) as never,
			targets: [
				{
					label: "b/m",
					model: modelFor("b", "m"),
					apiKey: "unused",
					streamSimple: () => {
						preAbortedBackup += 1;
						return fakeStream([doneEvent("b", "m")]);
					},
				},
			],
		});
		await collect(second(modelFor("p", "m"), context, { signal: preAborted.signal } as SimpleStreamOptions) as never);
		expect(preAbortedBackup).toBe(0);
	});

	it("never falls back after streamed output has started", async () => {
		let backupCalled = 0;
		const fallback = createFallbackStreamSimple({
			primaryLabel: "p/m",
			primaryStream: (() => fakeStream([startEvent("p", "m"), deltaEvent("partial"), errorEvent("429 rate limit")])) as never,
			targets: [
				{
					label: "b/m",
					model: modelFor("b", "m"),
					apiKey: "unused",
					streamSimple: () => {
						backupCalled += 1;
						return fakeStream([doneEvent("b", "m")]);
					},
				},
			],
		});
		const events = await collect(fallback(modelFor("p", "m"), context) as never);
		expect(backupCalled).toBe(0);
		expect(events.map((event) => event.type)).toEqual(["start", "text_delta", "error"]);
	});

	it("skips targets that cannot accept image input and replaces source credentials/headers", async () => {
		let capturedOptions: Record<string, unknown> | undefined;
		let backupCalled = 0;
		const sourceFetch = () => Promise.reject(new Error("must not be reused"));
		const fallback = createFallbackStreamSimple({
			primaryLabel: "p/m",
			primaryStream: (() => fakeStream([errorEvent("503 service unavailable")])) as never,
			targets: [
				{ label: "text-only/m", model: modelFor("text-only", "m", ["text"]), apiKey: "sk-bad", streamSimple: () => fakeStream([doneEvent("text-only", "m")]) },
				{
					label: "vision/m",
					model: modelFor("vision", "m", ["text", "image"]),
					apiKey: "sk-target",
					headers: { "x-target": "target-value" },
					streamSimple: (_model, _context, options) => {
						backupCalled += 1;
						capturedOptions = options as Record<string, unknown>;
						return fakeStream([startEvent("vision", "m"), doneEvent("vision", "m")]);
					},
				},
			],
		});
		const imageContext = {
			messages: [{ role: "user", content: [{ type: "image", data: "abc", mimeType: "image/png" }], timestamp: 1 }],
		} as unknown as Context;
		const events = await collect(
			fallback(modelFor("p", "m", ["text", "image"]), imageContext, {
				apiKey: "sk-source",
				headers: { authorization: "Bearer sk-source", "x-source": "yes" },
				fetch: sourceFetch,
			} as SimpleStreamOptions) as never,
		);
		expect(backupCalled).toBe(1);
		expect(events.at(-1).type).toBe("done");
		expect(capturedOptions?.apiKey).toBe("sk-target");
		expect(capturedOptions?.headers).toEqual({ "x-target": "target-value" });
		expect(capturedOptions?.fetch).toBeUndefined();
	});

	it("classifies transient errors but rejects quota/billing/auth and abort", () => {
		expect(fallbackEligible("429 stream is busy")).toBe(true);
		expect(fallbackEligible("503 service unavailable")).toBe(true);
		expect(fallbackEligible("ECONNRESET")).toBe(true);
		expect(fallbackEligible("monthly quota reached")).toBe(false);
		expect(fallbackEligible("billing problem")).toBe(false);
		expect(fallbackEligible("invalid api key")).toBe(false);
		const controller = new AbortController();
		controller.abort();
		expect(fallbackEligible("429 too many requests", controller.signal)).toBe(false);
	});
});

describe("fallback provider registration integration", () => {
	it("routes to the configured target with the target's credentials after a transient primary failure", async () => {
		const primaryMock = await startMockUpstream({
			handler: (ctx) => ctx.sendJson(429, { error: { message: "Your stream is busy with another request.", type: "invalid_request_error" } }),
		});
		const backupMock = await startMockUpstream({
			handler: async (ctx) => {
				const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
					`data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "backup-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				await ctx.streamChunks([chunk({ role: "assistant", content: "backup " }), chunk({ content: "reply" }), chunk({}, "stop"), "data: [DONE]\n\n"], 5, {
					"content-type": "text/event-stream",
				});
			},
		});
		mocks.push(primaryMock, backupMock);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-queue-fallback-"));
		dirs.push(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
		const primaryProfile: EndpointProfile = {
			id: "primary",
			enabled: true,
			name: "Primary",
			api: "openai-completions",
			baseUrl: primaryMock.baseUrl,
			apiKey: "sk-primary-secret",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: ["primary-model"] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			queue: normalizeQueueConfig({ enabled: true, maxConcurrent: 1, maxQueueSize: 8, queueTimeoutMs: 5000, concurrencyGroup: "fallback-group", retryOnBusy: false, maxRetries: 0 }, "primary"),
			fallback: { enabled: true, targets: [{ provider: "backup", model: "backup-model" }] },
		};
		const backupProfile: EndpointProfile = {
			id: "backup",
			enabled: true,
			name: "Backup",
			api: "openai-completions",
			baseUrl: backupMock.baseUrl,
			apiKey: "sk-backup-secret",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: ["backup-model"] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			queue: normalizeQueueConfig({ enabled: true, maxConcurrent: 1, maxQueueSize: 8, queueTimeoutMs: 5000, concurrencyGroup: "fallback-group", retryOnBusy: false, maxRetries: 0 }, "backup"),
		};
		const managed: ManagedConfig = { version: 1, profiles: { primary: primaryProfile, backup: backupProfile } };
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
				primary: { name: "Primary", api: "openai-completions", baseUrl: primaryMock.baseUrl, apiKey: "sk-primary-secret", models: [model("primary-model")] },
				backup: { name: "Backup", api: "openai-completions", baseUrl: backupMock.baseUrl, apiKey: "sk-backup-secret", models: [model("backup-model")] },
			},
		};
		writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed));
		writeFileSync(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify(generated));
		const registered = new Map<string, any>();
		const fakePi = {
			registerProvider: (id: string, config: unknown) => registered.set(id, config),
			unregisterProvider: (id: string) => registered.delete(id),
		};
		const state = await registerGeneratedProviders(fakePi as never);
		expect(state.issues.some((issue) => issue.code.startsWith("fallback_") && issue.level === "error")).toBe(false);
		const primaryConfig = registered.get("primary");
		expect(primaryConfig?.streamSimple).toBeTypeOf("function");
		const events: any[] = [];
		for await (const event of primaryConfig.streamSimple(modelFor("primary", "primary-model", ["text"], primaryMock.baseUrl), context, { apiKey: "sk-primary-secret" } as SimpleStreamOptions)) {
			events.push(event);
		}
		expect(events.some((event) => event.type === "text_delta" && event.delta === "backup ")).toBe(true);
		expect(events.at(-1)?.type).toBe("done");
		expect(primaryMock.stats.totalRequests).toBe(1);
		expect(backupMock.stats.totalRequests).toBe(1);
		expect(primaryMock.stats.requests[0]?.headers.authorization).toBe("Bearer sk-primary-secret");
		expect(backupMock.stats.requests[0]?.headers.authorization).toBe("Bearer sk-backup-secret");
		// The source stream completed (slot released) before the backup request arrived.
		expect(primaryMock.stats.requests[0]?.finishedAt).toBeLessThanOrEqual(backupMock.stats.requests[0]!.startedAt + 5);
	}, 20_000);
	it("parses explicit fallback targets and rejects malformed ones", () => {
		const parsed = parseManagedConfig({
			version: 1,
			profiles: {
				p: {
					id: "p",
					name: "P",
					api: "openai-completions",
					baseUrl: "https://example.test/v1",
					fallback: { targets: ["backup/m1", { provider: "backup", model: "m2" }, "backup/m1"] },
				},
			},
		});
		expect(parsed.profiles.p?.fallback).toEqual({ enabled: true, targets: [{ provider: "backup", model: "m1" }, { provider: "backup", model: "m2" }] });
		expect(() => parseManagedConfig({
			version: 1,
			profiles: { p: { id: "p", name: "P", api: "openai-completions", baseUrl: "https://example.test/v1", fallback: { enabled: true, targets: ["no-slash"] } } },
		})).toThrow(/provider\/model/);
		expect(() => parseManagedConfig({
			version: 1,
			profiles: { p: { id: "p", name: "P", api: "openai-completions", baseUrl: "https://example.test/v1", fallback: { enabled: false, targets: [] } } },
		})).not.toThrow();
	});

	it("enforces one deadline via abort signal and never falls back on cancellation", async () => {
		let backupCalls = 0;
		const hangingPrimary = (_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => ({
			async *[Symbol.asyncIterator]() {
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) resolve();
					else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				throw new Error("The operation was aborted");
			},
		});
		const fallback = createFallbackStreamSimple({
			primaryLabel: "p/m",
			primaryStream: hangingPrimary as never,
			targets: [
				{
					label: "b/m",
					model: modelFor("b", "m"),
					apiKey: "unused",
					streamSimple: () => {
						backupCalls += 1;
						return fakeStream([doneEvent("b", "m")]);
					},
				},
			],
		});
		const started = Date.now();
		const events = await collect(fallback(modelFor("p", "m"), context, { timeoutMs: 40 } as SimpleStreamOptions) as never);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(backupCalls).toBe(0);
		expect(events.at(-1)?.type).toBe("error");

		let canceledBackup = 0;
		const controller = new AbortController();
		const canceled = createFallbackStreamSimple({
			primaryLabel: "p/m",
			primaryStream: (() => fakeStream([errorEvent("Request was aborted")])) as never,
			targets: [
				{
					label: "b/m",
					model: modelFor("b", "m"),
					apiKey: "unused",
					streamSimple: () => {
						canceledBackup += 1;
						return fakeStream([doneEvent("b", "m")]);
					},
				},
			],
		});
		await collect(canceled(modelFor("p", "m"), context, { signal: controller.signal } as SimpleStreamOptions) as never);
		expect(canceledBackup).toBe(0);
	});

	it("resolves target credentials per attempt so rotation works without restart", async () => {
		let secret = "sk-first";
		const seen: string[] = [];
		const fallback = createFallbackStreamSimple({
			primaryLabel: "p/m",
			primaryStream: (() => fakeStream([errorEvent("429 rate limit")])) as never,
			targets: [
				{
					label: "b/m",
					model: modelFor("b", "m"),
					resolveAuth: async () => ({ apiKey: secret }),
					streamSimple: (_m, _c, options) => {
						seen.push(String(options?.apiKey));
						return fakeStream([doneEvent("b", "m")]);
					},
				},
			],
		});
		await collect(fallback(modelFor("p", "m"), context) as never);
		secret = "sk-second";
		await collect(fallback(modelFor("p", "m"), context) as never);
		expect(seen).toEqual(["sk-first", "sk-second"]);
	});

	it("preserves coordinator and fallback blocks through the endpoint editor draft", () => {
		const original: EndpointProfile = {
			id: "p",
			enabled: true,
			name: "P",
			api: "openai-completions",
			baseUrl: "https://example.test/v1",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m1"] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			queue: normalizeQueueConfig(
				{
					enabled: true,
					coordinator: { url: "https://coord.example:8443", routeId: "shared", token: "$TOKEN", caFile: "/tmp/ca.pem" },
				},
				"p",
			),
			fallback: { enabled: true, targets: [{ provider: "backup", model: "m2" }] },
		};
		const draft = endpointDraftFromProfile(original);
		draft.name = "Renamed";
		const roundTripped = profileFromEndpointDraft(draft);
		expect(roundTripped.queue?.coordinator).toEqual(original.queue?.coordinator);
		expect(roundTripped.fallback).toEqual(original.fallback);
	});

	it("fails closed at startup when managed config is malformed", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-fail-closed-"));
		dirs.push(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
		writeFileSync(join(agentDir, "bpx-endpoints.json"), "{not valid json");
		writeFileSync(
			join(agentDir, "bpx-endpoints", "models.generated.json"),
			JSON.stringify({ providers: { p: { api: "openai-completions", baseUrl: "https://example.test/v1", apiKey: "unused", models: [] } } }),
		);
		const registered = new Map<string, unknown>();
		const fakePi = {
			registerProvider: (id: string, config: unknown) => registered.set(id, config),
			unregisterProvider: (id: string) => registered.delete(id),
		};
		const state = await registerForFailClosed(fakePi as never);
		expect(registered.size).toBe(0);
		expect(state.issues.some((issue) => issue.code === "config_parse_failed")).toBe(true);
	});

});
