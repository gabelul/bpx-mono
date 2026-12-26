import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoordinatorRuntime } from "../src/coordinator/client.js";
import { parseCoordinatorConfig, loadCoordinatorConfig } from "../src/coordinator/config.js";
import { startCoordinator, type CoordinatorHandle } from "../src/coordinator/server.js";
import { attachQueueToProvider } from "../src/queue-runtime.js";
import { normalizeQueueConfig } from "../src/queue-config.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import type { EndpointProfile } from "../src/types.js";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const dirs: string[] = [];
const mocks: MockUpstream[] = [];
const handles: CoordinatorHandle[] = [];

afterEach(async () => {
	for (const handle of handles.splice(0)) await handle.close().catch(() => undefined);
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTls(dir: string): { cert: string; key: string; certFile: string; keyFile: string } {
	const certFile = join(dir, "cert.pem");
	const keyFile = join(dir, "key.pem");
	execFileSync("openssl", [
		"req", "-x509", "-newkey", "rsa:2048", "-nodes",
		"-keyout", keyFile, "-out", certFile, "-days", "1",
		"-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
	], { stdio: "ignore" });
	return { cert: "" as never, key: "", certFile, keyFile };
}

function coordinatorConfig(mockBaseUrl: string, certFile: string, keyFile: string, extraRoutes: unknown[] = []) {
	return parseCoordinatorConfig({
		version: 1,
		host: "127.0.0.1",
		port: 0,
		allowInsecureLoopback: true,
		tls: { certFile, keyFile },
		routes: [
			{
				id: "shared",
				upstreamBaseUrl: mockBaseUrl,
				groupId: "g",
				allowedPaths: ["/v1/chat/completions"],
				headers: { "x-coordinator-route": "shared-route" },
				policy: { maxConcurrent: 1, maxQueueSize: 16, queueTimeoutMs: 10_000, strategy: "fifo", retryOnBusy: false, maxRetries: 0, retryDelayMs: 50 },
			},
			...extraRoutes,
		],
		clients: [
			{ id: "alice", token: "alice-token-1234567890", routes: ["*"], groups: ["g"] },
			{ id: "bob", token: "bob-token-1234567890", routes: ["shared"], groups: ["g"] },
			{ id: "admin", token: "admin-token-1234567890", admin: true, routes: ["*"], groups: ["*"] },
		],
	});
}

function httpsJson(url: URL, path: string, token: string | undefined, ca: string, method = "GET", payload?: string): Promise<{ status: number; body: any; headers: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const bodyBuffer = payload ? Buffer.from(payload) : undefined;
		const req = httpsRequest(
			{
				hostname: url.hostname,
				port: url.port,
				path,
				method,
				ca,
				headers: {
					...(token ? { "x-bpx-scheduler-token": token } : {}),
					...(bodyBuffer ? { "content-type": "application/json", "content-length": bodyBuffer.length } : {}),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					let body: unknown = undefined;
					try {
						body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
					} catch {
						// keep undefined
					}
					resolve({ status: res.statusCode ?? 0, body, headers: res.headers as Record<string, unknown> });
				});
			},
		);
		req.on("error", reject);
		req.end(bodyBuffer);
	});
}

function runtimeFor(handle: CoordinatorHandle, ca: string, token: string, upstreamBaseUrl: string, profileId: string, routeId = "shared") {
	return new CoordinatorRuntime({
		url: handle.url,
		routeId,
		token,
		ca,
		upstreamBaseUrl,
		profileId,
		metadata: () => ({ project: "coordinator-test", sessionId: profileId }),
	});
}

