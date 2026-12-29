import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { attachQueueToProvider } from "../src/queue-runtime.js";
import { SchedulerRuntime, stopDaemon, stopDaemonForTests, type ClientRouteSpec } from "../src/scheduler/client.js";
import type { SchedulerQueuePolicy } from "../src/scheduler/protocol.js";
import { getLiveDaemonState, getSchedulerPaths, readDaemonState, verifyDaemonIdentity } from "../src/scheduler/state.js";
import type { EndpointProfile, ProviderConfig } from "../src/types.js";
import { deferred, sleep, startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const here = dirname(fileURLToPath(import.meta.url));
const childScript = join(here, "helpers", "queue-child.ts");
const cleanupDirs: string[] = [];
const cleanupMocks: MockUpstream[] = [];

afterEach(async () => {
	for (const mock of cleanupMocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of cleanupDirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
});

function freshAgentDir(prefix = "bpx-queue-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanupDirs.push(dir);
	return dir;
}

async function mockUpstream(options: Parameters<typeof startMockUpstream>[0] = {}): Promise<MockUpstream> {
	const mock = await startMockUpstream(options);
	cleanupMocks.push(mock);
	return mock;
}

function testPolicy(overrides: Partial<SchedulerQueuePolicy> = {}): SchedulerQueuePolicy {
	return {
		maxConcurrent: 1,
		maxQueueSize: 64,
		queueTimeoutMs: 10_000,
		strategy: "fifo",
		retryOnBusy: true,
		maxRetries: 0,
		retryDelayMs: 50,
		...overrides,
	};
}

function route(profileId: string, upstreamBaseUrl: string, overrides: Partial<ClientRouteSpec> = {}): ClientRouteSpec {
	return {
		profileId,
		endpointApi: "openai-completions",
		upstreamBaseUrl,
		policy: testPolicy(),
		...overrides,
	};
}

function createRuntime(agentDir: string, routes: ClientRouteSpec[], idleTimeoutMs = 60_000): SchedulerRuntime {
	return new SchedulerRuntime({ paths: getSchedulerPaths(agentDir), routes, idleTimeoutMs, metadata: () => ({ project: "integration-test" }) });
}

interface ChildResult {
	code: number | null;
	stdout: string;
	stderr: string;
	json?: Record<string, unknown>;
}

function spawnChild(config: Record<string, unknown>): { child: ChildProcess; done: Promise<ChildResult> } {
	const child = spawn(process.execPath, [childScript], {
		env: { ...process.env, QUEUE_CHILD_CONFIG: JSON.stringify(config) },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const done = new Promise<ChildResult>((resolve) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
		}, 25_000);
		child.once("close", (code) => {
			clearTimeout(timer);
			let json: Record<string, unknown> | undefined;
			const lines = stdout.trim().split("\n").filter(Boolean);
			if (lines.length > 0) {
				try {
					json = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
				} catch {
					json = undefined;
				}
			}
			resolve({ code, stdout, stderr, json });
		});
	});
	return { child, done };
}

async function runChild(config: Record<string, unknown>): Promise<ChildResult> {
	const result = await spawnChild(config).done;
	if (result.code !== 0) throw new Error(`child failed (${result.code}): ${result.stderr}\n${result.stdout}`);
	return result;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await sleep(15);
	}
	throw new Error(`timed out waiting for ${label}`);
}

async function requestThrough(
	runtime: SchedulerRuntime,
	url: string,
	options: { body?: string; model?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<{ status: number; text: string; json?: Record<string, unknown>; headers: Headers }> {
	const fetchFn = runtime.createFetch({ model: options.model ?? "test-model" });
	const response = await fetchFn(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...(options.headers ?? {}) },
		body: options.body ?? JSON.stringify({ model: options.model ?? "test-model", messages: [{ role: "user", content: "hi" }] }),
		signal: options.signal,
	});
	const text = await response.text();
	let json: Record<string, unknown> | undefined;
	try {
		json = JSON.parse(text) as Record<string, unknown>;
	} catch {
		json = undefined;
	}
	return { status: response.status, text, json, headers: response.headers };
}

