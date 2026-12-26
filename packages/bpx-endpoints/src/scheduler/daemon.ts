/**
 * Loopback scheduler daemon.
 *
 * Started on demand by the extension client (or any other local caller) with:
 *   BPX_SCHEDULER_RUNTIME_DIR=/path/to/runtime-dir node daemon.ts
 *
 * Security model:
 * - listens only on a private Unix socket (owner-only 0600) or Windows named
 *   pipe; there is no TCP listener
 * - writes {socketPath, token, pid, instanceId} to daemon.json with 0600 perms
 * - every request requires the random per-instance token header
 * - proxy forwarding is limited to routes registered through the token-gated
 *   control API, and each route only forwards paths under its upstream base
 * - never reads or logs credentials; x-bpx-* metadata headers are stripped
 *   before upstream forwarding
 * - never persists request bodies or responses
 */

import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { appendFileSync } from "node:fs";
import { closeSync, openSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { SchedulerEngine, type PersistedGroupStats, type RequestHooks, type RequestRecord } from "./engine.ts";
import { classifyRateLimit, isRetryableUpstreamConnectionError, parseRetryAfterMs } from "./errors.ts";
import {
	challengeMac,
	DEFAULT_QUEUE_POLICY,
	DEFAULT_SCHEDULER_IDLE_MS,
	ERROR_CODE_SCHEDULER_AUTH,
	HEADER_CLIENT_PID,
	HEADER_CLIENT_PROJECT,
	HEADER_CLIENT_SESSION,
	HEADER_ERROR_CODE,
	HEADER_MODEL,
	HEADER_ROUTE_MISSING,
	HEADER_SCHEDULER_TOKEN,
	SCHEDULER_PROTOCOL_VERSION,
	daemonBaseUrl,
	type CommandResult,
	type DaemonHealth,
	type DaemonStateFile,
	type RouteRegistration,
	type RouteRegistrationResponse,
	type SchedulerQueuePolicy,
	type SchedulerStatus,
} from "./protocol.ts";
import { getSchedulerPaths, isProcessAlive, probeDaemonHealth, readDaemonState, schedulerSocketPath, type SchedulerPaths } from "./state.ts";

const RUNTIME_DIR = process.env.BPX_SCHEDULER_RUNTIME_DIR ?? getSchedulerPaths().dir;
const PATHS: SchedulerPaths = (() => {
	const base = getSchedulerPaths();
	return { ...base, dir: RUNTIME_DIR, state: join(RUNTIME_DIR, "daemon.json"), lock: join(RUNTIME_DIR, "daemon.lock"), spawnLock: join(RUNTIME_DIR, "spawn.lock"), log: join(RUNTIME_DIR, "daemon.log"), stats: join(RUNTIME_DIR, "stats.json"), socket: schedulerSocketPath(RUNTIME_DIR) };
})();
const IDLE_TIMEOUT_MS = parsePositiveInt(process.env.BPX_SCHEDULER_IDLE_MS, DEFAULT_SCHEDULER_IDLE_MS);
const MAX_BODY_BYTES = parsePositiveInt(process.env.BPX_SCHEDULER_MAX_BODY_BYTES, 128 * 1024 * 1024);
const MAX_CONTROL_BODY_BYTES = 256 * 1024;
const MAX_429_BODY_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 15_000;
const UPLOAD_TIMEOUT_MS = parsePositiveInt(process.env.BPX_SCHEDULER_UPLOAD_TIMEOUT_MS, 120_000);
const UPSTREAM_IDLE_TIMEOUT_MS = process.env.BPX_SCHEDULER_UPSTREAM_IDLE_MS === "0" ? 0 : parsePositiveInt(process.env.BPX_SCHEDULER_UPSTREAM_IDLE_MS, 30 * 60_000);

const instanceId = randomUUID();
const token = randomBytes(32).toString("hex");
const startedAt = Date.now();
let engine = new SchedulerEngine();
const bodies = new Map<string, Buffer>();
const leases = new Map<string, LeaseContext>();
let server: Server | undefined;
let lastActivity = Date.now();
let shuttingDown = false;
let statsWriteChain: Promise<void> = Promise.resolve();
let lastSavedStats = "";
let statsTimer: ReturnType<typeof setInterval> | undefined;

interface LeaseContext {
	entryId?: string;
	res: ServerResponse;
	finished: boolean;
	active: boolean;
	canceling: boolean;
	cancelTimer?: ReturnType<typeof setTimeout>;
}

interface ProxyContext {
	entry?: RequestRecord;
	clientClosed: boolean;
	finished: boolean;
	headersSent: boolean;
	currentAbort?: AbortController;
	upstreamReq?: ReturnType<typeof httpRequest>;
	upstreamRes?: IncomingMessage;
	upstreamIdleTimer?: ReturnType<typeof setTimeout>;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function touch(): void {
	lastActivity = Date.now();
}

function log(message: string): void {
	// Diagnostics are intentionally terse and credential-free. The daemon
	// writes its own log file (append mode) so startup errors are captured even
	// when spawned detached without inherited stdio handles.
	const line = `[bpx-scheduler ${new Date().toISOString()}] ${message}\n`;
	try {
		appendFileSync(PATHS.log, line, { encoding: "utf8", mode: 0o600 });
	} catch {
		// best effort
	}
	process.stderr.write(line);
}

async function main(): Promise<void> {
	// Keep the Unix socket and any freshly created runtime files owner-only from
	// their first instant, before the explicit chmod calls run.
	process.umask(0o077);
	await mkdir(PATHS.dir, { recursive: true, mode: 0o700 });
	try {
		await chmod(PATHS.dir, 0o700);
	} catch {
		// best effort (Windows)
	}
	if (await existingDaemonHealthy()) {
		process.exit(0);
	}
	const acquired = await acquireDaemonLock();
	if (!acquired) {
		process.exit(0);
	}
	try {
		if (await existingDaemonHealthy()) {
			await releaseDaemonLock();
			process.exit(0);
		}
		engine = new SchedulerEngine({ restoredStats: await loadPersistedStats() });
		await startServer();
	} catch (error) {
		await releaseDaemonLock();
		throw error;
	}
}

async function loadPersistedStats(): Promise<Record<string, PersistedGroupStats>> {
	try {
		const raw = JSON.parse(await readFile(PATHS.stats, "utf8")) as { version?: unknown; groups?: unknown };
		if (raw.version !== 1 || !isRecord(raw.groups)) return {};
		const result: Record<string, PersistedGroupStats> = {};
		for (const [groupId, value] of Object.entries(raw.groups)) {
			if (!groupId || groupId.length > 128) continue;
			result[groupId] = value as PersistedGroupStats;
		}
		return result;
	} catch {
		return {};
	}
}

/** Persist aggregate counters and bounded wait samples only; no request metadata or bodies. */
function flushStats(force = false): Promise<void> {
	statsWriteChain = statsWriteChain
		.then(async () => {
			const groups = engine.exportStats();
			const payload = `${JSON.stringify({ version: 1, savedAt: Date.now(), groups })}
`;
			if (!force && payload === lastSavedStats) return;
			lastSavedStats = payload;
			const tmp = `${PATHS.stats}.tmp-${process.pid}`;
			await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
			await rename(tmp, PATHS.stats);
			try {
				await chmod(PATHS.stats, 0o600);
			} catch {
				// best effort (Windows)
			}
		})
		.catch((error) => {
			log(`stats save failed: ${sanitizeError(error)}`);
		});
	return statsWriteChain;
}

async function existingDaemonHealthy(): Promise<boolean> {
	const state = readDaemonState(PATHS);
	if (!state) return false;
	if (!isProcessAlive(state.pid)) return false;
	return (await probeDaemonHealth(state, 1000)) !== undefined;
}

async function acquireDaemonLock(): Promise<boolean> {
	const deadline = Date.now() + 3000;
	for (;;) {
		try {
			const fd = openSync(PATHS.lock, "wx", 0o600);
			writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
			closeSync(fd);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const contention = code === "EEXIST" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
			if (!contention) throw error;
			let ownerPid: number | undefined;
			let age = 0;
			let readable = false;
			try {
				const raw = JSON.parse(await readFile(PATHS.lock, "utf8")) as { pid?: number; at?: number };
				ownerPid = raw.pid;
				age = Date.now() - (raw.at ?? 0);
				readable = true;
			} catch {
				// unreadable/partially written lock — fall back to mtime age
				try {
					const { statSync } = await import("node:fs");
					age = Date.now() - statSync(PATHS.lock).mtimeMs;
				} catch {
					age = 0;
				}
			}
			// A readable lock whose owner is alive is never stale, no matter how
			// old it is — the lock lives for the daemon's whole lifetime.
			const stale = readable && ownerPid !== undefined ? !isProcessAlive(ownerPid) : age > LOCK_STALE_MS;
			if (stale) {
				await unlink(PATHS.lock).catch(() => undefined);
				await sleep(25);
				continue;
			}
			if (Date.now() >= deadline) return false;
			await sleep(50);
		}
	}
}

async function releaseDaemonLock(): Promise<void> {
	try {
		const raw = JSON.parse(await readFile(PATHS.lock, "utf8")) as { pid?: number };
		if (raw.pid === process.pid) await unlink(PATHS.lock).catch(() => undefined);
	} catch {
		// already gone
	}
}

async function startServer(): Promise<void> {
	server = createServer((req, res) => {
		void handleRequest(req, res).catch((error) => {
			log(`request error: ${sanitizeError(error)}`);
			if (!res.headersSent && !res.writableEnded) {
				respondJson(res, 500, { error: { message: "scheduler internal error", type: "scheduler_error" } });
			} else if (!res.writableEnded) {
				res.destroy();
			}
		});
	});
	// Node's default requestTimeout is 300s. A queued request deliberately pauses
	// its body upload until a slot is granted, which can legitimately exceed ten
	// minutes; the scheduler enforces its own queue/upload/upstream timers.
	server.requestTimeout = 0;
	server.headersTimeout = 60_000;
	server.on("clientError", (_error, socket) => {
		socket.destroy();
	});
	if (process.platform !== "win32") {
		await unlink(PATHS.socket).catch(() => undefined);
	}
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => reject(error);
		server!.once("error", onError);
		server!.listen(PATHS.socket, () => {
			server!.removeListener("error", onError);
			resolve();
		});
	});
	if (process.platform !== "win32") {
		try {
			await chmod(PATHS.socket, 0o600);
		} catch {
			// best effort
		}
	}
	const state: DaemonStateFile = {
		protocolVersion: SCHEDULER_PROTOCOL_VERSION,
		instanceId,
		pid: process.pid,
		socketPath: PATHS.socket,
		token,
		startedAt,
		idleTimeoutMs: IDLE_TIMEOUT_MS,
	};
	await writeStateFile(state);
	installProcessHooks();
	const checkEvery = Math.max(250, Math.min(5000, Math.floor(IDLE_TIMEOUT_MS / 4)));
	const idleTimer = setInterval(() => {
		if (shuttingDown) return;
		if (Date.now() - lastActivity < IDLE_TIMEOUT_MS) return;
		if (!engine.isIdle()) return;
		void shutdown("idle");
	}, checkEvery);
	idleTimer.unref?.();
	statsTimer = setInterval(() => {
		void flushStats();
	}, 1000);
	statsTimer.unref?.();
	log(`listening on ${daemonBaseUrl(state)} pid=${process.pid} idleMs=${IDLE_TIMEOUT_MS}`);
}