describe("coordinator-owned proxy", () => {
	it("serializes two remote clients across one admin-owned limit and strips scheduler headers", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-"));
		dirs.push(dir);
		const { certFile, keyFile } = makeTls(dir);
		const upstream = await startMockUpstream({ hardLimit: 1, delayMs: 40 });
		mocks.push(upstream);
		const config = coordinatorConfig(upstream.baseUrl, certFile, keyFile);
		const handle = await startCoordinator(config);
		handles.push(handle);
		const ca = (await import("node:fs")).readFileSync(certFile, "utf8");
		const alice = runtimeFor(handle, ca, "alice-token-1234567890", upstream.baseUrl, "alice");
		const bob = runtimeFor(handle, ca, "bob-token-1234567890", upstream.baseUrl, "bob");
		await Promise.all([alice.ensureReady(), bob.ensureReady()]);
		const call = async (runtime: CoordinatorRuntime, body: string) => {
			const response = await runtime.createFetch({ model: "remote-model" })(`${upstream.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer provider-secret" },
				body,
			});
			return { status: response.status, text: await response.text() };
		};
		const results = await Promise.all([call(alice, '{"n":1}'), call(alice, '{"n":2}'), call(bob, '{"n":3}')]);
		expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
		expect(upstream.stats.totalRequests).toBe(3);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
		const request = upstream.stats.requests[0]!;
		expect(request.url).toBe("/v1/chat/completions");
		expect(request.headers["x-coordinator-route"]).toBe("shared-route");
		expect(request.headers.authorization).toBe("Bearer provider-secret");
		expect(Object.keys(request.headers).some((key) => key.startsWith("x-bpx-"))).toBe(false);
		expect(JSON.stringify(request.headers)).not.toContain("alice-token");
	}, 30_000);

	it("retries a pre-header upstream socket reset for a coordinator route", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-retry-"));
		dirs.push(dir);
		const { certFile, keyFile } = makeTls(dir);
		let calls = 0;
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				calls += 1;
				if (calls === 1) {
					ctx.req.socket.destroy();
					return;
				}
				ctx.sendJson(200, { ok: true, attempt: calls, bodySha256: ctx.record.bodySha256 });
			},
		});
		mocks.push(upstream);
		const config = coordinatorConfig(upstream.baseUrl, certFile, keyFile, [
			{
				id: "retry-route",
				upstreamBaseUrl: upstream.baseUrl,
				groupId: "g-retry",
				allowedPaths: ["/v1/chat/completions"],
				policy: { maxConcurrent: 1, maxQueueSize: 16, queueTimeoutMs: 10_000, strategy: "fifo", retryOnBusy: true, maxRetries: 1, retryDelayMs: 0 },
			},
		]);
		const handle = await startCoordinator(config);
		handles.push(handle);
		const ca = (await import("node:fs")).readFileSync(certFile, "utf8");
		const admin = runtimeFor(handle, ca, "admin-token-1234567890", upstream.baseUrl, "admin", "retry-route");
		await admin.ensureReady();
		const response = await admin.createFetch({ model: "remote-model" })(`${upstream.baseUrl}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "remote-model" }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ok: true, attempt: 2 });
		expect(upstream.stats.totalRequests).toBe(2);
		expect(upstream.stats.requests[0]?.bodySha256).toBe(upstream.stats.requests[1]?.bodySha256);
		const group = handle.engine.snapshot().groups.find((item) => item.id === "g-retry");
		expect(group?.stats.upstream429).toBe(0);
		expect(group?.stats.retried).toBe(1);
		expect(group?.stats.completed).toBe(1);
	}, 20_000);

	it("enforces client tokens, route/group ACLs and admin-only status", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-acl-"));
		dirs.push(dir);
		const { certFile, keyFile } = makeTls(dir);
		const upstream = await startMockUpstream();
		mocks.push(upstream);
		const config = coordinatorConfig(upstream.baseUrl, certFile, keyFile, [
			{ id: "other", upstreamBaseUrl: upstream.baseUrl, groupId: "g2", allowedPaths: ["/v1/chat/completions"], policy: { maxConcurrent: 1 } },
		]);
		const handle = await startCoordinator(config);
		handles.push(handle);
		const ca = (await import("node:fs")).readFileSync(certFile, "utf8");

		const health = await httpsJson(new URL(handle.url), "/v1/health", undefined, ca);
		expect(health.status).toBe(200);
		expect(health.body.ok).toBe(true);

		const unauthorized = await httpsJson(new URL(handle.url), "/v1/status", "wrong-token", ca);
		expect(unauthorized.status).toBe(401);
		expect(unauthorized.headers["x-bpx-error-code"]).toBe("scheduler_auth");
		const aliceStatus = await httpsJson(new URL(handle.url), "/v1/status", "alice-token-1234567890", ca);
		expect(aliceStatus.status).toBe(403);
		const adminStatus = await httpsJson(new URL(handle.url), "/v1/status", "admin-token-1234567890", ca);
		expect(adminStatus.status).toBe(200);
		expect(adminStatus.body.totals).toBeTruthy();

		// alice is allowed on group g, not g2; route other is group g2.
		const denied = await runtimeFor(handle, ca, "alice-token-1234567890", upstream.baseUrl, "alice", "other").createFetch()(
			`${upstream.baseUrl}/chat/completions`,
			{ method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
		);
		expect(denied.status).toBe(403);
		expect(upstream.stats.totalRequests).toBe(0);

		const forbiddenAdmin = await httpsJson(new URL(handle.url), "/v1/admin/pause", "alice-token-1234567890", ca, "POST", JSON.stringify({ routeId: "shared" }));
		expect(forbiddenAdmin.status).toBe(403);
		const adminPause = await httpsJson(new URL(handle.url), "/v1/admin/pause", "admin-token-1234567890", ca, "POST", JSON.stringify({ routeId: "shared" }));
		expect(adminPause.status).toBe(200);
		expect(adminPause.body.ok).toBe(true);
	}, 20_000);

	it("validates TLS requirement and config file permissions", () => {
		expect(() => parseCoordinatorConfig({ version: 1, host: "0.0.0.0", port: 8443, routes: [{ id: "r", upstreamBaseUrl: "https://example.test/v1", allowedPaths: ["/v1/chat/completions"] }], clients: [{ id: "c", token: "1234567890abcdef", routes: ["r"] }] })).toThrow(/requires TLS/);
		expect(() => parseCoordinatorConfig({ version: 1, host: "127.0.0.1", port: 8443, routes: [{ id: "r", upstreamBaseUrl: "https://example.test/v1", allowedPaths: ["/v1/chat/completions"] }], clients: [{ id: "c", token: "1234567890abcdef", routes: ["r"] }] })).toThrow(/requires TLS/);
		const insecure = parseCoordinatorConfig({ version: 1, host: "127.0.0.1", port: 0, allowInsecureLoopback: true, routes: [{ id: "r", upstreamBaseUrl: "https://example.test/v1", allowedPaths: ["/v1/chat/completions"] }], clients: [{ id: "c", token: "1234567890abcdef", routes: ["*"] }] });
		expect(insecure.allowInsecureLoopback).toBe(true);
		expect(() => parseCoordinatorConfig({ version: 1, host: "127.0.0.1", allowInsecureLoopback: true, routes: [{ id: "r", upstreamBaseUrl: "https://example.test/v1", allowedPaths: ["/v1/chat/completions"] }], clients: [{ id: "c", token: "short", routes: ["*"] }] })).toThrow(/>=16 chars/);
		expect(() => parseCoordinatorConfig({ version: 1, host: "127.0.0.1", allowInsecureLoopback: true, routes: [{ id: "r", upstreamBaseUrl: "https://example.test/v1", allowedPaths: ["/v1/chat/completions"] }], clients: [{ id: "c", token: "1234567890abcdef", routes: ["missing"] }] })).toThrow(/unknown id/);

		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-perm-"));
		dirs.push(dir);
		const file = join(dir, "coordinator.json");
		writeFileSync(file, JSON.stringify({ version: 1, host: "127.0.0.1", allowInsecureLoopback: true, routes: [{ id: "r", upstreamBaseUrl: "https://example.test/v1", allowedPaths: ["/v1/chat/completions"] }], clients: [{ id: "c", token: "1234567890abcdef", routes: ["*"] }] }));
		if (process.platform !== "win32") {
			chmodSync(file, 0o644);
			expect(() => loadCoordinatorConfig(file)).toThrow(/chmod 600/);
			chmodSync(file, 0o600);
		}
		expect(loadCoordinatorConfig(file).routes[0]?.id).toBe("r");
	});
	it("attaches a queued profile to a coordinator without creating a local daemon", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-attach-"));
		dirs.push(dir);
		const { certFile, keyFile } = makeTls(dir);
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
					`data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "remote-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				await ctx.streamChunks([chunk({ role: "assistant", content: "coordinator " }), chunk({ content: "reply" }), chunk({}, "stop"), "data: [DONE]\n\n"], 2, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const config = coordinatorConfig(upstream.baseUrl, certFile, keyFile);
		const handle = await startCoordinator(config);
		handles.push(handle);
		process.env.BPX_COORD_TEST_TOKEN = "alice-token-1234567890";
		const profile: EndpointProfile = {
			id: "remote-profile",
			enabled: true,
			name: "Remote",
			api: "openai-completions",
			baseUrl: upstream.baseUrl,
			apiKey: "unused",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: ["remote-model"] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			queue: normalizeQueueConfig(
				{
					enabled: true,
					queueTimeoutMs: 5000,
					coordinator: { url: handle.url, routeId: "shared", token: "$BPX_COORD_TEST_TOKEN", caFile: certFile },
				},
				"remote-profile",
			),
		};
		const providerConfig = {
			name: "Remote",
			baseUrl: upstream.baseUrl,
			apiKey: "sk-provider-secret",
			api: "openai-completions",
			models: [
				{
					id: "remote-model",
					name: "remote-model",
					api: "openai-completions",
					reasoning: false,
					input: ["text" as const],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 1024,
				},
			],
		};
		const attached = await attachQueueToProvider({
			providerId: "remote-profile",
			profile,
			providerConfig,
			paths: getSchedulerPaths(dir),
		});
		expect(attached.queued).toBe(true);
		expect(attached.diagnostics.some((issue) => issue.level === "error")).toBe(false);
		expect(attached.config.baseUrl).toBe(upstream.baseUrl);
		const model = {
			...providerConfig.models[0],
			provider: "remote-profile",
			baseUrl: upstream.baseUrl,
		} as unknown as Model<Api>;
		const streamSimple = (attached.config as typeof attached.config & { streamSimple?: (m: Model<Api>, c: never, o?: SimpleStreamOptions) => AsyncIterable<any> }).streamSimple!;
		let text = "";
		for await (const event of streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never, { apiKey: "sk-provider-secret" } as SimpleStreamOptions)) {
			if (event.type === "text_delta") text += event.delta;
		}
		expect(text).toBe("coordinator reply");
		expect(upstream.stats.requests[0]?.headers.authorization).toBe("Bearer sk-provider-secret");
		expect(upstream.stats.requests[0]?.headers["x-coordinator-route"]).toBe("shared-route");

		const leaseProfile: EndpointProfile = { ...profile, api: "openai-codex-responses" };
		const leaseAttached = await attachQueueToProvider({
			providerId: "remote-lease",
			profile: leaseProfile,
			providerConfig: { ...providerConfig, api: "openai-codex-responses" },
			paths: getSchedulerPaths(dir),
			startDaemon: false,
		});
		expect(leaseAttached.diagnostics.some((issue) => issue.code === "queue_unsupported_transport" && issue.level === "error")).toBe(true);
		expect(leaseAttached.queued).toBe(false);
	}, 20_000);

	it("restricts methods/paths, resolves route header env refs, and loads CLI through a symlink", () => {
		process.env.BPX_TEST_COORD_KEY = "resolved-secret";
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-misc-"));
		dirs.push(dir);
		const { certFile, keyFile } = makeTls(dir);
		const config = parseCoordinatorConfig({
			version: 1,
			host: "127.0.0.1",
			port: 0,
			allowInsecureLoopback: true,
			tls: { certFile, keyFile },
			routes: [
				{
					id: "r",
					upstreamBaseUrl: "http://127.0.0.1:9/v1",
					allowedPaths: ["/v1/chat/completions"],
					headers: { authorization: "Bearer $BPX_TEST_COORD_KEY" },
				},
			],
			clients: [{ id: "c", token: "1234567890abcdef", routes: ["*"] }],
		});
		expect(config.routes[0]?.headers?.authorization).toBe("Bearer resolved-secret");
		expect(config.routes[0]?.allowedMethods).toEqual(["POST"]);
		delete process.env.BPX_TEST_COORD_KEY;
		expect(() => parseCoordinatorConfig({
			version: 1,
			host: "127.0.0.1",
			allowInsecureLoopback: true,
			routes: [{ id: "r", upstreamBaseUrl: "http://127.0.0.1:9/v1", allowedPaths: ["/v1/chat/completions"], headers: { authorization: "Bearer $MISSING_COORD_KEY" } }],
			clients: [{ id: "c", token: "1234567890abcdef", routes: ["*"] }],
		})).toThrow(/unset environment variable MISSING_COORD_KEY/);
		expect(() => parseCoordinatorConfig({
			version: 1,
			host: "127.0.0.1",
			allowInsecureLoopback: true,
			routes: [{ id: "r", upstreamBaseUrl: "http://127.0.0.1:9/v1", allowedPaths: ["/v1/chat/completions"], headers: { "x-bpx-scheduler-token": "bad" } }],
			clients: [{ id: "c", token: "1234567890abcdef", routes: ["*"] }],
		})).toThrow(/reserved/);
		expect(() => parseCoordinatorConfig({
			version: 1,
			host: "127.0.0.1",
			allowInsecureLoopback: true,
			routes: [{ id: "r", upstreamBaseUrl: "https://example.test/v1", allowedPaths: ["/v1/chat/completions"], headers: { "content-length": "5" } }],
			clients: [{ id: "c", token: "1234567890abcdef", routes: ["*"] }],
		})).toThrow(/reserved/);

		const bundle = join(process.cwd(), "src/coordinator/coordinator.mjs");
		if (existsSync(bundle)) {
			if (process.platform !== "win32") {
				const link = join(dir, "bpx-coordinator");
				symlinkSync(bundle, link);
				const result = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });
				expect(result.status).toBe(1);
				expect(`${result.stdout}${result.stderr}`).toMatch(/Usage: bpx-coordinator --config/);
			} else {
				const result = spawnSync(process.execPath, [bundle, "--help"], { encoding: "utf8" });
				expect(result.status).toBe(1);
				expect(`${result.stdout}${result.stderr}`).toMatch(/Usage: bpx-coordinator --config/);
			}
		}
	});

	it("keeps a queued TLS request alive while the active request waits longer than the old 15s header limit", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-longwait-"));
		dirs.push(dir);
		const { certFile, keyFile } = makeTls(dir);
		let handled = 0;
		const upstream = await startMockUpstream({
			hardLimit: 1,
			handler: async (ctx) => {
				handled += 1;
				if (handled === 1) await new Promise((resolve) => setTimeout(resolve, 15_300));
				ctx.sendJson(200, { ok: true });
			},
		});
		mocks.push(upstream);
		const config = coordinatorConfig(upstream.baseUrl, certFile, keyFile);
		config.routes[0]!.policy = { ...config.routes[0]!.policy, queueTimeoutMs: 20_000 };
		const handle = await startCoordinator(config);
		handles.push(handle);
		const ca = readFileSync(certFile, "utf8");
		const alice = runtimeFor(handle, ca, "alice-token-1234567890", upstream.baseUrl, "alice");
		const bob = runtimeFor(handle, ca, "bob-token-1234567890", upstream.baseUrl, "bob");
		const first = alice.createFetch()(`${upstream.baseUrl}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ request: "first" }),
		}).then(async (response) => ({ status: response.status, text: await response.text() }));
		while (upstream.stats.totalRequests < 1) await new Promise((resolve) => setTimeout(resolve, 10));
		const second = bob.createFetch()(`${upstream.baseUrl}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ request: "second" }),
		}).then(async (response) => ({ status: response.status, text: await response.text() }));
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect(firstResult.status).toBe(200);
		expect(secondResult.status).toBe(200);
		expect(firstResult.text).toContain('"ok":true');
		expect(secondResult.text).toContain('"ok":true');
		expect(upstream.stats.totalRequests).toBe(2);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
	}, 30_000);

	it("rejects disallowed methods/paths and cancels an active TLS stream for the next queued client", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-cancel-"));
		dirs.push(dir);
		const { certFile, keyFile } = makeTls(dir);
		const upstream = await startMockUpstream({
			hardLimit: 1,
			handler: async (ctx) => {
				const chunks = ["data: one\n\n", "data: two\n\n", "data: three\n\n"];
				await ctx.streamChunks(chunks, 180, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const config = coordinatorConfig(upstream.baseUrl, certFile, keyFile);
		const handle = await startCoordinator(config);
		handles.push(handle);
		const ca = (await import("node:fs")).readFileSync(certFile, "utf8");
		const alice = runtimeFor(handle, ca, "alice-token-1234567890", upstream.baseUrl, "alice");
		const bob = runtimeFor(handle, ca, "bob-token-1234567890", upstream.baseUrl, "bob");
		const aliceFetch = alice.createFetch();
		const wrongPath = await aliceFetch(`${upstream.baseUrl}/models`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		expect(wrongPath.status).toBe(403);
		const wrongMethod = await aliceFetch(`${upstream.baseUrl}/chat/completions`, { method: "GET" });
		expect(wrongMethod.status).toBe(405);
		expect(upstream.stats.totalRequests).toBe(0);

		const controller = new AbortController();
		const first = aliceFetch(`${upstream.baseUrl}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			signal: controller.signal,
		}).then(async (response) => ({ status: response.status, text: await response.text() })).catch((error) => ({ aborted: true, error: String(error) }));
		while (upstream.stats.totalRequests < 1) await new Promise((resolve) => setTimeout(resolve, 10));
		const second = bob.createFetch()(`${upstream.baseUrl}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		}).then(async (response) => ({ status: response.status, text: await response.text() }));
		await new Promise((resolve) => setTimeout(resolve, 80));
		controller.abort();
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect((firstResult as { aborted?: boolean }).aborted).toBe(true);
		expect(secondResult.status).toBe(200);
		expect(secondResult.text).toContain("data: three");
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
	}, 20_000);

	it("persists aggregate stats across restarts, excludes request data, and supports admin reset-stats", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-stats-"));
		dirs.push(dir);
		const statsFile = join(dir, "coordinator-stats.json");
		const { certFile, keyFile } = makeTls(dir);
		const upstream = await startMockUpstream({
			hardLimit: 1,
			handler: async (ctx) => {
				ctx.sendJson(200, { ok: true });
			},
		});
		mocks.push(upstream);
		const baseConfig = parseCoordinatorConfig({
			version: 1,
			host: "127.0.0.1",
			port: 0,
			allowInsecureLoopback: true,
			tls: { certFile, keyFile },
			statsFile,
			routes: [{
				id: "shared",
				upstreamBaseUrl: upstream.baseUrl,
				groupId: "g",
				allowedPaths: ["/v1/chat/completions"],
				policy: { maxConcurrent: 1, maxQueueSize: 16, queueTimeoutMs: 10_000, strategy: "fifo", retryOnBusy: false, maxRetries: 0, retryDelayMs: 50 },
			}],
			clients: [
				{ id: "alice", token: "alice-token-1234567890", routes: ["*"], groups: ["g"] },
				{ id: "admin", token: "admin-token-1234567890", admin: true, routes: ["*"], groups: ["*"] },
			],
		});
		const ca = readFileSync(certFile, "utf8");
		let handle = await startCoordinator(baseConfig);
		const alice = runtimeFor(handle, ca, "alice-token-1234567890", upstream.baseUrl, "alice");
		const sentinel = "private-prompt-sentinel";
		for (let i = 0; i < 2; i += 1) {
			const response = await alice.createFetch()(`${upstream.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ messages: [{ role: "user", content: sentinel }] }),
			});
			expect(response.status).toBe(200);
			await response.text();
		}
		await handle.close();
		expect(existsSync(statsFile)).toBe(true);
		if (process.platform !== "win32") expect(statSync(statsFile).mode & 0o077).toBe(0);
		const raw = readFileSync(statsFile, "utf8");
		expect(raw).not.toContain(sentinel);
		expect(raw).not.toContain("/chat/completions");
		expect(raw).not.toContain("alice");

		handle = await startCoordinator(baseConfig);
		handles.push(handle);
		const statusUrl = new URL(handle.url);
		const before = await httpsJson(statusUrl, "/v1/status", "admin-token-1234567890", ca);
		expect(before.status).toBe(200);
		expect(before.body.groups?.[0]?.stats?.completed ?? before.body.groups?.["g"]?.stats?.completed ?? JSON.stringify(before.body)).toBeTruthy();
		expect(JSON.stringify(before.body)).toContain('"completed":2');

		const reset = await httpsJson(statusUrl, "/v1/admin/reset-stats", "admin-token-1234567890", ca, "POST", JSON.stringify({ groupId: "g" }));
		expect(reset.status).toBe(200);
		expect(reset.body.ok).toBe(true);
		await handles.pop()!.close();
		expect(readFileSync(statsFile, "utf8")).toContain('"completed":0');
		const restarted = await startCoordinator(baseConfig);
		handles.push(restarted);
		const after = await httpsJson(new URL(restarted.url), "/v1/status", "admin-token-1234567890", ca);
		expect(JSON.stringify(after.body)).toContain('"completed":0');
	});

	it("logs sanitized stats write failures and returns an unsuccessful admin reset", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bpx-coord-stats-fail-"));
		dirs.push(dir);
		const { certFile, keyFile } = makeTls(dir);
		const blocker = join(dir, "not-a-directory");
		writeFileSync(blocker, "x");
		const statsFile = join(blocker, "coordinator-stats.json");
		const upstream = await startMockUpstream({ hardLimit: 1, handler: (ctx) => ctx.sendJson(200, { ok: true }) });
		mocks.push(upstream);
		const config = parseCoordinatorConfig({
			version: 1,
			host: "127.0.0.1",
			port: 0,
			allowInsecureLoopback: true,
			tls: { certFile, keyFile },
			statsFile,
			routes: [{
				id: "shared",
				upstreamBaseUrl: upstream.baseUrl,
				groupId: "g",
				allowedPaths: ["/v1/chat/completions"],
				policy: { maxConcurrent: 1, maxQueueSize: 4, queueTimeoutMs: 5000, strategy: "fifo", retryOnBusy: false, maxRetries: 0, retryDelayMs: 50 },
			}],
			clients: [
				{ id: "alice", token: "alice-token-1234567890", routes: ["*"], groups: ["g"] },
				{ id: "admin", token: "admin-token-1234567890", admin: true, routes: ["*"], groups: ["*"] },
			],
		});
		const logged: string[] = [];
		const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(args.map((arg) => String(arg)).join(" "));
		});
		try {
			const handle = await startCoordinator(config);
			const reset = await httpsJson(new URL(handle.url), "/v1/admin/reset-stats", "admin-token-1234567890", readFileSync(certFile, "utf8"), "POST", "{}");
			expect(reset.status).toBe(500);
			expect(reset.body.ok).toBe(false);
			expect(JSON.stringify(reset.body)).not.toContain(blocker);
			await handle.close();
		} finally {
			spy.mockRestore();
		}
		const allLogs = logged.join("\n");
		expect(allLogs).toContain("failed to persist coordinator stats");
		expect(allLogs).not.toContain(blocker);
	});
});