describe("cross-process queue integration", () => {
	it("1. five separate Node processes sharing a limit of 1 produce peak upstream concurrency 1", async () => {
		const upstream = await mockUpstream({ hardLimit: 1, delayMs: 220 });
		const agentDir = freshAgentDir();
		const config = {
			agentDir,
			profileId: "baudwell",
			upstreamBaseUrl: upstream.baseUrl,
			policy: testPolicy({ maxConcurrent: 1, maxQueueSize: 32, queueTimeoutMs: 15_000 }),
			requests: [{ url: `${upstream.baseUrl}/chat/completions` }],
		};
		const results = await Promise.all(Array.from({ length: 5 }, () => runChild(config)));
		const payloads = results.map((result) => result.json as { results: Array<{ status: number }>; daemonPid: number });
		expect(payloads.every((payload) => payload.results[0]?.status === 200)).toBe(true);
		expect(new Set(payloads.map((payload) => payload.daemonPid)).size).toBe(1);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
		expect(upstream.stats.totalRequests).toBe(5);
	}, 30_000);

	it("2. ten separate requests sharing a limit of 3 never exceed peak concurrency 3", async () => {
		const upstream = await mockUpstream({ hardLimit: 3, delayMs: 260 });
		const agentDir = freshAgentDir();
		const config = {
			agentDir,
			profileId: "openscale",
			upstreamBaseUrl: upstream.baseUrl,
			policy: testPolicy({ maxConcurrent: 3, maxQueueSize: 32, queueTimeoutMs: 20_000 }),
			concurrent: true,
			requests: [{ url: `${upstream.baseUrl}/chat/completions` }, { url: `${upstream.baseUrl}/chat/completions` }],
		};
		const children = await Promise.all(Array.from({ length: 5 }, () => runChild(config)));
		for (const child of children) {
			const payload = child.json as { results: Array<{ status: number }> };
			expect(payload.results.map((item) => item.status)).toEqual([200, 200]);
		}
		expect(upstream.stats.totalRequests).toBe(10);
		expect(upstream.stats.peakConcurrency).toBe(3);
		expect(upstream.stats.hardLimitViolations).toBe(0);
	}, 30_000);

	it("3. two endpoints keep independent concurrency budgets", async () => {
		const shared = { active: 0, peak: 0 };
		const first = await mockUpstream({ sharedTracker: shared, delayMs: 220, hardLimit: 1 });
		const second = await mockUpstream({ sharedTracker: shared, delayMs: 220, hardLimit: 1 });
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("alpha", first.baseUrl), route("beta", second.baseUrl)]);
		const results = await Promise.all([
			requestThrough(runtime, `${first.baseUrl}/chat/completions`),
			requestThrough(runtime, `${first.baseUrl}/chat/completions`),
			requestThrough(runtime, `${second.baseUrl}/chat/completions`),
			requestThrough(runtime, `${second.baseUrl}/chat/completions`),
		]);
		expect(results.every((result) => result.status === 200)).toBe(true);
		expect(first.stats.peakConcurrency).toBe(1);
		expect(second.stats.peakConcurrency).toBe(1);
		expect(shared.peak).toBe(2);
	}, 20_000);

	it("4. two endpoint aliases sharing one concurrency group share the active budget", async () => {
		const shared = { active: 0, peak: 0 };
		const first = await mockUpstream({ sharedTracker: shared, delayMs: 180 });
		const second = await mockUpstream({ sharedTracker: shared, delayMs: 180 });
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("baudwell", first.baseUrl, { concurrencyGroup: "baudwell-main" }),
			route("baudwell-alias", second.baseUrl, { concurrencyGroup: "baudwell-main" }),
		]);
		const results = await Promise.all([
			requestThrough(runtime, `${first.baseUrl}/chat/completions`),
			requestThrough(runtime, `${first.baseUrl}/chat/completions`),
			requestThrough(runtime, `${second.baseUrl}/chat/completions`),
			requestThrough(runtime, `${second.baseUrl}/chat/completions`),
		]);
		expect(results.every((result) => result.status === 200)).toBe(true);
		expect(shared.peak).toBe(1);
		const status = await runtime.getStatus();
		expect(status?.groups).toHaveLength(1);
		expect(status?.groups[0]?.id).toBe("baudwell-main");
		expect(status?.groups[0]?.profileIds).toEqual(["baudwell", "baudwell-alias"]);
	}, 20_000);

	it("5. multiple models on one endpoint share the slot and report model metadata", async () => {
		// Gate the first request: a fixed 180ms delay raced the queueing of the
		// second model (status reads are IPC round-trips), so the slot sometimes
		// freed before anything waited.
		let releaseActive: () => void = () => undefined;
		const activeGate = new Promise<void>((resolve) => {
			releaseActive = resolve;
		});
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				await activeGate;
				ctx.sendJson(200, { choices: [{ message: { content: "ok" } }] });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const first = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "model-a" });
		await waitFor(() => upstream.stats.totalRequests === 1, 3000, "first upstream request");
		const second = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "model-b" });
		let results: Array<{ status: number }>;
		try {
			await waitFor(async () => (await runtime.getStatus())?.totals.waiting === 1, 15_000, "queued second model");
			const status = await runtime.getStatus();
			const group = status?.groups[0];
			expect(group?.active[0]?.model).toBe("model-a");
			expect(group?.waiting[0]?.model).toBe("model-b");
		} finally {
			releaseActive(); // always free the slot, even when an assertion above failed
		}
		results = await Promise.all([first, second]);
		expect(results.map((result) => result.status)).toEqual([200, 200]);
		expect(upstream.stats.requests.map((record) => (record.bodyText ? JSON.parse(record.bodyText).model : undefined))).toEqual(["model-a", "model-b"]);
		expect(upstream.stats.peakConcurrency).toBe(1);
	}, 20_000);

	it("6. queued request canceled before dispatch never reaches the upstream", async () => {
		// The active request holds the slot until the test releases it. A fixed
		// upstream delay raced the child's cold start: under parallel load the
		// slot sometimes freed before the child enqueued, so nothing ever waited.
		let releaseActive: () => void = () => undefined;
		const activeGate = new Promise<void>((resolve) => {
			releaseActive = resolve;
		});
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				await activeGate;
				ctx.sendJson(200, { choices: [{ message: { content: "ok" } }] });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl, { policy: testPolicy({ maxConcurrent: 1 }) })]);
		const active = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "active" });
		await waitFor(() => upstream.stats.totalRequests === 1, 3000, "active upstream request");
		const queuedChild = spawnChild({
			agentDir,
			profileId: "baudwell",
			upstreamBaseUrl: upstream.baseUrl,
			policy: testPolicy({ maxConcurrent: 1 }),
			requests: [{ url: `${upstream.baseUrl}/chat/completions`, model: "queued" }],
		});
		let childResult: Awaited<typeof queuedChild.done>;
		try {
			await waitFor(async () => (await runtime.getStatus())?.totals.waiting === 1, 15_000, "queued child request");
			const status = await runtime.getStatus();
			const queuedId = status?.groups[0]?.waiting[0]?.id;
			expect(queuedId).toBeTruthy();
			const cancelResult = await runtime.command("cancel", { requestId: queuedId, allowActive: false });
			expect(cancelResult.ok).toBe(true);
			childResult = await queuedChild.done;
		} finally {
			releaseActive(); // always free the slot, even when an assertion above failed
		}
		expect(childResult.code).toBe(0);
		const childPayload = childResult.json as { results: Array<{ status: number }> };
		expect(childPayload.results[0]?.status).toBe(503);
		expect(upstream.stats.totalRequests).toBe(1);
		expect((await active).status).toBe(200);
		const finalStatus = await runtime.getStatus();
		expect(finalStatus?.groups[0]?.stats.canceled).toBe(1);
	}, 20_000);

	it("7. active streaming request canceled halfway through releases its slot", async () => {
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				const chunks = Array.from({ length: 12 }, (_, index) => `data: {"chunk":${index}}\n\n`);
				await ctx.streamChunks(chunks, 60, { "content-type": "text/event-stream" });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const fetchFn = runtime.createFetch({ model: "stream-model" });
		const response = await fetchFn(`${upstream.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "stream-model" }) });
		const reader = response.body!.getReader();
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toContain("chunk");
		const status = await runtime.getStatus();
		const activeId = status?.groups[0]?.active[0]?.id;
		expect(activeId).toBeTruthy();
		const cancel = await runtime.command("cancel", { requestId: activeId, allowActive: true });
		expect(cancel.ok).toBe(true);
		await reader.cancel().catch(() => undefined);
		await waitFor(async () => (await runtime.getStatus())?.totals.active === 0, 3000, "active slot released after cancel");
		const finalStatus = await runtime.getStatus();
		expect(finalStatus?.groups[0]?.stats.canceled).toBe(1);
		upstream.setHandler(undefined);
		const next = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "next" });
		expect(next.status).toBe(200);
	}, 20_000);

	it("8. queue timeout returns without forwarding the request", async () => {
		const upstream = await mockUpstream({ delayMs: 300 });
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl, { policy: testPolicy({ maxConcurrent: 1, queueTimeoutMs: 90 }) })]);
		const active = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "active" });
		await waitFor(() => upstream.stats.totalRequests === 1, 3000, "active upstream request");
		const timedOut = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "timeout" });
		expect(timedOut.status).toBe(504);
		expect(timedOut.json).toMatchObject({ error: { type: "queue_timeout" } });
		expect(upstream.stats.totalRequests).toBe(1);
		expect((await active).status).toBe(200);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.timedOut).toBe(1);
	}, 20_000);

	it("9. queue overflow rejects locally with queue_full", async () => {
		const upstream = await mockUpstream({ delayMs: 300 });
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl, { policy: testPolicy({ maxConcurrent: 1, maxQueueSize: 1 }) })]);
		const active = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "active" });
		await waitFor(() => upstream.stats.totalRequests === 1, 3000, "active upstream request");
		const queued = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "queued" });
		await waitFor(async () => (await runtime.getStatus())?.totals.waiting === 1, 3000, "one queued request");
		const overflow = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "overflow" });
		expect(overflow.status).toBe(429);
		expect(overflow.json).toMatchObject({ error: { type: "queue_full" } });
		expect(upstream.stats.totalRequests).toBeLessThanOrEqual(2);
		expect((await active).status).toBe(200);
		expect((await queued).status).toBe(200);
		expect(upstream.stats.totalRequests).toBe(2);
	}, 20_000);

	it("10. HTTP 429 with Retry-After is retried after the delay and then succeeds", async () => {
		let calls = 0;
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) {
					ctx.sendJson(429, { message: "Your stream is busy with another request.", type: "invalid_request_error", code: 429 }, { "retry-after": "1" });
					return;
				}
				ctx.sendJson(200, { ok: true, attempt: calls });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("baudwell", upstream.baseUrl, { policy: testPolicy({ maxConcurrent: 1, retryOnBusy: true, maxRetries: 1, retryDelayMs: 50, queueTimeoutMs: 8000 }) }),
		]);
		const startedAt = Date.now();
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		const elapsed = Date.now() - startedAt;
		expect(result.status).toBe(200);
		expect(result.json).toMatchObject({ ok: true, attempt: 2 });
		expect(elapsed).toBeGreaterThanOrEqual(950);
		expect(upstream.stats.totalRequests).toBe(2);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(1);
		expect(status?.groups[0]?.stats.retried).toBe(1);
	}, 20_000);

	it("10b. HTTP 429 OpenScale agent-slot busy body is retried and succeeds", async () => {
		let calls = 0;
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) {
					ctx.sendJson(429, {
						error: {
							message: "Every agent your Lite plan runs at once is busy, extra agent slots included. Retry shortly, or run more at once on a bigger plan: https://app.openscale.so/app/unlimited",
							type: "rate_limit_error",
						},
					});
					return;
				}
				ctx.sendJson(200, { ok: true, attempt: calls });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("openscale", upstream.baseUrl, { policy: testPolicy({ maxConcurrent: 1, retryOnBusy: true, maxRetries: 1, retryDelayMs: 50, queueTimeoutMs: 8000 }) }),
		]);
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		expect(result.status).toBe(200);
		expect(result.json).toMatchObject({ ok: true, attempt: 2 });
		expect(upstream.stats.totalRequests).toBe(2);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(1);
		expect(status?.groups[0]?.stats.retried).toBe(1);
	}, 20_000);

	it("11. permanent quota exhaustion is not retried indefinitely", async () => {
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				ctx.sendJson(429, { error: { message: "Monthly quota exceeded for this plan", code: "insufficient_quota" } }, { "retry-after": "1" });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("baudwell", upstream.baseUrl, { policy: testPolicy({ maxConcurrent: 1, retryOnBusy: true, maxRetries: 5, retryDelayMs: 10 }) }),
		]);
		const startedAt = Date.now();
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		const elapsed = Date.now() - startedAt;
		expect(result.status).toBe(429);
		expect(result.text).toMatch(/quota/i);
		expect(upstream.stats.totalRequests).toBe(1);
		expect(elapsed).toBeLessThan(1500);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.retried).toBe(0);
		expect(status?.groups[0]?.stats.upstream429).toBe(1);
	}, 20_000);

	it("12. simultaneous daemon startup from multiple processes yields one healthy daemon", async () => {
		const agentDir = freshAgentDir();
		const config = {
			agentDir,
			profileId: "startup",
			upstreamBaseUrl: "http://127.0.0.1:9/v1",
			policy: testPolicy(),
			ensureOnly: true,
		};
		const results = await Promise.all(Array.from({ length: 5 }, () => runChild(config)));
		const payloads = results.map((result) => result.json as { pid: number; instanceId: string; socketPath: string; tokenLength: number });
		expect(new Set(payloads.map((payload) => payload.pid)).size).toBe(1);
		expect(new Set(payloads.map((payload) => payload.instanceId)).size).toBe(1);
		expect(new Set(payloads.map((payload) => payload.socketPath)).size).toBe(1);
		expect(payloads[0]?.tokenLength).toBe(64);
		const paths = getSchedulerPaths(agentDir);
		const live = await getLiveDaemonState(paths);
		expect(live?.pid).toBe(payloads[0]?.pid);
	}, 30_000);

	it("13. a client process killed mid-inference does not leak its slot", async () => {
		let firstCall = true;
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				if (firstCall) {
					firstCall = false;
					await ctx.streamChunks(Array.from({ length: 30 }, (_, index) => `data: {"chunk":${index}}\n\n`), 60, { "content-type": "text/event-stream" });
					return;
				}
				ctx.sendJson(200, { ok: true });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const handle = spawnChild({
			agentDir,
			profileId: "baudwell",
			upstreamBaseUrl: upstream.baseUrl,
			policy: testPolicy(),
			requests: [{ url: `${upstream.baseUrl}/chat/completions`, model: "long" }],
		});
		await waitFor(() => upstream.stats.totalRequests === 1 && upstream.stats.active === 1, 5000, "killed client request active");
		handle.child.kill("SIGKILL");
		await handle.done;
		await waitFor(async () => {
			const status = await runtime.getStatus();
			return status?.totals.active === 0 && status.totals.waiting === 0 && upstream.stats.active === 0;
		}, 4000, "slot released after client kill");
		const next = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "after-kill" });
		expect(next.status).toBe(200);
	}, 20_000);

	it("14. scheduler crash is recovered on the next request", async () => {
		const upstream = await mockUpstream({ delayMs: 30 });
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const first = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		expect(first.status).toBe(200);
		const paths = getSchedulerPaths(agentDir);
		const before = await getLiveDaemonState(paths);
		expect(before).toBeTruthy();
		process.kill(before!.pid, "SIGKILL");
		await waitFor(() => {
			try {
				process.kill(before!.pid, 0);
				return false;
			} catch {
				return true;
			}
		}, 3000, "daemon process dead");
		const second = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		expect(second.status).toBe(200);
		const after = await getLiveDaemonState(paths);
		expect(after).toBeTruthy();
		expect(after!.pid).not.toBe(before!.pid);
		expect(after!.instanceId).not.toBe(before!.instanceId);
		expect(upstream.stats.totalRequests).toBe(2);
	}, 20_000);

	it("15. re-registering routes while a request is active keeps the active slot and limit intact", async () => {
		const upstream = await mockUpstream({ delayMs: 220 });
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const active = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "active" });
		await waitFor(() => upstream.stats.totalRequests === 1, 3000, "active request before refresh");
		// Simulate a provider refresh re-registering the route while inference runs.
		const refreshedRuntime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		await refreshedRuntime.ensureReady();
		const second = requestThrough(refreshedRuntime, `${upstream.baseUrl}/chat/completions`, { model: "after-refresh" });
		await sleep(60);
		const status = await refreshedRuntime.getStatus();
		expect(status?.groups).toHaveLength(1);
		expect(status?.groups[0]?.activeCount).toBe(1);
		const results = await Promise.all([active, second]);
		expect(results.map((result) => result.status)).toEqual([200, 200]);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.totalRequests).toBe(2);
	}, 20_000);

	it("16. SSE streaming preserves chunks without full-response buffering", async () => {
		const gate = deferred<void>();
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				ctx.record.status = 200;
				ctx.res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
				ctx.res.write('data: {"chunk":"first"}\n\n');
				await gate.promise;
				ctx.res.write('data: {"chunk":"second"}\n\n');
				ctx.record.finishedAt = Date.now();
				ctx.res.end();
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const fetchFn = runtime.createFetch({ model: "sse-model" });
		const response = await fetchFn(`${upstream.baseUrl}/chat/completions?stream=1&foo=bar`, { method: "POST", body: JSON.stringify({ model: "sse-model" }) });
		const reader = response.body!.getReader();
		const firstChunk = await Promise.race([
			reader.read(),
			sleep(1500).then(() => {
				throw new Error("first SSE chunk was buffered until the upstream finished");
			}),
		]);
		expect(new TextDecoder().decode(firstChunk.value)).toContain("first");
		expect(upstream.stats.requests[0]?.url).toBe("/v1/chat/completions?stream=1&foo=bar");
		expect(upstream.stats.requests[0]?.finishedAt).toBeUndefined();
		gate.resolve();
		let rest = "";
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			rest += new TextDecoder().decode(next.value);
		}
		expect(rest).toContain("second");
		expect(upstream.stats.requests[0]?.finishedAt).toBeDefined();
		expect((await runtime.getStatus())?.groups[0]?.stats.completed).toBe(1);
	}, 20_000);

	it("17. queue disabled leaves provider registration and behavior unchanged", async () => {
		const agentDir = freshAgentDir();
		const paths = getSchedulerPaths(agentDir);
		const profile: EndpointProfile = {
			id: "legacy",
			enabled: true,
			name: "Legacy",
			api: "openai-completions",
			baseUrl: "https://legacy.example.com/v1",
			discovery: { mode: "endpoint", modelsPath: "/models" },
			modelPolicy: { mode: "includeAll", exclude: [] },
		};
		const providerConfig: ProviderConfig = {
			name: "Legacy",
			baseUrl: "https://legacy.example.com/v1",
			api: "openai-completions",
			apiKey: "unused",
			models: [{ id: "m1", name: "m1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
		};
		const attached = await attachQueueToProvider({ providerId: "legacy", profile, providerConfig, paths });
		expect(attached.queued).toBe(false);
		expect(attached.config).toBe(providerConfig);
		expect(attached.config).not.toHaveProperty("streamSimple");
		expect(existsSync(paths.state)).toBe(false);
	}, 10_000);

	it("18. repeated client loads share one daemon without duplicating schedulers", async () => {
		const upstream = await mockUpstream({ delayMs: 30 });
		const agentDir = freshAgentDir();
		const children = await Promise.all([
			runChild({ agentDir, profileId: "baudwell", upstreamBaseUrl: upstream.baseUrl, policy: testPolicy(), ensureOnly: true }),
			runChild({ agentDir, profileId: "baudwell", upstreamBaseUrl: upstream.baseUrl, policy: testPolicy(), ensureOnly: true }),
		]);
		const pids = children.map((child) => (child.json as { pid: number }).pid);
		expect(new Set(pids).size).toBe(1);
		const first = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const second = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const state1 = await first.ensureReady();
		const state2 = await second.ensureReady();
		expect(state2.instanceId).toBe(state1.instanceId);
		expect(state2.pid).toBe(state1.pid);
		const results = await Promise.all([
			requestThrough(first, `${upstream.baseUrl}/chat/completions`),
			requestThrough(second, `${upstream.baseUrl}/chat/completions`),
		]);
		expect(results.map((result) => result.status)).toEqual([200, 200]);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect((await first.getStatus())?.groups).toHaveLength(1);
	}, 20_000);

	it("19. credentials are forwarded upstream but never leak into logs or diagnostics", async () => {
		const sentinel = "sk-bpx-sentinel-secret-key-1234567890";
		const upstream = await mockUpstream({ delayMs: 20 });
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("baudwell", upstream.baseUrl)]);
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, {
			headers: { authorization: `Bearer ${sentinel}`, "x-custom-token": sentinel },
		});
		expect(result.status).toBe(200);
		const received = upstream.stats.requests[0]?.headers;
		expect(received?.authorization).toBe(`Bearer ${sentinel}`);
		expect(received?.["x-custom-token"]).toBe(sentinel);
		const status = await runtime.getStatus();
		const statusJson = JSON.stringify(status);
		expect(statusJson).not.toContain(sentinel);
		const paths = getSchedulerPaths(agentDir);
		const logText = existsSync(paths.log) ? readFileSync(paths.log, "utf8") : "";
		expect(logText).not.toContain(sentinel);
		const state = readDaemonState(paths);
		expect(JSON.stringify(state)).not.toContain(sentinel);
		// Route registration and control responses carry no credentials either.
		const command = await runtime.command("pause", { endpointId: "baudwell" });
		expect(JSON.stringify(command)).not.toContain(sentinel);
		await runtime.command("resume", { endpointId: "baudwell" });
	}, 20_000);

	it("20. large request bodies under concurrent load arrive intact and never exceed the limit", async () => {
		const upstream = await mockUpstream({ delayMs: 160 });
		const agentDir = freshAgentDir();
		const bodyFiles = Array.from({ length: 4 }, (_, index) => {
			const filler = `${index}`.repeat(300_000);
			const body = JSON.stringify({ model: "large-model", messages: [{ role: "user", content: filler }] });
			// Bodies are passed via files rather than env vars: Linux caps a single
			// environment string at 128 KiB (E2BIG).
			const file = join(agentDir, `large-body-${index}.json`);
			writeFileSync(file, body, "utf8");
			return { file, hash: createHash("sha256").update(body).digest("hex") };
		});
		const expectedHashes = bodyFiles.map((item) => item.hash);
		const results = await Promise.all(
			bodyFiles.map(async (item) => {
				const child = await runChild({
					agentDir,
					profileId: "large",
					upstreamBaseUrl: upstream.baseUrl,
					policy: testPolicy({ maxConcurrent: 2, maxQueueSize: 16, queueTimeoutMs: 20_000 }),
					requests: [{ url: `${upstream.baseUrl}/chat/completions`, bodyFile: item.file, model: "large-model" }],
				});
				return child.json as { results: Array<{ status: number; bodyText?: string }> };
			}),
		);
		expect(results.every((result) => result.results[0]?.status === 200)).toBe(true);
		expect(upstream.stats.peakConcurrency).toBeLessThanOrEqual(2);
		expect(upstream.stats.totalRequests).toBe(4);
		const receivedHashes = upstream.stats.requests.map((record) => record.bodySha256).sort();
		expect(receivedHashes).toEqual([...expectedHashes].sort());
		expect(upstream.stats.requests.every((record) => record.bodyLength > 300_000)).toBe(true);
	}, 30_000);

	it("upstream disconnect mid-response releases the slot for the next request", async () => {
		let calls = 0;
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) {
					ctx.res.writeHead(200, { "content-type": "text/event-stream" });
					ctx.res.write('data: {"partial":true}\n\n');
					await sleep(40);
					ctx.res.destroy();
					return;
				}
				ctx.sendJson(200, { ok: true });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("disconnect", upstream.baseUrl)]);
		const fetchFn = runtime.createFetch({ model: "disconnect-model" });
		try {
			const broken = await fetchFn(`${upstream.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "disconnect-model" }) });
			await broken.text();
		} catch {
			// stream failure is expected
		}
		await waitFor(async () => (await runtime.getStatus())?.totals.active === 0, 3000, "slot released after upstream disconnect");
		const next = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		expect(next.status).toBe(200);
		expect(next.json).toMatchObject({ ok: true });
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.completed).toBeGreaterThanOrEqual(1);
		expect(status?.groups[0]?.activeCount).toBe(0);
	}, 20_000);

	it("AbortSignal after response headers cancels the active stream and lets a queued request proceed", async () => {
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				const chunks = Array.from({ length: 20 }, (_, index) => `data: {"chunk":${index}}\n\n`);
				await ctx.streamChunks(chunks, 80, { "content-type": "text/event-stream" });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("abort", upstream.baseUrl)]);
		const fetchFn = runtime.createFetch({ model: "abort-model" });
		const controller = new AbortController();
		const firstResponse = await fetchFn(`${upstream.baseUrl}/chat/completions`, {
			method: "POST",
			body: JSON.stringify({ model: "abort-model" }),
			signal: controller.signal,
		});
		const reader = firstResponse.body!.getReader();
		const firstChunk = await reader.read();
		expect(new TextDecoder().decode(firstChunk.value)).toContain("chunk");
		const second = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "queued-after-abort" });
		await waitFor(async () => (await runtime.getStatus())?.totals.waiting === 1, 3000, "queued request while first streams");
		controller.abort();
		await reader.cancel().catch(() => undefined);
		const secondResult = await second;
		expect(secondResult.status).toBe(200);
		await waitFor(async () => {
			const status = await runtime.getStatus();
			return status?.totals.active === 0 && status.totals.waiting === 0;
		}, 3000, "slot released after AbortSignal");
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.canceled).toBe(1);
		expect(status?.groups[0]?.stats.completed).toBe(1);
		expect(upstream.stats.peakConcurrency).toBe(1);
	}, 20_000);

	it("upstream 401 is forwarded once and never retried as a scheduler auth failure", async () => {
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				ctx.sendJson(401, { error: { message: "invalid api key", type: "authentication_error" } });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [route("auth", upstream.baseUrl)]);
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		expect(result.status).toBe(401);
		expect(result.text).toMatch(/invalid api key/i);
		expect(upstream.stats.totalRequests).toBe(1);
	}, 20_000);

	it("rejects a stale cached socket before transmitting provider credentials", async () => {
		const upstream = await mockUpstream({ delayMs: 20 });
		const agentDir = freshAgentDir();
		const paths = getSchedulerPaths(agentDir);
		const runtime = createRuntime(agentDir, [route("stale-port", upstream.baseUrl)]);
		const first = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		expect(first.status).toBe(200);
		const stale = await getLiveDaemonState(paths);
		expect(stale).toBeTruthy();
		process.kill(stale!.pid, "SIGKILL");
		await waitFor(() => {
			try {
				process.kill(stale!.pid, 0);
				return false;
			} catch {
				return true;
			}
		}, 3000, "old daemon dead");
		const fakeRequests: Array<{ url?: string; headers: Record<string, string | string[] | undefined> }> = [];
		const fake = createServer((req, res) => {
			fakeRequests.push({ url: req.url, headers: req.headers });
			req.resume();
			req.on("end", () => {
				if (req.url === "/v1/challenge") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ mac: "00".repeat(32) }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
			});
		});
		const staleSocket = stale!.socketPath!;
		try {
			unlinkSync(staleSocket);
		} catch {
			// already gone (Windows named pipes are not filesystem entries)
		}
		await new Promise<void>((resolve, reject) => {
			const tryListen = (attemptsLeft: number) => {
				const onError = (error: NodeJS.ErrnoException) => {
					if (attemptsLeft > 0 && (error.code === "EADDRINUSE" || error.code === "EPERM" || error.code === "EACCES")) {
						setTimeout(() => tryListen(attemptsLeft - 1), 50);
						return;
					}
					reject(error);
				};
				fake.once("error", onError);
				fake.listen(staleSocket, () => {
					fake.removeListener("error", onError);
					resolve();
				});
			};
			tryListen(60);
		});
		try {
			if (process.platform === "win32") {
				// A named pipe cannot be unlinked and rebound by a fresh daemon while
				// the fake listener still owns the name. Prove the HMAC identity check
				// rejects it without sending credentials, then close the fake and let
				// the replacement daemon bind the freed pipe.
				expect(await verifyDaemonIdentity(stale!, 1200)).toBe(false);
				expect(fakeRequests.some((request) => request.url === "/v1/challenge")).toBe(true);
				expect(fakeRequests.every((request) => !request.headers.authorization && !request.headers["x-bpx-scheduler-token"])).toBe(true);
			}
			if (process.platform === "win32") {
				await new Promise<void>((resolve) => fake.close(() => resolve()));
				await sleep(50);
				const recovered = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, {
					headers: { authorization: "Bearer sk-stale-port-sentinel" },
				});
				expect(recovered.status).toBe(200);
			} else {
				try {
					const recovered = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, {
						headers: { authorization: "Bearer sk-stale-port-sentinel" },
					});
					expect(recovered.status).toBe(200);
				} finally {
					await new Promise<void>((resolve) => fake.close(() => resolve()));
				}
				expect(fakeRequests.some((request) => request.url === "/v1/challenge")).toBe(true);
				expect(fakeRequests.every((request) => !request.headers.authorization && !request.headers["x-bpx-scheduler-token"])).toBe(true);
			}
		} finally {
			if (fake.listening) await new Promise<void>((resolve) => fake.close(() => resolve()));
		}
		const fresh = await getLiveDaemonState(paths);
		expect(fresh?.pid).not.toBe(stale?.pid);
	}, 20_000);

	it("simultaneous recovery from stale daemon state yields a single healthy daemon", async () => {
		const upstream = await mockUpstream({ delayMs: 20 });
		const agentDir = freshAgentDir();
		const paths = getSchedulerPaths(agentDir);
		const runtime = createRuntime(agentDir, [route("stale-start", upstream.baseUrl)]);
		expect((await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`)).status).toBe(200);
		const old = await getLiveDaemonState(paths);
		expect(old).toBeTruthy();
		process.kill(old!.pid, "SIGKILL");
		await waitFor(() => {
			try {
				process.kill(old!.pid, 0);
				return false;
			} catch {
				return true;
			}
		}, 3000, "old daemon dead before stale startup");
		const results = await Promise.all(
			Array.from({ length: 5 }, () =>
				runChild({ agentDir, profileId: "stale-start", upstreamBaseUrl: upstream.baseUrl, policy: testPolicy(), ensureOnly: true }),
			),
		);
		const payloads = results.map((result) => result.json as { pid: number; instanceId: string });
		expect(new Set(payloads.map((payload) => payload.pid)).size).toBe(1);
		expect(payloads[0]?.pid).not.toBe(old?.pid);
		expect(new Set(payloads.map((payload) => payload.instanceId)).size).toBe(1);
		const newState = await getLiveDaemonState(paths);
		expect(newState?.pid).toBe(payloads[0]?.pid);
	}, 30_000);

	it("bounds hung upstream requests with the upstream idle timeout", async () => {
		const previous = process.env.BPX_SCHEDULER_UPSTREAM_IDLE_MS;
		process.env.BPX_SCHEDULER_UPSTREAM_IDLE_MS = "180";
		try {
			const upstream = await mockUpstream({
				handler: async (ctx) => {
					await new Promise<void>((resolve) => {
						ctx.res.once("close", () => resolve());
						ctx.res.once("finish", () => resolve());
					});
				},
			});
			const agentDir = freshAgentDir();
			const runtime = createRuntime(agentDir, [route("hung", upstream.baseUrl)]);
			const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
			expect(result.status).toBe(504);
			expect(result.json).toMatchObject({ error: { type: "upstream_timeout" } });
			await waitFor(async () => (await runtime.getStatus())?.totals.active === 0, 3000, "slot released after upstream timeout");
		} finally {
			if (previous === undefined) delete process.env.BPX_SCHEDULER_UPSTREAM_IDLE_MS;
			else process.env.BPX_SCHEDULER_UPSTREAM_IDLE_MS = previous;
		}
	}, 20_000);

	it("persists aggregate queue stats across daemon restarts and clears them on reset-stats", async () => {
		const upstream = await mockUpstream({ delayMs: 40 });
		const agentDir = freshAgentDir();
		const paths = getSchedulerPaths(agentDir);
		const runtime = createRuntime(agentDir, [route("persist", upstream.baseUrl)]);
		const results = await Promise.all([
			requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { body: JSON.stringify({ model: "private-model-id" }) }),
			requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { body: JSON.stringify({ model: "private-model-id" }) }),
		]);
		expect(results.map((result) => result.status)).toEqual([200, 200]);
		let status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.completed).toBe(2);
		expect(status?.groups[0]?.stats.waitSamples).toBe(2);
		expect(await stopDaemon(paths)).toBe(true);
		expect(existsSync(paths.stats)).toBe(true);
		const persistedRaw = readFileSync(paths.stats, "utf8");
		expect(persistedRaw).not.toContain("private-model-id");
		expect(persistedRaw).not.toContain("integration-test");
		expect(persistedRaw).not.toContain("/chat/completions");
		// A replacement daemon restores counters when the route registers again.
		const restarted = createRuntime(agentDir, [route("persist", upstream.baseUrl)]);
		status = await restarted.getStatus();
		expect(status).toBeUndefined();
		const third = await requestThrough(restarted, `${upstream.baseUrl}/chat/completions`);
		expect(third.status).toBe(200);
		status = await restarted.getStatus();
		expect(status?.groups[0]?.stats.completed).toBe(3);
		expect(status?.groups[0]?.stats.avgWaitMs).toBeGreaterThanOrEqual(0);
		// reset-stats clears live and persisted counters for the next daemon.
		const reset = await restarted.command("reset-stats", { endpointId: "persist" });
		expect(reset.ok).toBe(true);
		expect(await stopDaemon(paths)).toBe(true);
		const resetRuntime = createRuntime(agentDir, [route("persist", upstream.baseUrl)]);
		const afterReset = await requestThrough(resetRuntime, `${upstream.baseUrl}/chat/completions`);
		expect(afterReset.status).toBe(200);
		status = await resetRuntime.getStatus();
		expect(status?.groups[0]?.stats.completed).toBe(1);
		expect(status?.groups[0]?.stats.waitSamples).toBe(1);
	}, 30_000);

	it("upstream ECONNRESET before headers is retried immediately with the same body", async () => {
		let calls = 0;
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) {
					ctx.req.socket.destroy();
					return;
				}
				ctx.sendJson(200, { ok: true, attempt: calls, bodySha256: ctx.record.bodySha256 });
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("reset-retry", upstream.baseUrl, {
				policy: testPolicy({ maxConcurrent: 1, retryOnBusy: true, maxRetries: 1, retryDelayMs: 0, queueTimeoutMs: 8000 }),
			}),
		]);
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, {
			model: "reset-model",
			body: JSON.stringify({ model: "reset-model", messages: [{ role: "user", content: "same body" }] }),
		});
		expect(result.status).toBe(200);
		expect(result.json).toMatchObject({ ok: true, attempt: 2 });
		expect(upstream.stats.totalRequests).toBe(2);
		expect(upstream.stats.requests[0]?.bodySha256).toBe(upstream.stats.requests[1]?.bodySha256);
		expect(upstream.stats.requests[0]?.bodyLength).toBeGreaterThan(0);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(0);
		expect(status?.groups[0]?.stats.retried).toBe(1);
		expect(status?.groups[0]?.stats.completed).toBe(1);
		expect(status?.totals.active).toBe(0);
	}, 20_000);

	it("persistent upstream resets exhaust maxRetries and surface the 502 after 1 + maxRetries attempts", async () => {
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				ctx.req.socket.destroy();
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("reset-fail", upstream.baseUrl, {
				policy: testPolicy({ maxConcurrent: 1, retryOnBusy: true, maxRetries: 2, retryDelayMs: 0, queueTimeoutMs: 8000 }),
			}),
		]);
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "reset-model" });
		expect(result.status).toBe(502);
		expect(result.json).toMatchObject({ error: { type: "upstream_error" } });
		expect(String((result.json?.error as { message?: string } | undefined)?.message)).toContain("upstream connection failed");
		expect(upstream.stats.totalRequests).toBe(3);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(0);
		expect(status?.groups[0]?.stats.retried).toBe(2);
		expect(status?.groups[0]?.stats.failed).toBe(1);
		expect(status?.totals.active).toBe(0);
		expect(status?.totals.waiting).toBe(0);
	}, 20_000);

	it.each([
		["retryOnBusy false", { retryOnBusy: false, maxRetries: 3, retryDelayMs: 0 }],
		["maxRetries 0", { retryOnBusy: true, maxRetries: 0, retryDelayMs: 0 }],
	] as const)("disabled retries (%s) produce one upstream attempt and then a 502", async (_label, overrides) => {
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				ctx.req.socket.destroy();
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("reset-off", upstream.baseUrl, {
				policy: testPolicy({ maxConcurrent: 1, ...overrides }),
			}),
		]);
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "off" });
		expect(result.status).toBe(502);
		expect(result.json).toMatchObject({ error: { type: "upstream_error" } });
		expect(upstream.stats.totalRequests).toBe(1);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(0);
		expect(status?.groups[0]?.stats.retried).toBe(0);
		expect(status?.groups[0]?.stats.failed).toBe(1);
		expect(status?.totals.active).toBe(0);
		expect(status?.totals.waiting).toBe(0);
	}, 20_000);

	it("a 429 followed by a reset consumes the same retry budget", async () => {
		let calls = 0;
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) {
					ctx.sendJson(429, { message: "Your stream is busy with another request.", type: "invalid_request_error", code: 429 }, { "retry-after": "0" });
					return;
				}
				ctx.req.socket.destroy();
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("mixed-retry", upstream.baseUrl, {
				policy: testPolicy({ maxConcurrent: 1, retryOnBusy: true, maxRetries: 1, retryDelayMs: 0, queueTimeoutMs: 8000 }),
			}),
		]);
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "mixed" });
		expect(result.status).toBe(502);
		expect(upstream.stats.totalRequests).toBe(2);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.upstream429).toBe(1);
		expect(status?.groups[0]?.stats.retried).toBe(1);
		expect(status?.groups[0]?.stats.failed).toBe(1);
	}, 20_000);

	it("client cancellation during retry backoff prevents redispatch", async () => {
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				ctx.req.socket.destroy();
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("cancel-backoff", upstream.baseUrl, {
				policy: testPolicy({ maxConcurrent: 1, retryOnBusy: true, maxRetries: 1, retryDelayMs: 500, queueTimeoutMs: 8000 }),
			}),
		]);
		const controller = new AbortController();
		const pending = requestThrough(runtime, `${upstream.baseUrl}/chat/completions`, { model: "cancel", signal: controller.signal });
		await waitFor(() => upstream.stats.totalRequests === 1, 3000, "first upstream attempt");
		await waitFor(async () => (await runtime.getStatus())?.totals.waiting === 1, 3000, "retry waiting in cooldown");
		controller.abort();
		await pending.catch(() => undefined);
		await waitFor(async () => (await runtime.getStatus())?.totals.waiting === 0, 3000, "canceled retry removed");
		await sleep(600);
		expect(upstream.stats.totalRequests).toBe(1);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.canceled).toBe(1);
		expect(status?.groups[0]?.stats.retried).toBe(1);
	}, 20_000);

	it("a reset after SSE headers/content releases the slot and never replays", async () => {
		const upstream = await mockUpstream({
			handler: async (ctx) => {
				ctx.res.writeHead(200, { "content-type": "text/event-stream" });
				ctx.res.write('data: {"partial":true}\n\n');
				await sleep(40);
				ctx.res.destroy();
			},
		});
		const agentDir = freshAgentDir();
		const runtime = createRuntime(agentDir, [
			route("stream-reset", upstream.baseUrl, {
				policy: testPolicy({ maxConcurrent: 1, retryOnBusy: true, maxRetries: 2, retryDelayMs: 0 }),
			}),
		]);
		const fetchFn = runtime.createFetch({ model: "stream-model" });
		try {
			const broken = await fetchFn(`${upstream.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "stream-model" }) });
			await broken.text();
		} catch {
			// stream failure is expected
		}
		await waitFor(async () => (await runtime.getStatus())?.totals.active === 0, 3000, "slot released after stream reset");
		expect(upstream.stats.totalRequests).toBe(1);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.retried).toBe(0);
		expect(status?.groups[0]?.stats.failed).toBe(1);
	}, 20_000);

	it("daemon shuts down after configured inactivity when idle, not while active", async () => {
		const upstream = await mockUpstream({ delayMs: 40 });
		const agentDir = freshAgentDir();
		const paths = getSchedulerPaths(agentDir);
		const runtime = createRuntime(agentDir, [route("idle", upstream.baseUrl)], 1200);
		const result = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		expect(result.status).toBe(200);
		const state = await getLiveDaemonState(paths);
		expect(state).toBeTruthy();
		await waitFor(async () => (await getLiveDaemonState(paths, 300)) === undefined, 6000, "daemon idle shutdown");
		expect(existsSync(paths.state)).toBe(false);
		// A later request transparently starts a fresh daemon.
		const again = await requestThrough(runtime, `${upstream.baseUrl}/chat/completions`);
		expect(again.status).toBe(200);
		const restarted = await getLiveDaemonState(paths);
		expect(restarted?.pid).not.toBe(state?.pid);
		expect(await stopDaemon(paths)).toBe(true);
	}, 20_000);
	it("round-robin gives waiting session lanes progress during a flood", async () => {
		const agentDir = freshAgentDir("bpx-queue-rr-");
		const releaseFirst = deferred<void>();
		let firstRequest = true;
		const upstream = await mockUpstream({
			hardLimit: 1,
			handler: async (ctx) => {
				if (firstRequest) {
					firstRequest = false;
					await releaseFirst.promise;
				} else {
					await sleep(25);
				}
				ctx.sendJson(200, { ok: true });
			},
		});
		const rrPolicy = testPolicy({ strategy: "round-robin", queueTimeoutMs: 15_000 });
		const routeSpec = route("rr", upstream.baseUrl, { policy: rrPolicy });
		const base = { agentDir, route: routeSpec };
		const flood = runChild({
			...base,
			sessionId: "session-A",
			concurrent: true,
			requests: Array.from({ length: 5 }, (_, index) => ({
				url: `${upstream.baseUrl}/chat/completions`,
				body: JSON.stringify({ from: "A", index }),
			})),
		});
		await waitFor(() => upstream.stats.totalRequests >= 1, 5000, "first A request active");
		const peerB = runChild({
			...base,
			sessionId: "session-B",
			requests: [{ url: `${upstream.baseUrl}/chat/completions`, body: JSON.stringify({ from: "B" }) }],
		});
		const peerC = runChild({
			...base,
			sessionId: "session-C",
			requests: [{ url: `${upstream.baseUrl}/chat/completions`, body: JSON.stringify({ from: "C" }) }],
		});
		const inspector = createRuntime(agentDir, [routeSpec]);
		await waitFor(async () => {
			const status = await inspector.getStatus();
			return (status?.totals.waiting ?? 0) >= 6;
		}, 8000, "all A/B/C requests queued");
		releaseFirst.resolve();
		const [aResult, bResult, cResult] = await Promise.all([flood, peerB, peerC]);
		expect(aResult.code).toBe(0);
		expect(bResult.code).toBe(0);
		expect(cResult.code).toBe(0);
		expect(upstream.stats.totalRequests).toBe(7);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
		const froms = upstream.stats.requests.map((request) => JSON.parse(request.bodyText).from as string);
		expect(froms.indexOf("B")).toBeLessThan(froms.lastIndexOf("A"));
		expect(froms.indexOf("C")).toBeLessThan(froms.lastIndexOf("A"));
	});
});