async function writeStateFile(state: DaemonStateFile): Promise<void> {
	const tmp = `${PATHS.state}.tmp-${process.pid}`;
	await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	await rename(tmp, PATHS.state);
	try {
		await chmod(PATHS.state, 0o600);
	} catch {
		// best effort
	}
}

function installProcessHooks(): void {
	const cleanupAndExit = (signal: string) => {
		if (shuttingDown) return;
		log(`received ${signal}, shutting down`);
		void shutdown(signal, 0);
	};
	process.once("SIGTERM", () => cleanupAndExit("SIGTERM"));
	process.once("SIGINT", () => cleanupAndExit("SIGINT"));
	process.once("uncaughtException", (error) => {
		log(`uncaught exception: ${sanitizeError(error)}`);
		void shutdown("uncaughtException", 1);
	});
	process.once("unhandledRejection", (error) => {
		log(`unhandled rejection: ${sanitizeError(error)}`);
	});
}

async function shutdown(reason: string, exitCode = 0): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	if (statsTimer) clearInterval(statsTimer);
	await flushStats(true);
	engine.dispose();
	bodies.clear();
	try {
		const state = readDaemonState(PATHS);
		if (state?.instanceId === instanceId) {
			await rm(PATHS.state, { force: true });
		}
		await releaseDaemonLock();
	} catch {
		// ignore cleanup errors
	}
	if (server) {
		const closing = new Promise<void>((resolve) => server!.close(() => resolve()));
		server.closeAllConnections?.();
		await Promise.race([closing, sleep(400)]);
	}
	if (process.platform !== "win32") {
		await unlink(PATHS.socket).catch(() => undefined);
	}
	log(`stopped (${reason})`);
	process.exit(exitCode);
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
	const remote = req.socket.remoteAddress;
	// Unix sockets and Windows named pipes have no remoteAddress. A legacy TCP
	// listener (if ever attached) stays loopback-only.
	if (remote && remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
		respondJson(res, 403, { error: { message: "local socket clients only", type: "forbidden" } });
		return;
	}
	let requestUrl: URL;
	try {
		requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
	} catch {
		respondJson(res, 400, { error: { message: "invalid request URL", type: "bad_request" } });
		return;
	}
	const pathname = requestUrl.pathname;
	if (pathname === "/v1/challenge" && req.method === "POST") {
		await handleChallenge(req, res);
		return;
	}
	if (!authenticate(req)) {
		respondJson(res, 401, { error: { message: "invalid scheduler token", type: "unauthorized" } }, { [HEADER_ERROR_CODE]: ERROR_CODE_SCHEDULER_AUTH });
		return;
	}
	if (pathname.startsWith("/proxy/")) {
		await handleProxyRequest(req, res, requestUrl);
		return;
	}
	if (pathname === "/v1/health" && req.method === "GET") {
		const health: DaemonHealth = {
			ok: true,
			protocolVersion: SCHEDULER_PROTOCOL_VERSION,
			instanceId,
			pid: process.pid,
			startedAt,
			idleTimeoutMs: IDLE_TIMEOUT_MS,
		};
		respondJson(res, 200, health);
		return;
	}
	if (pathname === "/v1/status" && req.method === "GET") {
		const snapshot = engine.snapshot();
		const status: SchedulerStatus = {
			protocolVersion: SCHEDULER_PROTOCOL_VERSION,
			instanceId,
			pid: process.pid,
			startedAt,
			uptimeMs: Date.now() - startedAt,
			idleTimeoutMs: IDLE_TIMEOUT_MS,
			...snapshot,
		};
		respondJson(res, 200, status);
		return;
	}
	if (pathname === "/v1/routes" && req.method === "POST") {
		await handleRegisterRoute(req, res);
		return;
	}
	if (pathname === "/v1/leases" && req.method === "POST") {
		await handleLeaseAcquire(req, res);
		return;
	}
	if (pathname.startsWith("/v1/leases/") && req.method === "POST") {
		const rest = pathname.slice("/v1/leases/".length);
		const slash = rest.indexOf("/");
		const leaseId = slash < 0 ? rest : rest.slice(0, slash);
		const action = slash < 0 ? "" : rest.slice(slash + 1);
		await handleLeaseAction(req, res, leaseId, action);
		return;
	}
	if (pathname.startsWith("/v1/commands/") && req.method === "POST") {
		await handleCommand(req, res, pathname.slice("/v1/commands/".length));
		return;
	}
	respondJson(res, 404, { error: { message: "unknown scheduler endpoint", type: "not_found" } });
}

