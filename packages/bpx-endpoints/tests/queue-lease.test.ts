import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { attachQueueToProvider, createLeasedStreamSimple, type LeasedStreams } from "../src/queue-runtime.js";
import { LeaseError, SchedulerRuntime, stopDaemonForTests, type ClientRouteSpec } from "../src/scheduler/client.js";
import type { SchedulerQueuePolicy } from "../src/scheduler/protocol.js";
import { getLiveDaemonState, getSchedulerPaths, schedulerSocketPath } from "../src/scheduler/state.js";
import type { EndpointProfile, ProviderConfig } from "../src/types.js";
import { sleep } from "./helpers/mock-upstream.js";

const here = dirname(fileURLToPath(import.meta.url));
const childScript = join(here, "helpers", "queue-child.ts");
const cleanupDirs: string[] = [];

afterEach(async () => {
	for (const dir of cleanupDirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
});

function freshAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "bpx-lease-test-"));
	cleanupDirs.push(dir);
	return dir;
}

function policy(overrides: Partial<SchedulerQueuePolicy> = {}): SchedulerQueuePolicy {
	return {
		maxConcurrent: 1,
		maxQueueSize: 64,
		queueTimeoutMs: 10_000,
		strategy: "fifo",
		retryOnBusy: true,
		maxRetries: 1,
		retryDelayMs: 30,
		...overrides,
	};
}

const UPSTREAM = "http://127.0.0.1:9/v1";

function route(profileId: string, overrides: Partial<ClientRouteSpec> = {}): ClientRouteSpec {
	return {
		profileId,
		endpointApi: "openai-codex-responses",
		upstreamBaseUrl: UPSTREAM,
		policy: policy(),
		...overrides,
	};
}

function runtimeFor(agentDir: string, routes: ClientRouteSpec[], idleTimeoutMs = 60_000): SchedulerRuntime {
	return new SchedulerRuntime({ paths: getSchedulerPaths(agentDir), routes, idleTimeoutMs, metadata: () => ({ project: "lease-test" }) });
}

function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000, label = "condition"): Promise<void> {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const tick = async () => {
			if (await predicate()) {
				resolve();
				return;
			}
			if (Date.now() >= deadline) {
				reject(new Error(`timed out waiting for ${label}`));
				return;
			}
			setTimeout(() => void tick(), 15);
		};
		void tick();
	});
}

