/**
 * Child-process helper for cross-process scheduler tests. Each invocation is a
 * real Node process with its own SchedulerRuntime, matching how independent Pi
 * sessions use the extension client.
 *
 * Config is passed as JSON in QUEUE_CHILD_CONFIG.
 */

import { readFileSync } from "node:fs";
import { SchedulerRuntime, stopDaemon, makeRouteId, type ClientRouteSpec } from "../../src/scheduler/client.ts";
import { getSchedulerPaths } from "../../src/scheduler/state.ts";

interface ChildConfig {
	agentDir: string;
	sessionId?: string;
	profileId?: string;
	endpointApi?: string;
	upstreamBaseUrl?: string;
	policy?: ClientRouteSpec["policy"];
	route?: Omit<ClientRouteSpec, "routeId"> & { routeId?: string };
	requests?: Array<{
		url: string;
		method?: string;
		body?: string;
		bodyFile?: string;
		headers?: Record<string, string>;
		model?: string;
		// Wait before issuing the request.
		delayBeforeMs?: number;
		// Read the body fully (default true) or just status.
		readBody?: boolean;
	}>;
	concurrent?: boolean;
	ensureOnly?: boolean;
	ensureTrue?: boolean;
	stopDaemon?: boolean;
	abortAfterMs?: number;
	idleTimeoutMs?: number;
	leaseOnly?: boolean;
	leaseHoldMs?: number;
}

async function main(): Promise<void> {
	const config = JSON.parse(process.env.QUEUE_CHILD_CONFIG ?? "{}") as ChildConfig;
	const paths = getSchedulerPaths(config.agentDir);
	const routeSpec: ClientRouteSpec =
		config.route ??
		({
			routeId: config.profileId && config.upstreamBaseUrl ? makeRouteId(config.profileId, config.upstreamBaseUrl) : undefined,
			profileId: config.profileId ?? "p1",
			endpointApi: config.endpointApi ?? "openai-completions",
			upstreamBaseUrl: config.upstreamBaseUrl ?? "http://127.0.0.1:1/v1",
			policy: config.policy ?? {
				maxConcurrent: 1,
				maxQueueSize: 64,
				queueTimeoutMs: 10_000,
				strategy: "fifo",
				retryOnBusy: true,
				maxRetries: 0,
				retryDelayMs: 100,
			},
		});
	const runtime = new SchedulerRuntime({
		paths,
		routes: [routeSpec],
		idleTimeoutMs: config.idleTimeoutMs,
		metadata: () => ({ project: "queue-child", sessionId: config.sessionId }),
	});
	const state = await runtime.ensureReady(config.ensureTrue === true);
	if (config.stopDaemon) {
		const stopped = await stopDaemon(paths);
		console.log(JSON.stringify({ mode: "stop", stopped, pid: state.pid, instanceId: state.instanceId }));
		return;
	}
	if (config.ensureOnly) {
		console.log(JSON.stringify({ mode: "ensure", pid: state.pid, instanceId: state.instanceId, socketPath: state.socketPath, tokenLength: state.token.length }));
		return;
	}
	if (config.leaseOnly) {
		const lease = await runtime.openLeaseForUrl(config.upstreamBaseUrl ?? "http://127.0.0.1:1/v1", { model: "lease-child" });
		console.log(JSON.stringify({ mode: "lease", leaseId: lease.currentLeaseId, daemonPid: state.pid }));
		if (config.leaseHoldMs) await sleep(config.leaseHoldMs);
		else await new Promise(() => undefined);
		await lease.release("completed");
		return;
	}
	const runRequest = async (request: NonNullable<ChildConfig["requests"]>[number]) => {
		if (request.delayBeforeMs) await sleep(request.delayBeforeMs);
		const fetchFn = runtime.createFetch({ model: request.model ?? "test-model" });
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (config.abortAfterMs !== undefined) {
			timer = setTimeout(() => controller.abort(), config.abortAfterMs);
		}
		try {
			const body = request.bodyFile ? readFileSync(request.bodyFile, "utf8") : request.body;
			const response = await fetchFn(request.url, {
				method: request.method ?? "POST",
				headers: { "content-type": "application/json", ...(request.headers ?? {}) },
				body,
				signal: controller.signal,
			});
			let bodyText: string | undefined;
			if (request.readBody !== false) bodyText = await response.text();
			return { status: response.status, bodyText: bodyText?.slice(0, 2000), errorCode: response.headers.get("x-bpx-error-code") ?? undefined };
		} catch (error) {
			return {
				status: 0,
				error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
				aborted: controller.signal.aborted,
			};
		} finally {
			if (timer) clearTimeout(timer);
		}
	};
	const requests = config.requests ?? [];
	const results = config.concurrent
		? await Promise.all(requests.map((request) => runRequest(request)))
		: await requests.reduce<Promise<Array<Awaited<ReturnType<typeof runRequest>>>>>(async (accumulator, request) => {
				const list = await accumulator;
				list.push(await runRequest(request));
				return list;
			}, Promise.resolve([]));
	console.log(JSON.stringify({ mode: "requests", pid: process.pid, daemonPid: state.pid, instanceId: state.instanceId, results }));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exit(1);
});