function authenticate(req: IncomingMessage): boolean {
	const header = req.headers[HEADER_SCHEDULER_TOKEN];
	const presented = Array.isArray(header) ? header[0] : header;
	if (!presented) return false;
	const expected = Buffer.from(token, "utf8");
	const actual = Buffer.from(presented, "utf8");
	if (expected.length !== actual.length) return false;
	return timingSafeEqual(expected, actual);
}

async function handleChallenge(req: IncomingMessage, res: ServerResponse): Promise<void> {
	try {
		const raw = await readBody(req, 4096, undefined, 5000);
		const parsed = JSON.parse(raw.toString("utf8")) as { nonce?: unknown };
		if (typeof parsed.nonce !== "string" || !/^[A-Za-z0-9_-]{8,256}$/.test(parsed.nonce)) {
			respondJson(res, 400, { error: { message: "invalid nonce", type: "bad_request" } });
			return;
		}
		respondJson(res, 200, { mac: challengeMac(token, parsed.nonce) });
	} catch {
		respondJson(res, 400, { error: { message: "invalid challenge body", type: "bad_request" } });
	}
}

async function handleRegisterRoute(req: IncomingMessage, res: ServerResponse): Promise<void> {
	touch();
	let parsed: unknown;
	try {
		parsed = JSON.parse((await readBody(req, MAX_CONTROL_BODY_BYTES)).toString("utf8"));
	} catch (error) {
		respondJson(res, 400, { error: { message: `invalid route registration: ${sanitizeError(error)}`, type: "bad_request" } });
		return;
	}
	try {
		const registration = validateRouteRegistration(parsed);
		const result: RouteRegistrationResponse = engine.registerRoute(registration);
		respondJson(res, 200, result);
	} catch (error) {
		respondJson(res, 400, { error: { message: sanitizeError(error), type: "bad_request" } });
	}
}

function writeLeaseLine(ctx: LeaseContext, message: Record<string, unknown>): void {
	if (ctx.finished || ctx.res.writableEnded || ctx.res.destroyed) return;
	if (!ctx.res.headersSent) {
		ctx.res.writeHead(200, {
			"content-type": "application/x-ndjson",
			"cache-control": "no-store",
		});
	}
	ctx.res.write(`${JSON.stringify(message)}\n`);
}

function cleanupLease(leaseId: string, ctx: LeaseContext): void {
	if (ctx.cancelTimer) {
		clearTimeout(ctx.cancelTimer);
		ctx.cancelTimer = undefined;
	}
	ctx.finished = true;
	ctx.active = false;
	if (leases.get(leaseId) === ctx) leases.delete(leaseId);
}