function fakeMessage(model: Model<Api>, text = "") {
	return {
		role: "assistant" as const,
		content: text ? [{ type: "text" as const, text }] : [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function modelFor(api = "openai-codex-responses"): Model<Api> {
	return {
		id: "codex-model",
		name: "Codex Model",
		api,
		provider: "codex-test",
		baseUrl: UPSTREAM,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	} as unknown as Model<Api>;
}

function errorEvent(model: Model<Api>, message: string): never {
	return {
		type: "error",
		reason: "error",
		error: { ...fakeMessage(model), stopReason: "error", errorMessage: message },
	} as never;
}

function doneEvent(model: Model<Api>, text = "hi"): never {
	return { type: "done", reason: "stop", message: fakeMessage(model, text) } as never;
}

function textDelta(text = "hi"): never {
	return { type: "text_delta", contentIndex: 0, delta: text, partial: {} } as never;
}

function fakeStreams(handler: (stream: AssistantMessageEventStream, model: Model<Api>, options?: SimpleStreamOptions) => void): LeasedStreams {
	return {
		streamSimple: (model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			handler(stream, model, options);
			return stream;
		},
	};
}

function collect(stream: AssistantMessageEventStream): Promise<{ events: Array<{ type: string; [key: string]: unknown }>; result: unknown }> {
	return (async () => {
		const events: Array<{ type: string; [key: string]: unknown }> = [];
		for await (const event of stream) events.push(event as never);
		return { events, result: await stream.result().catch(() => undefined) };
	})();
}

describe("lease-mode scheduler transport", () => {
	it("builds a valid Windows named-pipe path", () => {
		const original = process.platform;
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			expect(schedulerSocketPath("/tmp/bpx-example")).toMatch(/^\\\\\.\\pipe\\bpx-endpoints-[0-9a-f]{24}$/);
		} finally {
			Object.defineProperty(process, "platform", { value: original });
		}
	});

	it("uses a private local socket and exposes no TCP port", async () => {
		const agentDir = freshAgentDir();
		const paths = getSchedulerPaths(agentDir);
		const runtime = runtimeFor(agentDir, [route("socket")]);
		const lease = await runtime.openLeaseForUrl(UPSTREAM, { model: "m" });
		const state = await getLiveDaemonState(paths);
		expect(state?.socketPath).toBe(paths.socket);
		expect(state?.port).toBeUndefined();
		expect(state?.socketPath?.startsWith("/tmp/bpx-sched-") || state?.socketPath?.startsWith("\\\\.\\pipe\\")).toBe(true);
		if (process.platform !== "win32") {
			expect(statSync(paths.socket).mode & 0o777).toBe(0o600);
		}
		await lease.release("completed");
	}, 20_000);

	it("serializes leases across calls and records wait stats", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("serial")]);
		const first = await runtime.openLeaseForUrl(UPSTREAM, { model: "m1" });
		let secondResolved = false;
		const secondPromise = runtime.openLeaseForUrl(UPSTREAM, { model: "m2" }).then((lease) => {
			secondResolved = true;
			return lease;
		});
		await waitFor(async () => (await runtime.getStatus())?.totals.waiting === 1, 3000, "second lease queued");
		expect(secondResolved).toBe(false);
		await first.release("completed");
		const second = await secondPromise;
		expect(secondResolved).toBe(true);
		await second.release("completed");
		await waitFor(async () => (await runtime.getStatus())?.totals.active === 0, 3000, "slot released");
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.completed).toBe(2);
		expect(status?.groups[0]?.stats.waitSamples).toBe(2);
		expect(status?.groups[0]?.stats.avgWaitMs).toBeGreaterThan(0);
	}, 20_000);

	it("returns queue_full and queue timeout as LeaseError without granting a slot", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [
			route("full", { policy: policy({ maxQueueSize: 0 }) }),
			route("timeout", { policy: policy({ queueTimeoutMs: 150 }) }),
		]);
		const fullFirst = await runtime.openLease("r_" + (await import("../src/scheduler/client.js")).makeRouteId("full", UPSTREAM).slice(2), { model: "m" });
		const fullRouteId = (await runtime.getStatus())?.groups.find((group) => group.profileIds.includes("full"))?.routes[0];
		expect(fullRouteId).toBeTruthy();
		const fullAttempt = runtime.openLease(fullRouteId!, { model: "m" }).catch((error) => error);
		const fullError = await fullAttempt;
		expect(fullError).toBeInstanceOf(LeaseError);
		expect((fullError as LeaseError).code).toBe("queue_full");
		await fullFirst.release("completed");

		const timeoutFirst = await runtime.openLease((await runtime.getStatus())?.groups.find((group) => group.profileIds.includes("timeout"))?.routes[0]!, { model: "m" });
		const timeoutRouteId = (await runtime.getStatus())?.groups.find((group) => group.profileIds.includes("timeout"))?.routes[0]!;
		const timeoutError = await runtime.openLease(timeoutRouteId, { model: "m" }).catch((error) => error);
		expect(timeoutError).toBeInstanceOf(LeaseError);
		expect((timeoutError as LeaseError).status).toBe(504);
		await timeoutFirst.release("completed");
	}, 20_000);

	it("retries a busy 429 through the scheduler and waits for the next grant", async () => {
		const agentDir = freshAgentDir();
		// The requeue is visible only while the cooldown runs: at 30ms the retry
		// could be granted again before any status read observed the queue.
		const runtime = runtimeFor(agentDir, [route("busy", { policy: policy({ maxRetries: 1, retryDelayMs: 600 }) })]);
		const lease = await runtime.openLeaseForUrl(UPSTREAM, { model: "m" });
		const leaseId = lease.currentLeaseId!;
		const busy = await lease.reportBusy("429 Your stream is busy with another request.");
		expect(busy.retried).toBe(true);
		expect(busy.retries).toBe(1);
		// The retry re-queues asynchronously: a single immediate status read
		// raced the scheduler under load. Wait for the observable state.
		await waitFor(async () => (await runtime.getStatus())?.groups[0]?.waitingCount === 1, 3000, "retry waiting in the queue");
		expect((await runtime.getStatus())?.groups[0]?.stats.retried).toBe(1);
		const grant = await lease.waitForGrant(3000);
		expect(grant.leaseId).toBe(leaseId);
		expect(grant.retries).toBe(1);
		await lease.release("completed");
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(1);
		expect(status?.groups[0]?.stats.retried).toBe(1);
		expect(status?.groups[0]?.stats.completed).toBe(1);
	}, 20_000);

	it("does not retry a permanent quota 429", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("quota", { policy: policy({ maxRetries: 3 }) })]);
		const lease = await runtime.openLeaseForUrl(UPSTREAM, { model: "m" });
		const busy = await lease.reportBusy("insufficient_quota: usage limit reached");
		expect(busy.retried).toBe(false);
		await lease.release("failed");
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(1);
		expect(status?.groups[0]?.stats.retried).toBe(0);
		expect(status?.groups[0]?.stats.failed).toBe(1);
	}, 20_000);

	it("frees the slot when a lease client process is SIGKILLed", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("crash")]);
		const child = spawn(process.execPath, [childScript], {
			env: {
				...process.env,
				QUEUE_CHILD_CONFIG: JSON.stringify({
					agentDir,
					profileId: "crash",
					endpointApi: "openai-codex-responses",
					upstreamBaseUrl: UPSTREAM,
					policy: policy(),
					leaseOnly: true,
					leaseHoldMs: 30_000,
				}),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		const leaseLine = new Promise<{ leaseId: string }>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`lease child did not grant: ${stdout}`)), 8000);
			child.stdout?.on("data", (chunk: Buffer) => {
				stdout += chunk.toString();
				const lines = stdout.split("\n").filter(Boolean);
				for (const line of lines) {
					try {
						const parsed = JSON.parse(line) as { mode?: string; leaseId?: string };
						if (parsed.mode === "lease" && parsed.leaseId) {
							clearTimeout(timer);
							resolve({ leaseId: parsed.leaseId });
							return;
						}
					} catch {
						// wait for full line
					}
				}
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`lease child exited early (${code}): ${stdout}`));
			});
		});
		const granted = await leaseLine;
		expect((await runtime.getStatus())?.totals.active).toBe(1);
		child.kill("SIGKILL");
		await new Promise<void>((resolve) => child.once("close", () => resolve()));
		await waitFor(async () => (await runtime.getStatus())?.totals.active === 0, 4000, "slot freed after lease child death");
		const next = await runtime.openLease("r_" + (await import("../src/scheduler/client.js")).makeRouteId("crash", UPSTREAM).slice(2), { model: "next" });
		expect(next.currentLeaseId).toBeTruthy();
		await next.release("completed");
		expect(granted.leaseId).toBeTruthy();
	}, 20_000);

	it("supports scheduler cancel of an active lease", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("cancel")]);
		const lease = await runtime.openLeaseForUrl(UPSTREAM, { model: "m" });
		let canceled: Error | undefined;
		lease.onCancel((error) => {
			canceled = error;
		});
		const activeId = (await runtime.getStatus())?.groups[0]?.active[0]?.id;
		expect(activeId).toBeTruthy();
		const result = await runtime.command("cancel", { requestId: activeId, allowActive: true });
		expect(result.ok).toBe(true);
		await waitFor(() => canceled !== undefined, 3000, "cancel line received");
		await lease.release("canceled");
		await waitFor(async () => (await runtime.getStatus())?.totals.active === 0, 3000, "cancel frees slot");
		expect((await runtime.getStatus())?.groups[0]?.stats.canceled).toBe(1);
	}, 20_000);

	it("stream wrapper serializes fake lease streams without overlapping output", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("streams")]);
		let active = 0;
		let peak = 0;
		const streams = fakeStreams((stream, model) => {
			active += 1;
			peak = Math.max(peak, active);
			setTimeout(() => {
				stream.push(textDelta("hello") as never);
				setTimeout(() => {
					active -= 1;
					stream.push(doneEvent(model, "hello"));
					stream.end();
				}, 40);
			}, 10);
		});
		const streamSimple = createLeasedStreamSimple(runtime, "openai-codex-responses", "lease-test", 10_000, () => streams);
		const model = modelFor();
		const context = { messages: [] } as unknown as Context;
		const [a, b] = await Promise.all([
			collect(streamSimple(model, context) as AssistantMessageEventStream),
			collect(streamSimple(model, context) as AssistantMessageEventStream),
		]);
		expect(peak).toBe(1);
		for (const result of [a, b]) {
			expect(result.events.some((event) => event.type === "text_delta")).toBe(true);
			expect(result.events.some((event) => event.type === "done")).toBe(true);
		}
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.completed).toBe(2);
	}, 20_000);

	it("stream wrapper retries a busy error before output and never replays after output", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("retry-stream", { policy: policy({ maxRetries: 2, retryDelayMs: 25 }) })]);
		let attempts = 0;
		const streams = fakeStreams((stream, model) => {
			attempts += 1;
			setTimeout(() => {
				if (attempts === 1) {
					stream.push(errorEvent(model, "429 Your stream is busy with another request.") as never);
					stream.end();
					return;
				}
				stream.push(textDelta("recovered") as never);
				stream.push(doneEvent(model, "recovered"));
				stream.end();
			}, 5);
		});
		const streamSimple = createLeasedStreamSimple(runtime, "openai-codex-responses", "lease-test", 10_000, () => streams);
		const result = await collect(streamSimple(modelFor(), { messages: [] } as unknown as Context) as AssistantMessageEventStream);
		expect(attempts).toBe(2);
		expect(result.events.some((event) => event.type === "text_delta" && event.delta === "recovered")).toBe(true);
		expect(result.events.some((event) => event.type === "error")).toBe(false);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(1);
		expect(status?.groups[0]?.stats.retried).toBe(1);
		expect(status?.groups[0]?.stats.completed).toBe(1);
	}, 20_000);

	it("retries a connection failure reported before output and handles zero-delay regrant", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("conn-busy", { policy: policy({ maxRetries: 1, retryDelayMs: 0 }) })]);
		const lease = await runtime.openLeaseForUrl(UPSTREAM, { model: "m" });
		const leaseId = lease.currentLeaseId!;
		const busy = await lease.reportBusy(
			"Connection error.: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		);
		expect(busy.retried).toBe(true);
		expect(busy.retries).toBe(1);
		const grant = await lease.waitForGrant(3000);
		expect(grant.leaseId).toBe(leaseId);
		expect(grant.retries).toBe(1);
		const activeStatus = await runtime.getStatus();
		expect(activeStatus?.groups[0]?.stats.upstream429).toBe(0);
		expect(activeStatus?.groups[0]?.stats.retried).toBe(1);
		expect(activeStatus?.totals.active).toBe(1);
		expect(activeStatus?.totals.waiting).toBe(0);
		await lease.release("completed");
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.completed).toBe(1);
	}, 20_000);

	it("stream wrapper retries a pre-output connection failure and never retries an aborted error", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("conn-stream", { policy: policy({ maxRetries: 2, retryDelayMs: 10 }) })]);
		let connectionAttempts = 0;
		const connectionStreams = fakeStreams((stream, model) => {
			connectionAttempts += 1;
			setTimeout(() => {
				if (connectionAttempts === 1) {
					stream.push(errorEvent(model, "Connection error.: read ECONNRESET") as never);
					stream.end();
					return;
				}
				stream.push(textDelta("recovered") as never);
				stream.push(doneEvent(model, "recovered"));
				stream.end();
			}, 5);
		});
		const streamSimple = createLeasedStreamSimple(runtime, "openai-codex-responses", "lease-test", 10_000, () => connectionStreams);
		const recovered = await collect(streamSimple(modelFor(), { messages: [] } as unknown as Context) as AssistantMessageEventStream);
		expect(connectionAttempts).toBe(2);
		expect(recovered.events.some((event) => event.type === "text_delta" && event.delta === "recovered")).toBe(true);
		let status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(0);
		expect(status?.groups[0]?.stats.retried).toBe(1);
		expect(status?.groups[0]?.stats.completed).toBe(1);

		const abortRuntime = runtimeFor(freshAgentDir(), [route("abort-stream", { policy: policy({ maxRetries: 2, retryDelayMs: 10 }) })]);
		let abortAttempts = 0;
		const abortStreams = fakeStreams((stream, model) => {
			abortAttempts += 1;
			setTimeout(() => {
				stream.push({
					type: "error",
					reason: "aborted",
					error: { ...fakeMessage(model), stopReason: "aborted", errorMessage: "Connection error.: read ECONNRESET" },
				} as never);
				stream.end();
			}, 5);
		});
		const abortSimple = createLeasedStreamSimple(abortRuntime, "openai-codex-responses", "lease-test", 10_000, () => abortStreams);
		const aborted = await collect(abortSimple(modelFor(), { messages: [] } as unknown as Context) as AssistantMessageEventStream);
		expect(abortAttempts).toBe(1);
		expect(aborted.events.some((event) => event.type === "error")).toBe(true);
		status = await abortRuntime.getStatus();
		expect(status?.groups[0]?.stats.retried).toBe(0);
	}, 20_000);

	it("stream wrapper aborts the native stream when the scheduler cancels the lease", async () => {
		const agentDir = freshAgentDir();
		const runtime = runtimeFor(agentDir, [route("cancel-stream")]);
		let aborted = false;
		const streams = fakeStreams((stream, model, options) => {
			stream.push(textDelta("partial") as never);
			options?.signal?.addEventListener("abort", () => {
				aborted = true;
				stream.push(errorEvent(model, "aborted") as never);
				stream.end();
			});
			// Keep the native stream open until aborted.
		});
		const streamSimple = createLeasedStreamSimple(runtime, "openai-codex-responses", "lease-test", 10_000, () => streams);
		const collecting = collect(streamSimple(modelFor(), { messages: [] } as unknown as Context) as AssistantMessageEventStream);
		await waitFor(async () => (await runtime.getStatus())?.totals.active === 1, 3000, "stream active");
		const activeId = (await runtime.getStatus())?.groups[0]?.active[0]?.id;
		await runtime.command("cancel", { requestId: activeId, allowActive: true });
		const result = await collecting;
		expect(aborted).toBe(true);
		expect(result.events.some((event) => event.type === "error")).toBe(true);
		await waitFor(async () => (await runtime.getStatus())?.totals.active === 0, 3000, "cancel releases slot");
	}, 20_000);

	it("attachQueueToProvider wires lease mode for WebSocket and Bedrock APIs", async () => {
		const agentDir = freshAgentDir();
		const profile: EndpointProfile = {
			id: "codex-profile",
			name: "Codex",
			enabled: true,
			api: "openai-codex-responses",
			baseUrl: "https://chatgpt.com/backend-api",
			discovery: { mode: "endpoint", modelsPath: "/models" },
			modelPolicy: { mode: "includeAll", exclude: [] },
			queue: {
				enabled: true,
				maxConcurrent: 1,
				maxQueueSize: 10,
				queueTimeoutMs: 60_000,
				strategy: "fifo",
				retryOnBusy: true,
				maxRetries: 1,
				retryDelayMs: 50,
			},
		};
		const provider: ProviderConfig = {
			api: "openai-codex-responses",
			baseUrl: "https://chatgpt.com/backend-api",
			models: [],
		};
		const attached = await attachQueueToProvider({ providerId: "codex-profile", profile, providerConfig: provider, agentDir, startDaemon: false });
		expect(attached.queued).toBe(true);
		expect(attached.diagnostics).toEqual([]);
		expect(typeof (attached.config as { streamSimple?: unknown }).streamSimple).toBe("function");
		expect(attached.config.api).toBe("openai-codex-responses");
	}, 20_000);
});