async function handleLeaseAcquire(req: IncomingMessage, res: ServerResponse): Promise<void> {
	touch();
	let parsed: unknown;
	try {
		parsed = JSON.parse((await readBody(req, MAX_CONTROL_BODY_BYTES)).toString("utf8"));
	} catch (error) {
		respondJson(res, 400, { error: { message: `invalid lease request: ${sanitizeError(error)}`, type: "bad_request" } });
		return;
	}
	if (!isRecord(parsed) || typeof parsed.routeId !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(parsed.routeId)) {
		respondJson(res, 400, { error: { message: "routeId is required", type: "bad_request" } });
		return;
	}
	const routeId = parsed.routeId;
	const route = engine.getRoute(routeId);
	if (!route) {
		respondJson(res, 404, { error: { message: `route ${routeId} is not registered`, type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
		return;
	}
	const meta = {
		model: safeHeader(req, HEADER_MODEL, 128),
		clientPid: parseIntHeader(req, HEADER_CLIENT_PID),
		sessionId: safeHeader(req, HEADER_CLIENT_SESSION, 128),
		project: safeHeader(req, HEADER_CLIENT_PROJECT, 128),
	};
	const ctx: LeaseContext = { res, finished: false, active: false, canceling: false };
	const hooks: RequestHooks = {
		onDispatch(entry) {
			touch();
			ctx.active = true;
			ctx.entryId = entry.id;
			leases.set(entry.id, ctx);
			writeLeaseLine(ctx, {
				type: "granted",
				leaseId: entry.id,
				routeId: entry.routeId,
				groupId: entry.groupId,
				model: entry.model,
				retries: entry.retries,
			});
		},
		onCanceled(entry, state) {
			touch();
			if (state === "active") {
				ctx.canceling = true;
				ctx.active = true;
				writeLeaseLine(ctx, { type: "canceled", leaseId: entry.id, reason: "scheduler cancel" });
				// Give the client a moment to abort its transport and close the
				// control channel; otherwise release the slot on its behalf.
				ctx.cancelTimer = setTimeout(() => {
					if (ctx.finished) return;
					cleanupLease(entry.id, ctx);
					engine.complete(entry.id, "canceled");
					if (!res.writableEnded) res.end();
				}, 2000);
				ctx.cancelTimer.unref?.();
				return;
			}
			cleanupLease(entry.id, ctx);
			if (!res.headersSent && !res.writableEnded) {
				respondJson(res, 503, { error: { message: "bpx-endpoints queued lease canceled", type: "queue_canceled" } });
			} else {
				writeLeaseLine(ctx, { type: "canceled", leaseId: entry.id, reason: "scheduler cancel" });
				if (!res.writableEnded) res.end();
			}
		},
		onTimeout(entry) {
			touch();
			cleanupLease(entry.id, ctx);
			if (!res.headersSent && !res.writableEnded) {
				respondJson(res, 504, {
					error: {
						message: `bpx-endpoints queue timeout for ${route.profileId} after ${entry.remainingQueueMs}ms remaining`,
						type: "queue_timeout",
					},
				});
			} else {
				writeLeaseLine(ctx, { type: "timeout", leaseId: entry.id });
				if (!res.writableEnded) res.end();
			}
		},
	};
	const admitted = engine.admit(routeId, meta, hooks);
	if (!admitted.ok || !admitted.entry) {
		if (admitted.reason === "route_missing") {
			respondJson(res, 404, { error: { message: admitted.error ?? "route missing", type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
		} else {
			respondJson(res, 429, { error: { message: admitted.error ?? "queue full", type: "queue_full", code: "queue_full" } });
		}
		return;
	}
	ctx.entryId = admitted.entry.id;
	leases.set(ctx.entryId, ctx);
	ctx.active = admitted.entry.state === "active";
	res.once("close", () => {
		if (ctx.finished) return;
		const leaseId = ctx.entryId;
		if (!leaseId) return;
		const wasActive = ctx.active;
		cleanupLease(leaseId, ctx);
		if (wasActive) engine.complete(leaseId, "canceled");
		else engine.cancelRequest(leaseId, false);
	});
	if (req.aborted || res.destroyed) {
		const leaseId = ctx.entryId;
		if (leaseId) {
			const wasActive = ctx.active;
			cleanupLease(leaseId, ctx);
			if (wasActive) engine.complete(leaseId, "canceled");
			else engine.cancelRequest(leaseId, false);
		}
	}
}

async function handleLeaseAction(req: IncomingMessage, res: ServerResponse, leaseId: string, action: string): Promise<void> {
	touch();
	if (!leaseId) {
		respondJson(res, 400, { error: { message: "lease id is required", type: "bad_request" } });
		return;
	}
	let payload: Record<string, unknown> = {};
	try {
		const raw = await readBody(req, MAX_CONTROL_BODY_BYTES);
		if (raw.length > 0) payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
	} catch (error) {
		respondJson(res, 400, { error: { message: `invalid lease action body: ${sanitizeError(error)}`, type: "bad_request" } });
		return;
	}
	if (action === "busy") {
		const ctx = leases.get(leaseId);
		if (!ctx || ctx.finished) {
			respondJson(res, 404, { error: { message: `lease ${leaseId} not found`, type: "lease_missing" } });
			return;
		}
		const errorText = typeof payload.errorText === "string" ? payload.errorText.slice(0, 4000) : "";
		const classification = classifyRateLimit(errorText);
		let retryAfterMs = typeof payload.retryAfterMs === "number" && Number.isFinite(payload.retryAfterMs) && payload.retryAfterMs >= 0
			? Math.ceil(payload.retryAfterMs)
			: undefined;
		if (retryAfterMs === undefined) {
			// Lease transports surface provider errors as stream text rather than
			// HTTP headers; parse a plain "retry after Ns/ms" hint when present.
			const match = /retry[-\s]?after[:\s]+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?)?/i.exec(errorText);
			if (match) {
				const value = Number.parseFloat(match[1]!);
				if (Number.isFinite(value) && value >= 0) retryAfterMs = Math.ceil(match[2] && /^ms|milli/i.test(match[2]) ? value : value * 1000);
			}
		}
		const connectionFailure = classification.kind === "unknown" && isRetryableUpstreamConnectionError(errorText);
		if (retryAfterMs !== undefined && classification.kind === "unknown") classification.retryable = true;
		// Clear active before requeue: a zero-delay retry can synchronously grant
		// the slot and invoke onDispatch (which sets ctx.active = true) before
		// markUpstream... returns.
		ctx.active = false;
		const result = connectionFailure
			? engine.markUpstreamConnectionFailure(leaseId)
			: engine.markUpstream429(leaseId, { classification, retryAfterMs });
		if (!result.retried) ctx.active = true;
		respondJson(res, 200, { ok: true, ...result });
		return;
	}
	if (action === "release") {
		const ctx = leases.get(leaseId);
		if (!ctx || ctx.finished) {
			respondJson(res, 200, { ok: true, leaseId, alreadyReleased: true });
			return;
		}
		const rawOutcome = payload.outcome;
		const outcome: "completed" | "failed" | "canceled" =
			rawOutcome === "failed" || rawOutcome === "canceled" ? rawOutcome : "completed";
		const controlRes = ctx.res;
		cleanupLease(leaseId, ctx);
		engine.complete(leaseId, outcome);
		if (!controlRes.writableEnded) controlRes.end();
		respondJson(res, 200, { ok: true, leaseId, outcome });
		return;
	}
	respondJson(res, 404, { error: { message: `unknown lease action ${action}`, type: "not_found" } });
}

async function handleCommand(req: IncomingMessage, res: ServerResponse, command: string): Promise<void> {
	if (command !== "shutdown") touch();
	let payload: Record<string, unknown> = {};
	if (req.method === "POST") {
		try {
			const raw = await readBody(req, MAX_CONTROL_BODY_BYTES);
			if (raw.length > 0) payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
		} catch (error) {
			respondJson(res, 400, { error: { message: `invalid command body: ${sanitizeError(error)}`, type: "bad_request" } });
			return;
		}
	}
	const target = typeof payload.endpointId === "string" ? payload.endpointId : typeof payload.target === "string" ? payload.target : typeof payload.group === "string" ? payload.group : "";
	let result: CommandResult;
	switch (command) {
		case "pause":
			result = engine.pauseGroup(target);
			break;
		case "resume":
			result = engine.resumeGroup(target);
			break;
		case "clear":
			result = engine.clearGroup(target);
			break;
		case "cancel": {
			const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
			result = engine.cancelRequest(requestId, payload.allowActive === true);
			break;
		}
		case "reset-stats":
			result = engine.resetStats(target || undefined);
			await flushStats(true);
			break;
		case "shutdown":
			respondJson(res, 200, { ok: true });
			void shutdown("command");
			return;
		default:
			respondJson(res, 404, { error: { message: `unknown command ${command}`, type: "not_found" } });
			return;
	}
	respondJson(res, result.ok ? 200 : 409, result);
}

function validateRouteRegistration(value: unknown): RouteRegistration {
	if (!isRecord(value)) throw new Error("route registration must be an object");
	const routeId = requiredString(value.routeId, "routeId", /^[A-Za-z0-9_.-]{1,128}$/);
	const profileId = requiredString(value.profileId, "profileId", /^[^\s\u0000-\u001f]{1,128}$/);
	const endpointApi = requiredString(value.endpointApi, "endpointApi", /^[^\s\u0000-\u001f]{1,64}$/);
	const upstreamBaseUrl = requiredString(value.upstreamBaseUrl, "upstreamBaseUrl", /^https?:\/\/\S+$/i);
	new URL(upstreamBaseUrl);
	const policy = normalizePolicy(value.policy);
	const registration: RouteRegistration = {
		routeId,
		profileId,
		endpointApi,
		upstreamBaseUrl,
		policy,
	};
	if (typeof value.endpointLabel === "string" && value.endpointLabel.trim()) registration.endpointLabel = value.endpointLabel.trim().slice(0, 128);
	if (typeof value.concurrencyGroup === "string" && value.concurrencyGroup.trim()) {
		const group = value.concurrencyGroup.trim();
		if (group.length > 128 || /[\u0000-\u001f]/.test(group)) throw new Error("concurrencyGroup is invalid");
		registration.concurrencyGroup = group;
	}
	if (value.maxRequestBodyBytes !== undefined) {
		const limit = positiveInteger(value.maxRequestBodyBytes, MAX_BODY_BYTES, "maxRequestBodyBytes", 1);
		if (limit > MAX_BODY_BYTES) throw new Error(`maxRequestBodyBytes exceeds daemon limit ${MAX_BODY_BYTES}`);
		registration.maxRequestBodyBytes = limit;
	}
	return registration;
}

function normalizePolicy(value: unknown): SchedulerQueuePolicy {
	if (!isRecord(value)) return { ...DEFAULT_QUEUE_POLICY };
	const maxConcurrent = positiveInteger(value.maxConcurrent, DEFAULT_QUEUE_POLICY.maxConcurrent, "maxConcurrent", 1);
	const maxQueueSize = nonNegativeInteger(value.maxQueueSize, DEFAULT_QUEUE_POLICY.maxQueueSize, "maxQueueSize");
	const queueTimeoutMs = positiveInteger(value.queueTimeoutMs, DEFAULT_QUEUE_POLICY.queueTimeoutMs, "queueTimeoutMs", 1);
	const maxRetries = nonNegativeInteger(value.maxRetries, DEFAULT_QUEUE_POLICY.maxRetries, "maxRetries");
	const retryDelayMs = nonNegativeInteger(value.retryDelayMs, DEFAULT_QUEUE_POLICY.retryDelayMs, "retryDelayMs");
	if (value.strategy !== undefined && value.strategy !== "fifo" && value.strategy !== "round-robin") throw new Error('strategy must be "fifo" or "round-robin"');
	if (value.retryOnBusy !== undefined && typeof value.retryOnBusy !== "boolean") throw new Error("retryOnBusy must be a boolean");
	return {
		maxConcurrent,
		maxQueueSize,
		queueTimeoutMs,
		strategy: value.strategy === "round-robin" ? "round-robin" : "fifo",
		retryOnBusy: value.retryOnBusy === undefined ? DEFAULT_QUEUE_POLICY.retryOnBusy : value.retryOnBusy,
		maxRetries,
		retryDelayMs,
	};
}

async function handleProxyRequest(req: IncomingMessage, res: ServerResponse, requestUrl: URL): Promise<void> {
	touch();
	const proxyPrefix = "/proxy/";
	const afterPrefix = requestUrl.pathname.slice(proxyPrefix.length);
	const slashIndex = afterPrefix.indexOf("/");
	const routeId = slashIndex < 0 ? afterPrefix : afterPrefix.slice(0, slashIndex);
	const upstreamPath = slashIndex < 0 ? "/" : afterPrefix.slice(slashIndex);
	if (!routeId) {
		respondJson(res, 400, { error: { message: "missing route id", type: "bad_request" } });
		return;
	}
	const method = (req.method ?? "GET").toUpperCase();
	if (method === "CONNECT" || method === "TRACE") {
		respondJson(res, 405, { error: { message: "method not allowed", type: "method_not_allowed" } });
		return;
	}
	const route = engine.getRoute(routeId);
	if (!route) {
		respondJson(res, 404, { error: { message: `route ${routeId} is not registered`, type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
		return;
	}
	if (!pathAllowed(route.basePath, upstreamPath)) {
		respondJson(res, 403, { error: { message: "path is outside the registered upstream base path", type: "forbidden" } });
		return;
	}
	// Immediate pre-admission rejection for a declared body length over the
	// configured cap. Bodies without Content-Length (chunked uploads) are still
	// bounded while streaming at dispatch; waiting requests never buffer bodies.
	if (route.maxRequestBodyBytes !== undefined) {
		const declaredHeader = req.headers["content-length"];
		const declared = Array.isArray(declaredHeader) ? Number.parseInt(declaredHeader[0] ?? "", 10) : Number.parseInt(declaredHeader ?? "", 10);
		if (Number.isFinite(declared) && declared > route.maxRequestBodyBytes) {
			respondJson(res, 413, {
				error: {
					message: `request body too large for ${route.profileId}: ${route.maxRequestBodyBytes} byte cap`,
					type: "payload_too_large",
				},
			});
			return;
		}
	}
	const query = requestUrl.search;
	const meta = {
		model: safeHeader(req, HEADER_MODEL, 128),
		clientPid: parseIntHeader(req, HEADER_CLIENT_PID),
		sessionId: safeHeader(req, HEADER_CLIENT_SESSION, 128),
		project: safeHeader(req, HEADER_CLIENT_PROJECT, 128),
	};
	const ctx: ProxyContext = {
		clientClosed: false,
		finished: false,
		headersSent: false,
	};
	const hooks: RequestHooks = {
		onDispatch(entry) {
			touch();
			void dispatchUpstream(entry, ctx, req, res, route, upstreamPath, query).catch((error) => {
				log(`dispatch failed: ${sanitizeError(error)}`);
				if (!ctx.finished) {
					ctx.finished = true;
					cleanupProxyContext(entry.id, ctx);
					if (!res.headersSent && !res.writableEnded && !ctx.clientClosed) {
						respondJson(res, 502, { error: { message: "scheduler dispatch failed", type: "scheduler_error" } });
					} else if (!res.writableEnded) {
						res.destroy();
					}
					engine.complete(entry.id, "failed");
				}
			});
		},
		onCanceled(entry, state) {
			touch();
			ctx.finished = true;
			if (state === "active") {
				ctx.currentAbort?.abort();
				const upstreamReq = ctx.upstreamReq;
				const upstreamRes = ctx.upstreamRes;
				if (upstreamReq || upstreamRes) {
					let released = false;
					let graceTimer: ReturnType<typeof setTimeout> | undefined;
					const release = () => {
						if (released) return;
						released = true;
						if (fallbackTimer) clearTimeout(fallbackTimer);
						if (graceTimer) clearTimeout(graceTimer);
						cleanupProxyContext(entry.id, ctx);
						engine.complete(entry.id, "canceled");
					};
					// The daemon's client socket can emit close before the upstream
					// server observes the disconnect (notably on Windows). A short
					// grace keeps the next queued request from overlapping a stream the
					// provider still counts as active.
					const scheduleRelease = () => {
						if (graceTimer) return;
						graceTimer = setTimeout(release, 50);
						graceTimer.unref?.();
					};
					const fallbackTimer = setTimeout(release, 1500);
					fallbackTimer.unref?.();
					upstreamReq?.once("close", scheduleRelease);
					upstreamRes?.once("close", scheduleRelease);
					upstreamReq?.destroy();
					upstreamRes?.destroy();
				} else {
					cleanupProxyContext(entry.id, ctx);
					engine.complete(entry.id, "canceled");
				}
				if (!res.writableEnded) {
					if (ctx.headersSent) res.destroy();
					else if (!ctx.clientClosed) respondJson(res, 503, { error: { message: "bpx-endpoints request canceled", type: "queue_canceled" } });
				}
			} else {
				cleanupProxyContext(entry.id, ctx);
				if (!ctx.clientClosed && !res.headersSent && !res.writableEnded) {
					respondJson(res, 503, { error: { message: "bpx-endpoints queued request canceled", type: "queue_canceled" } });
				}
			}
		},
		onTimeout(entry) {
			touch();
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx);
			if (!ctx.clientClosed && !res.headersSent && !res.writableEnded) {
				respondJson(res, 504, {
					error: {
						message: `bpx-endpoints queue timeout for ${route.profileId} after ${entry.remainingQueueMs}ms remaining`,
						type: "queue_timeout",
					},
				});
			}
		},
	};
	const admitted = engine.admit(routeId, meta, hooks);
	if (!admitted.ok || !admitted.entry) {
		if (admitted.reason === "route_missing") {
			respondJson(res, 404, { error: { message: admitted.error ?? "route missing", type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
		} else {
			respondJson(res, 429, { error: { message: admitted.error ?? "queue full", type: "queue_full", code: "queue_full" } });
		}
		return;
	}
	ctx.entry = admitted.entry;
	res.once("close", () => {
		if (res.writableFinished || ctx.clientClosed || ctx.finished) return;
		ctx.clientClosed = true;
		if (!ctx.entry) return;
		engine.cancelRequest(ctx.entry.id, true);
	});
	if (req.aborted || res.destroyed) {
		ctx.clientClosed = true;
		engine.cancelRequest(admitted.entry.id, true);
	}
}

async function dispatchUpstream(
	entry: RequestRecord,
	ctx: ProxyContext,
	req: IncomingMessage,
	res: ServerResponse,
	route: { routeId: string; profileId: string; groupId: string; upstreamOrigin: string; basePath: string; endpointApi: string; maxRequestBodyBytes?: number },
	upstreamPath: string,
	query: string,
): Promise<void> {
	if (ctx.finished || ctx.clientClosed || entry.finished || entry.state !== "active") return;
	const attemptAbort = new AbortController();
	ctx.currentAbort = attemptAbort;
	let body = bodies.get(entry.id);
	if (body === undefined) {
		try {
			body = await readBody(req, route.maxRequestBodyBytes ?? MAX_BODY_BYTES, attemptAbort.signal, UPLOAD_TIMEOUT_MS);
		} catch (error) {
			if (ctx.finished || ctx.clientClosed || entry.finished) return;
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx);
			const tooLarge = error instanceof Error && error.message === "request body too large";
			const uploadTimeout = error instanceof Error && error.message === "request body timeout";
			if (!res.headersSent && !res.writableEnded) {
				respondJson(res, tooLarge ? 413 : uploadTimeout ? 408 : 400, {
					error: {
						message: tooLarge
							? route.maxRequestBodyBytes !== undefined
								? `request body too large for ${route.profileId}: ${route.maxRequestBodyBytes} byte cap`
								: "request body too large for scheduler"
							: uploadTimeout
								? "request body upload timed out"
								: "failed to read request body",
						type: tooLarge ? "payload_too_large" : uploadTimeout ? "upload_timeout" : "bad_request",
					},
				});
			}
			engine.complete(entry.id, "failed");
			return;
		}
		if (ctx.finished || ctx.clientClosed || entry.finished) return;
	}
	bodies.set(entry.id, body);
	if (entry.finished || entry.state !== "active" || ctx.clientClosed) return;
	let upstreamUrl: URL;
	try {
		upstreamUrl = new URL(`${route.upstreamOrigin}${upstreamPath}${query}`);
	} catch {
		ctx.finished = true;
		cleanupProxyContext(entry.id, ctx);
		if (!res.headersSent) respondJson(res, 502, { error: { message: "invalid upstream URL", type: "upstream_error" } });
		engine.complete(entry.id, "failed");
		return;
	}
	const headers = buildUpstreamHeaders(req, body.length);
	const transport = upstreamUrl.protocol === "https:" ? httpsRequest : httpRequest;
	const upstreamReq = transport(upstreamUrl, { method: req.method, headers }, (upstreamRes) => {
		void handleUpstreamResponse(entry, ctx, res, upstreamRes, upstreamReq).catch((error) => {
			log(`upstream response failed: ${sanitizeError(error)}`);
			if (ctx.finished) return;
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx);
			if (!res.headersSent && !res.writableEnded) {
				respondJson(res, 502, { error: { message: "bpx-endpoints upstream response failed", type: "upstream_error" } });
			} else if (!res.writableEnded) {
				res.destroy();
			}
			engine.complete(entry.id, "failed");
		});
	});
	ctx.upstreamReq = upstreamReq;
	armUpstreamIdleTimer(entry, ctx, res);
	const onAbort = () => {
		upstreamReq.destroy();
		ctx.currentAbort?.signal.removeEventListener("abort", onAbort);
	};
	attemptAbort.signal.addEventListener("abort", onAbort, { once: true });
	upstreamReq.on("error", (error) => {
		if (ctx.finished) return;
		if (ctx.currentAbort !== attemptAbort) return;
		if (ctx.clientClosed || attemptAbort.signal.aborted) {
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx);
			engine.complete(entry.id, "canceled");
			return;
		}
		if (
			entry.state === "active" &&
			!entry.finished &&
			!entry.canceling &&
			!ctx.clientClosed &&
			!ctx.headersSent &&
			!ctx.upstreamRes &&
			!res.headersSent &&
			!res.writableEnded &&
			isRetryableUpstreamConnectionError(error)
		) {
			// Clear the failed attempt BEFORE requeueing: a zero-delay retry can
			// dispatch synchronously and install a new attempt in ctx.
			if (ctx.upstreamIdleTimer) {
				clearTimeout(ctx.upstreamIdleTimer);
				ctx.upstreamIdleTimer = undefined;
			}
			if (ctx.currentAbort === attemptAbort) ctx.currentAbort = undefined;
			if (ctx.upstreamReq === upstreamReq) ctx.upstreamReq = undefined;
			ctx.upstreamRes = undefined;
			attemptAbort.signal.removeEventListener("abort", onAbort);
			const decision = engine.markUpstreamConnectionFailure(entry.id);
			if (decision.retried) return;
		}
		ctx.finished = true;
		cleanupProxyContext(entry.id, ctx);
		if (!res.headersSent && !res.writableEnded) {
			respondJson(res, 502, { error: { message: `bpx-endpoints upstream connection failed: ${sanitizeError(error)}`, type: "upstream_error" } });
		} else if (!res.writableEnded) {
			res.destroy();
		}
		engine.complete(entry.id, "failed");
	});
	if (body.length > 0) upstreamReq.write(body);
	upstreamReq.end();
}

async function handleUpstreamResponse(
	entry: RequestRecord,
	ctx: ProxyContext,
	res: ServerResponse,
	upstreamRes: IncomingMessage,
	upstreamReq: ReturnType<typeof httpRequest>,
): Promise<void> {
	ctx.upstreamRes = upstreamRes;
	ctx.upstreamRes.on("error", () => {
		// Handled via the response/abort paths; avoid unhandled error events.
	});
	upstreamRes.on("data", () => {
		if (!ctx.finished) refreshUpstreamIdleTimer(entry, ctx, res);
	});
	const status = upstreamRes.statusCode ?? 502;
	if (status === 429) {
		const collected = await collectStream(upstreamRes, MAX_429_BODY_BYTES);
		if (ctx.finished || ctx.clientClosed || entry.finished) return;
		const classification = classifyRateLimit(collected.toString("utf8"), upstreamRes.headers);
		const retryAfterMs = parseRetryAfterMs(upstreamRes.headers);
		// Clear this attempt BEFORE requeueing: a zero-delay retry can dispatch
		// synchronously and install a new attempt in ctx.
		if (ctx.upstreamIdleTimer) {
			clearTimeout(ctx.upstreamIdleTimer);
			ctx.upstreamIdleTimer = undefined;
		}
		ctx.currentAbort = undefined;
		ctx.upstreamReq = undefined;
		ctx.upstreamRes = undefined;
		const decision = engine.markUpstream429(entry.id, { classification, retryAfterMs });
		if (decision.retried) {
			// Keep the client connection and body buffer for the next dispatch.
			return;
		}
		// Not retryable (quota/billing/auth or retries exhausted): forward the
		// original 429 response unchanged so genuine failures are visible.
		if (ctx.finished || ctx.clientClosed || res.headersSent || res.writableEnded) return;
		const responseHeaders = filterResponseHeaders(upstreamRes.headers);
		responseHeaders["content-length"] = String(collected.length);
		delete responseHeaders["transfer-encoding"];
		ctx.headersSent = true;
		res.writeHead(status, responseHeaders);
		res.end(collected);
		const onDone = () => {
			if (ctx.finished) return;
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx);
			engine.complete(entry.id, "completed");
		};
		res.once("finish", onDone);
		if (res.writableFinished) onDone();
		return;
	}
	if (ctx.finished || ctx.clientClosed || res.headersSent || res.writableEnded) {
		upstreamRes.destroy();
		upstreamReq.destroy();
		return;
	}
	const responseHeaders = filterResponseHeaders(upstreamRes.headers);
	ctx.headersSent = true;
	res.writeHead(status, responseHeaders);
	upstreamRes.pipe(res);
	upstreamRes.once("error", () => {
		if (ctx.finished) return;
		ctx.finished = true;
		cleanupProxyContext(entry.id, ctx);
		if (!res.writableEnded) res.destroy();
		engine.complete(entry.id, "failed");
	});
	const finish = (outcome: "completed" | "failed") => {
		if (ctx.finished) return;
		ctx.finished = true;
		cleanupProxyContext(entry.id, ctx);
		engine.complete(entry.id, outcome);
	};
	// The upstream response is fully consumed once the upstream stream ends.
	// modern pi-ai adapters can cancel the client stream right after reading the
	// final SSE marker, so waiting for the client socket to flush would
	// misclassify completed streams as canceled and briefly hold a dead slot.
	upstreamRes.once("end", () => finish("completed"));
	res.once("finish", () => finish("completed"));
	res.once("close", () => {
		if (res.writableFinished || ctx.finished) return;
		if (ctx.clientClosed) return;
		ctx.clientClosed = true;
		if (ctx.entry) engine.cancelRequest(ctx.entry.id, true);
		else finish("failed");
	});
}

function cleanupProxyContext(entryId: string, ctx: ProxyContext): void {
	bodies.delete(entryId);
	if (ctx.currentAbort) {
		ctx.currentAbort = undefined;
	}
	if (ctx.upstreamIdleTimer) {
		clearTimeout(ctx.upstreamIdleTimer);
		ctx.upstreamIdleTimer = undefined;
	}
	ctx.upstreamReq = undefined;
	ctx.upstreamRes = undefined;
}

function refreshUpstreamIdleTimer(entry: RequestRecord, ctx: ProxyContext, res: ServerResponse): void {
	if (UPSTREAM_IDLE_TIMEOUT_MS <= 0 || ctx.finished) return;
	if (ctx.upstreamIdleTimer) clearTimeout(ctx.upstreamIdleTimer);
	const timer = setTimeout(() => {
		if (ctx.finished) return;
		ctx.finished = true;
		ctx.currentAbort?.abort();
		ctx.upstreamReq?.destroy();
		ctx.upstreamRes?.destroy();
		if (!res.headersSent && !res.writableEnded && !ctx.clientClosed) {
			respondJson(res, 504, { error: { message: "bpx-endpoints upstream idle timeout", type: "upstream_timeout" } });
		} else if (!res.writableEnded) {
			res.destroy();
		}
		cleanupProxyContext(entry.id, ctx);
		engine.complete(entry.id, "failed");
	}, UPSTREAM_IDLE_TIMEOUT_MS);
	timer.unref?.();
	ctx.upstreamIdleTimer = timer;
}

function armUpstreamIdleTimer(entry: RequestRecord, ctx: ProxyContext, res: ServerResponse): void {
	if (UPSTREAM_IDLE_TIMEOUT_MS <= 0 || ctx.finished) return;
	if (ctx.upstreamIdleTimer) clearTimeout(ctx.upstreamIdleTimer);
	const timer = setTimeout(() => {
		if (ctx.finished) return;
		ctx.finished = true;
		ctx.currentAbort?.abort();
		ctx.upstreamReq?.destroy();
		ctx.upstreamRes?.destroy();
		if (!res.headersSent && !res.writableEnded && !ctx.clientClosed) {
			respondJson(res, 504, { error: { message: "bpx-endpoints upstream idle timeout", type: "upstream_timeout" } });
		} else if (!res.writableEnded) {
			res.destroy();
		}
		cleanupProxyContext(entry.id, ctx);
		engine.complete(entry.id, "failed");
	}, UPSTREAM_IDLE_TIMEOUT_MS);
	timer.unref?.();
	ctx.upstreamIdleTimer = timer;
}

function buildUpstreamHeaders(req: IncomingMessage, bodyLength: number): Record<string, string | string[]> {
	const skip = new Set([
		"connection",
		"keep-alive",
		"proxy-authenticate",
		"proxy-authorization",
		"te",
		"trailer",
		"transfer-encoding",
		"upgrade",
		"host",
		"content-length",
	]);
	const output: Record<string, string | string[]> = {};
	const raw = req.rawHeaders ?? [];
	for (let index = 0; index + 1 < raw.length; index += 2) {
		const name = raw[index]!;
		const value = raw[index + 1]!;
		const lower = name.toLowerCase();
		if (skip.has(lower) || lower.startsWith("x-bpx-")) continue;
		const existing = output[name];
		if (existing === undefined) output[name] = value;
		else if (Array.isArray(existing)) existing.push(value);
		else output[name] = [existing, value];
	}
	const method = (req.method ?? "GET").toUpperCase();
	if (bodyLength > 0 || method === "POST" || method === "PUT" || method === "PATCH") {
		output["content-length"] = String(bodyLength);
	}
	return output;
}

function filterResponseHeaders(headers: IncomingMessage["headers"]): Record<string, string | string[]> {
	const skip = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
	const output: Record<string, string | string[]> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value === undefined) continue;
		const lower = name.toLowerCase();
		if (skip.has(lower) || lower.startsWith("x-bpx-")) continue;
		output[name] = value;
	}
	return output;
}

function pathAllowed(basePath: string, requestedPath: string): boolean {
	if (!requestedPath.startsWith("/")) return false;
	let decoded: string;
	try {
		decoded = decodeURIComponent(requestedPath);
	} catch {
		return false;
	}
	if (decoded.includes("\u0000")) return false;
	if (/(^|\/)\.\.(\/|$)/.test(decoded)) return false;
	if (basePath === "/") return true;
	return requestedPath === basePath || requestedPath.startsWith(`${basePath}/`);
}

function safeHeader(req: IncomingMessage, name: string, maxLength: number): string | undefined {
	const raw = req.headers[name.toLowerCase()];
	const value = Array.isArray(raw) ? raw[0] : raw;
	if (!value) return undefined;
	const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength);
	return cleaned || undefined;
}

function parseIntHeader(req: IncomingMessage, name: string): number | undefined {
	const value = safeHeader(req, name, 24);
	if (!value) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function readBody(req: IncomingMessage, limit: number, signal?: AbortSignal, timeoutMs = UPLOAD_TIMEOUT_MS): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let settled = false;
		const uploadTimer = setTimeout(() => finish(new Error("request body timeout")), Math.max(1, timeoutMs));
		uploadTimer.unref?.();
		const cleanup = () => {
			clearTimeout(uploadTimer);
			req.off("data", onData);
			req.off("end", onEnd);
			req.off("error", onError);
			req.off("aborted", onAborted);
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (error: unknown, value?: Buffer) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (error) reject(error);
			else resolve(value ?? Buffer.alloc(0));
		};
		const onData = (chunk: Buffer | string) => {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			total += buffer.length;
			if (total > limit) {
				finish(new Error("request body too large"));
				return;
			}
			chunks.push(buffer);
		};
		const onEnd = () => finish(undefined, Buffer.concat(chunks));
		const onError = (error: unknown) => finish(error);
		const onAborted = () => finish(new Error("request aborted"));
		const onAbort = () => finish(new Error("request aborted"));
		if (signal?.aborted) return finish(new Error("request aborted"));
		req.on("data", onData);
		req.on("end", onEnd);
		req.on("error", onError);
		req.on("aborted", onAborted);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function collectStream(stream: IncomingMessage, limit: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let settled = false;
		const cleanup = () => {
			stream.off("data", onData);
			stream.off("end", onEnd);
			stream.off("error", onError);
			stream.off("aborted", onAborted);
		};
		const finish = (error: unknown, value?: Buffer) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (error) reject(error);
			else resolve(value ?? Buffer.alloc(0));
		};
		const onData = (chunk: Buffer | string) => {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			total += buffer.length;
			if (total > limit) {
				stream.resume();
				finish(new Error("upstream response body too large"));
				return;
			}
			chunks.push(buffer);
		};
		const onEnd = () => finish(undefined, Buffer.concat(chunks));
		const onError = (error: unknown) => finish(error);
		const onAborted = () => finish(new Error("upstream response aborted"));
		stream.on("data", onData);
		stream.on("end", onEnd);
		stream.on("error", onError);
		stream.on("aborted", onAborted);
	});
}

function respondJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
	if (res.writableEnded || res.destroyed) return;
	const payload = Buffer.from(JSON.stringify(body));
	const headers: Record<string, string | number> = {
		"content-type": "application/json",
		"content-length": payload.length,
		...extraHeaders,
	};
	if (!res.headersSent) res.writeHead(status, headers);
	res.end(payload);
}

function requiredString(value: unknown, field: string, pattern: RegExp): string {
	if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${field} is invalid`);
	return value;
}

function positiveInteger(value: unknown, fallback: number, field: string, min: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Error(`${field} must be an integer >= ${min}`);
	return value;
}

function nonNegativeInteger(value: unknown, fallback: number, field: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error(`${field} must be a non-negative integer`);
	return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.replace(/[\r\n]+/g, " ").slice(0, 200);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch(async (error) => {
	log(`failed to start: ${sanitizeError(error)}`);
	await releaseDaemonLock().catch(() => undefined);
	process.exit(1);
});
