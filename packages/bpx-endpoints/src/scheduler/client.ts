/**
 * Scheduler client — daemon discovery, on-demand startup, route registration,
 * authenticated control commands and proxy fetch rewriting.
 *
 * Deliberately Pi-independent: a Pitwall or any other local tool can reuse this
 * client with its own routes and metadata provider.
 */

import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, unlink } from "node:fs/promises";
import { openSync, closeSync, writeSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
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
	type CommandResult,
	type DaemonStateFile,
	type RouteRegistration,
	type RouteRegistrationResponse,
	type SchedulerStatus,
} from "./protocol.ts";
import { daemonHttpRequest, getLiveDaemonState, getSchedulerPaths, isProcessAlive, lockAgeMs, readDaemonState, verifyDaemonIdentity, type SchedulerPaths } from "./state.ts";

const SPAWN_LOCK_STALE_MS = 15_000;
const DAEMON_START_TIMEOUT_MS = 12_000;

type FetchInput = string | URL | Request;
type FetchBody = RequestInit["body"];

export interface ClientRouteSpec extends Omit<RouteRegistration, "routeId"> {
	routeId?: string;
}

export interface ClientMetadata {
	sessionId?: string;
	project?: string;
	model?: string;
}

export interface RegisterRoutesResult {
	state: DaemonStateFile;
	responses: RouteRegistrationResponse[];
}

export function makeRouteId(profileId: string, upstreamBaseUrl: string): string {
	const normalized = normalizeUpstreamBase(upstreamBaseUrl).href;
	const hash = createHash("sha256").update(`${profileId}\n${normalized}`).digest("hex").slice(0, 20);
	return `r_${hash}`;
}

export function normalizeUpstreamBase(baseUrl: string): URL {
	const parsed = new URL(baseUrl);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`upstream base URL must be http(s): ${baseUrl}`);
	return parsed;
}

function normalizedBasePath(baseUrl: string): string {
	return normalizeUpstreamBase(baseUrl).pathname.replace(/\/+$/, "") || "/";
}

function routeMatchesUrl(route: ClientRouteSpec, target: URL): boolean {
	let base: URL;
	try {
		base = normalizeUpstreamBase(route.upstreamBaseUrl);
	} catch {
		return false;
	}
	if (base.origin !== target.origin) return false;
	const basePath = base.pathname.replace(/\/+$/, "") || "/";
	if (basePath === "/") return true;
	return target.pathname === basePath || target.pathname.startsWith(`${basePath}/`);
}

/** Ensure a healthy daemon exists for this runtime directory and return its state. */
export async function ensureDaemon(
	paths: SchedulerPaths = getSchedulerPaths(),
	options: { idleTimeoutMs?: number } = {},
): Promise<DaemonStateFile> {
	const existing = await getLiveDaemonState(paths);
	if (existing) return existing;
	await mkdir(paths.dir, { recursive: true, mode: 0o700 });
	try {
		await chmod(paths.dir, 0o700);
	} catch {
		// Windows / unsupported filesystem: best effort
	}
	const lockHeld = await acquireSpawnLock(paths);
	try {
		const recheck = await getLiveDaemonState(paths);
		if (recheck) return recheck;
		if (!lockHeld) {
			// Another client owns the startup lock; wait for its daemon instead of
			// spawning a racing second process without the lock.
			return await waitForDaemon(paths);
		}
		await spawnDaemon(paths, options.idleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS);
		return await waitForDaemon(paths);
	} finally {
		if (lockHeld) await releaseSpawnLock(paths);
	}
}

async function spawnDaemon(paths: SchedulerPaths, idleTimeoutMs: number): Promise<void> {
	// The packaged daemon is a pre-bundled .mjs file: Node's native TypeScript
	// stripping refuses .ts files inside node_modules. Fall back to daemon.ts
	// only in a source checkout where the bundle has not been built.
	const bundled = fileURLToPath(new URL("./daemon.mjs", import.meta.url));
	const source = fileURLToPath(new URL("./daemon.ts", import.meta.url));
	const daemonEntry = existsSync(bundled) ? bundled : source;
	const executable = resolveNodeExecutable();
	// Create the log file with owner-only permissions here; the daemon appends
	// its own diagnostics so startup works without passing inherited stdio
	// handles (which behave differently on Windows).
	const logFd = openSync(paths.log, "a", 0o600);
	closeSync(logFd);
	await new Promise<void>((resolve, reject) => {
		const child = spawn(executable, [daemonEntry], {
			detached: true,
			stdio: "ignore",
			env: {
				...process.env,
				BPX_SCHEDULER_RUNTIME_DIR: paths.dir,
				BPX_SCHEDULER_IDLE_MS: process.env.BPX_SCHEDULER_IDLE_MS ?? String(Math.max(1000, Math.floor(idleTimeoutMs))),
			},
		});
		child.once("error", (error) => {
			const hint = process.env.BPX_SCHEDULER_NODE
				? `BPX_SCHEDULER_NODE=${JSON.stringify(process.env.BPX_SCHEDULER_NODE)} is not executable`
				: "install Node.js 22.19+ on PATH or set BPX_SCHEDULER_NODE to its binary";
			reject(new Error(`bpx-endpoints scheduler cannot spawn Node executable ${JSON.stringify(executable)}: ${error.message}. Fix: ${hint}.`));
		});
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}

function resolveNodeExecutable(): string {
	if (process.env.BPX_SCHEDULER_NODE) return process.env.BPX_SCHEDULER_NODE;
	if (process.versions.bun) return "node";
	return process.execPath;
}

async function waitForDaemon(paths: SchedulerPaths): Promise<DaemonStateFile> {
	const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const state = await getLiveDaemonState(paths, 800);
		if (state) return state;
		await sleep(50);
	}
	let tail = "";
	try {
		tail = (await readFile(paths.log, "utf8")).trim().split(/\r?\n/).slice(-4).join(" | ");
	} catch {
		// log absent or unreadable
	}
	throw new Error(`bpx-endpoints scheduler daemon did not start within ${DAEMON_START_TIMEOUT_MS}ms (see ${paths.log})${tail ? `: ${tail}` : " (log is empty)"}`);
}

async function acquireSpawnLock(paths: SchedulerPaths): Promise<boolean> {
	const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
	for (;;) {
		try {
			const fd = openSync(paths.spawnLock, "wx", 0o600);
			writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
			closeSync(fd);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			// On Windows an existing file held by another process can surface as
			// EPERM/EACCES instead of EEXIST. Treat those as lock contention too.
			const contention = code === "EEXIST" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
			if (!contention) throw error;
			if (await spawnLockStale(paths.spawnLock)) {
				await unlink(paths.spawnLock).catch(() => undefined);
				await sleep(25);
				continue;
			}
			if (Date.now() >= deadline) return false;
			await sleep(50);
		}
	}
}

async function spawnLockStale(lockPath: string): Promise<boolean> {
	const age = lockAgeMs(lockPath);
	if (age === undefined) return false;
	try {
		const raw = JSON.parse(await readFile(lockPath, "utf8")) as { pid?: number };
		if (typeof raw.pid === "number") return !isProcessAlive(raw.pid);
		// Readable but incomplete — wait for a rewrite unless it's very old.
		return age > SPAWN_LOCK_STALE_MS;
	} catch {
		// The owner may still be between open() and write(). Only treat an
		// unreadable lock as stale once it has had time to be written.
		return age > 2000;
	}
}

async function releaseSpawnLock(paths: SchedulerPaths): Promise<void> {
	try {
		const raw = JSON.parse(await readFile(paths.spawnLock, "utf8")) as { pid?: number };
		if (raw.pid === process.pid) await unlink(paths.spawnLock).catch(() => undefined);
	} catch {
		// already gone
	}
}

export interface LeaseGrantMessage {
	type: "granted";
	leaseId: string;
	routeId: string;
	groupId: string;
	model?: string;
	retries: number;
}

interface LeaseGrantWaiter {
	resolve: (message: LeaseGrantMessage) => void;
	reject: (error: Error) => void;
}

export class LeaseError extends Error {
	readonly status?: number;
	readonly code?: string;
	constructor(message: string, options: { status?: number; code?: string } = {}) {
		super(message);
		this.name = "LeaseError";
		this.status = options.status;
		this.code = options.code;
	}
}

/**
 * One open lease control channel. The HTTP response stays open for the whole
 * stream; a dropped connection (client crash) frees the daemon slot, and
 * scheduler cancel writes a canceled line the wrapper uses to abort the
 * underlying WebSocket/AWS stream.
 */
export class LeaseConnection {
	private readonly state: DaemonStateFile;
	private readonly req: ReturnType<typeof httpRequest>;
	private res?: import("node:http").IncomingMessage;
	private grantQueue: LeaseGrantMessage[] = [];
	private waiters: LeaseGrantWaiter[] = [];
	private buffer = "";
	private closed = false;
	private released = false;
	private terminalError?: Error;
	private readonly cancelListeners = new Set<(error: Error) => void>();
	private readonly closeListeners = new Set<(error: Error) => void>();
	currentLeaseId: string | undefined;

	constructor(state: DaemonStateFile, req: ReturnType<typeof httpRequest>, onFirstGrant: (conn: LeaseConnection) => void) {
		this.state = state;
		this.req = req;
		onFirstGrant(this);
	}

	/** Attach the response stream after the daemon accepts the lease request. */
	attachResponse(res: import("node:http").IncomingMessage, timeoutMs: number): Promise<void> {
		this.res = res;
		const unexpected = (error: Error) => this.finish(error, !this.released && !this.terminalError);
		res.on("data", (chunk: Buffer | string) => this.onData(chunk));
		res.on("end", () => unexpected(new LeaseError("scheduler lease control stream ended", { code: "lease_closed" })));
		res.on("close", () => unexpected(new LeaseError("scheduler lease control stream closed", { code: "lease_closed" })));
		res.on("error", (error) => unexpected(error));
		this.req.on("error", (error) => unexpected(error));
		return this.waitForGrant(timeoutMs).then(() => undefined);
	}

	private onData(chunk: Buffer | string): void {
		this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
		for (;;) {
			const index = this.buffer.indexOf("\n");
			if (index < 0) break;
			const line = this.buffer.slice(0, index).trim();
			this.buffer = this.buffer.slice(index + 1);
			if (!line) continue;
			let message: Record<string, unknown>;
			try {
				message = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			this.handleMessage(message);
		}
	}

	private handleMessage(message: Record<string, unknown>): void {
		if (message.type === "granted" && typeof message.leaseId === "string" && typeof message.routeId === "string") {
			const grant: LeaseGrantMessage = {
				type: "granted",
				leaseId: message.leaseId,
				routeId: message.routeId,
				groupId: typeof message.groupId === "string" ? message.groupId : "",
				model: typeof message.model === "string" ? message.model : undefined,
				retries: typeof message.retries === "number" ? message.retries : 0,
			};
			this.currentLeaseId = grant.leaseId;
			const waiter = this.waiters.shift();
			if (waiter) waiter.resolve(grant);
			else this.grantQueue.push(grant);
			return;
		}
		if (message.type === "canceled") {
			const error = new LeaseError(typeof message.reason === "string" ? message.reason : "scheduler lease canceled", { code: "lease_canceled" });
			this.terminalError = error;
			for (const listener of this.cancelListeners) listener(error);
			this.rejectWaiters(error);
			return;
		}
		if (message.type === "timeout") {
			const error = new LeaseError("scheduler lease queue timeout", { code: "lease_timeout" });
			this.terminalError = error;
			for (const listener of this.cancelListeners) listener(error);
			this.rejectWaiters(error);
			return;
		}
	}

	private rejectWaiters(error: Error): void {
		while (this.waiters.length > 0) this.waiters.shift()!.reject(error);
	}

	private finish(error: Error, notifyClose: boolean): void {
		if (this.closed) return;
		this.closed = true;
		if (!this.terminalError) this.terminalError = error;
		this.rejectWaiters(this.terminalError);
		if (notifyClose) {
			for (const listener of this.closeListeners) listener(this.terminalError);
		}
	}

	waitForGrant(timeoutMs = 0): Promise<LeaseGrantMessage> {
		if (this.grantQueue.length > 0) return Promise.resolve(this.grantQueue.shift()!);
		if (this.terminalError) return Promise.reject(this.terminalError);
		if (this.closed) return Promise.reject(new LeaseError("scheduler lease control stream closed", { code: "lease_closed" }));
		return new Promise<LeaseGrantMessage>((resolve, reject) => {
			const waiter: LeaseGrantWaiter = {
				resolve: (message) => {
					if (timer) clearTimeout(timer);
					resolve(message);
				},
				reject: (error) => {
					if (timer) clearTimeout(timer);
					reject(error);
				},
			};
			let timer: ReturnType<typeof setTimeout> | undefined;
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					const index = this.waiters.indexOf(waiter);
					if (index >= 0) this.waiters.splice(index, 1);
					reject(new LeaseError("scheduler lease grant timed out", { code: "lease_timeout" }));
				}, timeoutMs);
				timer.unref?.();
			}
			this.waiters.push(waiter);
		});
	}

	onCancel(listener: (error: Error) => void): () => void {
		this.cancelListeners.add(listener);
		return () => this.cancelListeners.delete(listener);
	}

	onUnexpectedClose(listener: (error: Error) => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	async reportBusy(errorText: string, retryAfterMs?: number): Promise<{ retried: boolean; retries: number; delayMs?: number }> {
		const leaseId = this.currentLeaseId;
		if (!leaseId) throw new LeaseError("lease has not been granted", { code: "lease_missing" });
		const body: Record<string, unknown> = { errorText };
		if (retryAfterMs !== undefined) body.retryAfterMs = retryAfterMs;
		const response = await daemonHttpRequest(this.state, "POST", `/v1/leases/${encodeURIComponent(leaseId)}/busy`, {
			body: JSON.stringify(body),
			timeoutMs: 5000,
		});
		const parsed = JSON.parse(response.body.toString("utf8")) as { ok?: boolean; retried?: boolean; retries?: number; delayMs?: number; error?: unknown };
		if (response.status !== 200 || parsed.ok !== true) {
			throw new LeaseError(`scheduler busy report failed (${response.status})`, { status: response.status, code: "lease_busy_failed" });
		}
		return { retried: parsed.retried === true, retries: parsed.retries ?? 0, delayMs: parsed.delayMs };
	}

	async release(outcome: "completed" | "failed" | "canceled" = "completed"): Promise<void> {
		const leaseId = this.currentLeaseId;
		if (this.released || !leaseId) {
			this.close();
			return;
		}
		this.released = true;
		try {
			await daemonHttpRequest(this.state, "POST", `/v1/leases/${encodeURIComponent(leaseId)}/release`, {
				body: JSON.stringify({ outcome }),
				timeoutMs: 2500,
			});
		} catch {
			// Daemon gone or control already closed: slot is released by connection loss.
		} finally {
			this.close();
		}
	}

	close(): void {
		if (this.res && !this.res.destroyed) this.res.destroy();
		if (!this.req.destroyed) this.req.destroy();
		this.finish(new LeaseError("scheduler lease control stream closed", { code: "lease_closed" }), false);
	}

	/** Mark closed cleanly without notifying close listeners (used after release). */
	markReleased(): void {
		this.released = true;
		if (this.res && !this.res.destroyed) this.res.destroy();
		if (!this.req.destroyed) this.req.destroy();
		this.closed = true;
	}
}

export class SchedulerRuntime {
	private readonly paths: SchedulerPaths;
	private readonly idleTimeoutMs: number;
	private readonly routes: Array<ClientRouteSpec & { routeId: string }>;
	private readonly metadata: () => ClientMetadata;
	private cachedState: DaemonStateFile | undefined;
	private registeredInstanceId: string | undefined;
	private readyPromise: Promise<DaemonStateFile> | undefined;

	constructor(options: {
		paths?: SchedulerPaths;
		agentDir?: string;
		idleTimeoutMs?: number;
		routes: ClientRouteSpec[];
		metadata?: () => ClientMetadata;
	}) {
		this.paths = options.paths ?? getSchedulerPaths(options.agentDir);
		this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
		this.routes = options.routes.map((route) => ({
			...route,
			routeId: route.routeId ?? makeRouteId(route.profileId, route.upstreamBaseUrl),
		}));
		this.metadata = options.metadata ?? (() => ({}));
	}

	get routeSpecs(): ReadonlyArray<ClientRouteSpec & { routeId: string }> {
		return this.routes;
	}

	/** Discover or start the daemon, then register every route for this runtime. */
	async ensureReady(force = false): Promise<DaemonStateFile> {
		if (!force && this.readyPromise) return this.readyPromise;
		if (!force && this.cachedState && this.registeredInstanceId === this.cachedState.instanceId) {
			const live = await getLiveDaemonState(this.paths);
			if (live && live.instanceId === this.cachedState.instanceId) return live;
		}
		let task: Promise<DaemonStateFile>;
		task = this.doEnsureReady().finally(() => {
			if (this.readyPromise === task) this.readyPromise = undefined;
		});
		if (!force) this.readyPromise = task;
		return task;
	}

	private async doEnsureReady(): Promise<DaemonStateFile> {
		const state = await ensureDaemon(this.paths, { idleTimeoutMs: this.idleTimeoutMs });
		this.cachedState = state;
		if (this.registeredInstanceId !== state.instanceId) {
			await this.registerRoutes(state);
			this.registeredInstanceId = state.instanceId;
		}
		return state;
	}

	private async registerRoutes(state: DaemonStateFile): Promise<void> {
		for (const route of this.routes) {
			const payload: RouteRegistration = {
				routeId: route.routeId,
				profileId: route.profileId,
				endpointLabel: route.endpointLabel,
				endpointApi: route.endpointApi,
				upstreamBaseUrl: normalizeUpstreamBase(route.upstreamBaseUrl).href,
				concurrencyGroup: route.concurrencyGroup,
				...(route.maxRequestBodyBytes !== undefined ? { maxRequestBodyBytes: route.maxRequestBodyBytes } : {}),
				policy: route.policy,
			};
			const response = await daemonHttpRequest(state, "POST", "/v1/routes", { body: JSON.stringify(payload), timeoutMs: 3000 });
			if (response.status !== 200) {
				const detail = response.body.toString("utf8").slice(0, 300);
				throw new Error(`scheduler route registration failed (${response.status}): ${detail}`);
			}
		}
	}

	/** Live status without starting a daemon; returns undefined when no daemon is running. */
	async getStatus(): Promise<SchedulerStatus | undefined> {
		const state = await getLiveDaemonState(this.paths);
		if (!state) return undefined;
		try {
			const response = await daemonHttpRequest(state, "GET", "/v1/status", { timeoutMs: 2500 });
			if (response.status !== 200) return undefined;
			return JSON.parse(response.body.toString("utf8")) as SchedulerStatus;
		} catch {
			return undefined;
		}
	}

	async command(name: string, payload: Record<string, unknown> = {}): Promise<CommandResult> {
		const state = await getLiveDaemonState(this.paths);
		if (!state) return { ok: false, error: "bpx-endpoints scheduler is not running" };
		try {
			const response = await daemonHttpRequest(state, "POST", `/v1/commands/${name}`, { body: JSON.stringify(payload), timeoutMs: 3000 });
			const parsed = JSON.parse(response.body.toString("utf8")) as CommandResult;
			if (response.status >= 400 && parsed.ok !== false) return { ok: false, error: parsed.error ?? `command failed (${response.status})` };
			return parsed;
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/** Open a lease control channel for a route already registered by this runtime. */
	async openLease(routeId: string, fixedMeta: ClientMetadata = {}, signal?: AbortSignal): Promise<LeaseConnection> {
		let state = this.cachedState;
		if (!state || this.registeredInstanceId !== state.instanceId) state = await this.ensureReady();
		let attempt = 0;
		for (;;) {
			try {
				if (!(await verifyDaemonIdentity(state))) {
					this.cachedState = undefined;
					this.registeredInstanceId = undefined;
					state = await this.ensureReady(true);
				}
				const result = await this.openLeaseOnState(state, routeId, fixedMeta, signal);
				if (result.kind === "lease") return result.lease;
				if (attempt === 0 && (result.kind === "route_missing" || result.kind === "auth")) {
					this.cachedState = undefined;
					this.registeredInstanceId = undefined;
					state = await this.ensureReady(true);
					attempt += 1;
					continue;
				}
				throw new LeaseError(result.message, { status: result.status, code: result.kind === "error" ? result.leaseCode ?? "lease_error" : result.kind });
			} catch (error) {
				if (error instanceof LeaseError || attempt > 0 || !isConnectionRefused(error)) throw error;
				this.cachedState = undefined;
				this.registeredInstanceId = undefined;
				state = await this.ensureReady(true);
				attempt += 1;
			}
		}
	}

	/** Open a lease for the route whose upstream base matches the model URL. */
	async openLeaseForUrl(targetUrl: string, fixedMeta: ClientMetadata = {}, signal?: AbortSignal): Promise<LeaseConnection> {
		let target: URL;
		try {
			target = new URL(targetUrl);
		} catch {
			throw new LeaseError(`bpx-endpoints queue: invalid model baseUrl ${targetUrl}`, { code: "invalid_url" });
		}
		const route = this.matchRoute(target);
		if (!route) {
			throw new LeaseError(`bpx-endpoints queue: ${target.origin} is not under a registered upstream for profile ${this.profileSummary()}`, {
				code: "route_missing",
			});
		}
		return this.openLease(route.routeId, fixedMeta, signal);
	}

	private openLeaseOnState(
		state: DaemonStateFile,
		routeId: string,
		fixedMeta: ClientMetadata,
		signal?: AbortSignal,
	): Promise<{ kind: "lease"; lease: LeaseConnection } | { kind: "route_missing" | "auth" | "error"; status?: number; message: string; leaseCode?: string }> {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) {
				reject(createAbortError());
				return;
			}
			const payload = Buffer.from(JSON.stringify({ routeId }), "utf8");
			const dynamic = this.metadata();
			const meta: ClientMetadata = { ...dynamic, ...fixedMeta };
			const headers: Record<string, string | number> = {
				accept: "application/x-ndjson",
				"content-type": "application/json",
				"content-length": payload.length,
				[HEADER_SCHEDULER_TOKEN]: state.token,
				[HEADER_CLIENT_PID]: String(process.pid),
			};
			if (meta.model) headers[HEADER_MODEL] = safeHeaderValue(meta.model, 128);
			if (meta.sessionId) headers[HEADER_CLIENT_SESSION] = safeHeaderValue(meta.sessionId, 128);
			if (meta.project) headers[HEADER_CLIENT_PROJECT] = safeHeaderValue(meta.project, 128);
			const endpoint = state.socketPath ? { socketPath: state.socketPath } : { host: "127.0.0.1", port: state.port };
			let settled = false;
			const req = httpRequest(
				{
					...endpoint,
					method: "POST",
					path: "/v1/leases",
					headers,
					agent: false,
				},
				(res) => {
					const status = res.statusCode ?? 0;
					if (status !== 200) {
						const chunks: Buffer[] = [];
						res.on("data", (chunk: Buffer) => chunks.push(chunk));
						res.on("end", () => {
							if (settled) return;
							settled = true;
							let code = "lease_error";
							let message = `scheduler lease request failed (${status})`;
							try {
								const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { message?: string; code?: string; type?: string } };
								message = parsed.error?.message ?? message;
								const type = parsed.error?.code ?? parsed.error?.type ?? "";
								if (status === 404 || type === HEADER_ROUTE_MISSING) code = "route_missing";
								else if (status === 401 && res.headers[HEADER_ERROR_CODE] === ERROR_CODE_SCHEDULER_AUTH) code = "auth";
								else if (type === "queue_full" || type === "queue_timeout" || type === "queue_canceled" || type === "lease_missing") code = type;
							} catch {
								// keep default message
							}
							if (code === "route_missing" || code === "auth") resolve({ kind: code, status, message });
							else resolve({ kind: "error", status, message, leaseCode: code });
						});
						res.on("error", (error) => {
							if (!settled) {
								settled = true;
								resolve({ kind: "error", status, message: error.message });
							}
						});
						return;
					}
					const lease = new LeaseConnection(state, req, () => undefined);
					lease.attachResponse(res, 0).then(
						() => {
							if (settled) return;
							settled = true;
							resolve({ kind: "lease", lease });
						},
						(error) => {
							if (settled) return;
							settled = true;
							lease.close();
							reject(error);
						},
					);
				},
			);
			const onAbort = () => {
				if (settled) return;
				settled = true;
				req.destroy(createAbortError());
				reject(createAbortError());
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			req.on("close", () => signal?.removeEventListener("abort", onAbort));
			req.on("error", (error) => {
				if (settled) return;
				settled = true;
				reject(error);
			});
			req.end(payload);
		});
	}

	/**
	 * Create a fetch implementation that transparently routes requests matching
	 * this runtime's registered upstream URLs through the loopback scheduler.
	 * Model metadata is fixed per created fetch; session/project metadata is read
	 * from the configured provider on every request.
	 */
	createFetch(fixedMeta: ClientMetadata = {}): typeof fetch {
		const runtime = this;
		const fetchImpl = async (input: FetchInput, init?: RequestInit): Promise<Response> => {
			const target = extractRequestUrl(input);
			const route = runtime.matchRoute(target);
			if (!route) {
				throw new Error(
					`bpx-endpoints queue: ${target.origin}${target.pathname} is not under a registered upstream for profile ${runtime.profileSummary()}`,
				);
			}
			const requestInfo = extractRequestInit(input, init);
			const replayable = requestInfo.replayable;
			let state = runtime.cachedState;
			if (!state || runtime.registeredInstanceId !== state.instanceId) {
				state = await runtime.ensureReady();
			}
			let attempt = 0;
			for (;;) {
				try {
					// Verify the listener on the cached port still knows the daemon token
					// before sending provider credentials or request bodies to it. If a
					// stale port got reused by another local process, restart/re-register.
					if (!(await verifyDaemonIdentity(state))) {
						runtime.cachedState = undefined;
						runtime.registeredInstanceId = undefined;
						state = await runtime.ensureReady(true);
					}
					const proxyPath = runtime.buildProxyPath(route, target);
					const headers = runtime.buildHeaders(requestInfo.headers, state, fixedMeta);
					const response = await nodeHttpProxyRequest(state, proxyPath, requestInfo.init, headers);
					const routeMissing = response.status === 404 && response.headers.get(HEADER_ERROR_CODE) === HEADER_ROUTE_MISSING;
					const tokenRejected = response.status === 401 && response.headers.get(HEADER_ERROR_CODE) === ERROR_CODE_SCHEDULER_AUTH;
					if (attempt === 0 && replayable && (routeMissing || tokenRejected)) {
						await response.body?.cancel().catch(() => undefined);
						runtime.cachedState = undefined;
						runtime.registeredInstanceId = undefined;
						state = await runtime.ensureReady(true);
						attempt += 1;
						continue;
					}
					return response;
				} catch (error) {
					if (init?.signal?.aborted || attempt > 0 || !replayable || !isConnectionRefused(error)) throw error;
					runtime.cachedState = undefined;
					runtime.registeredInstanceId = undefined;
					state = await runtime.ensureReady(true);
					attempt += 1;
				}
			}
		};
		return fetchImpl as typeof fetch;
	}

	private profileSummary(): string {
		return [...new Set(this.routes.map((route) => route.profileId))].join(", ") || "unknown";
	}

	private matchRoute(target: URL): (ClientRouteSpec & { routeId: string }) | undefined {
		let best: (ClientRouteSpec & { routeId: string }) | undefined;
		let bestLength = -1;
		for (const route of this.routes) {
			if (!routeMatchesUrl(route, target)) continue;
			const length = normalizedBasePath(route.upstreamBaseUrl).length;
			if (length > bestLength) {
				best = route;
				bestLength = length;
			}
		}
		return best;
	}

	private buildProxyPath(route: ClientRouteSpec & { routeId: string }, target: URL): string {
		return `/proxy/${encodeURIComponent(route.routeId)}${target.pathname}${target.search}`;
	}

	private buildHeaders(baseHeaders: Headers, state: DaemonStateFile, fixedMeta: ClientMetadata): Headers {
		const headers = new Headers(baseHeaders);
		for (const key of [...headers.keys()]) {
			if (key.toLowerCase().startsWith("x-bpx-")) headers.delete(key);
		}
		const dynamic = this.metadata();
		const meta: ClientMetadata = { ...dynamic, ...fixedMeta };
		headers.set(HEADER_SCHEDULER_TOKEN, state.token);
		headers.set(HEADER_CLIENT_PID, String(process.pid));
		if (meta.model) headers.set(HEADER_MODEL, safeHeaderValue(meta.model, 128));
		if (meta.sessionId) headers.set(HEADER_CLIENT_SESSION, safeHeaderValue(meta.sessionId, 128));
		if (meta.project) headers.set(HEADER_CLIENT_PROJECT, safeHeaderValue(meta.project, 128));
		return headers;
	}
}

export async function stopDaemon(paths: SchedulerPaths = getSchedulerPaths()): Promise<boolean> {
	const state = await getLiveDaemonState(paths);
	if (!state) return false;
	// Ask the daemon to shut down gracefully first so stats flush and runtime
	// files cleanup happen even on Windows, where process.kill cannot deliver
	// SIGTERM to a Node signal handler.
	try {
		await daemonHttpRequest(state, "POST", "/v1/commands/shutdown", { body: "{}", timeoutMs: 1500 });
	} catch {
		// fall back to signals below
	}
	const deadline = Date.now() + 3000;
	let signaled = false;
	while (Date.now() < deadline) {
		if (!isProcessAlive(state.pid)) return true;
		if (!signaled && Date.now() >= deadline - 2000) {
			signaled = true;
			try {
				process.kill(state.pid, "SIGTERM");
			} catch {
				return true;
			}
		}
		await sleep(50);
	}
	return !isProcessAlive(state.pid);
}

/** Test cleanup: terminate the daemon even if its health endpoint stopped responding, then remove runtime files. */
export async function stopDaemonForTests(paths: SchedulerPaths): Promise<boolean> {
	const pids = new Set<number>();
	const state = readDaemonState(paths);
	if (state && isProcessAlive(state.pid)) pids.add(state.pid);
	try {
		const raw = JSON.parse(await readFile(paths.lock, "utf8")) as { pid?: number };
		if (typeof raw.pid === "number" && isProcessAlive(raw.pid)) pids.add(raw.pid);
	} catch {
		// no readable lock
	}
	let stopped = false;
	for (const pid of pids) {
		stopped = true;
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// already dead
		}
	}
	const deadline = Date.now() + 1500;
	for (const pid of pids) {
		while (Date.now() < deadline && isProcessAlive(pid)) await sleep(25);
		if (isProcessAlive(pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// ignore
			}
		}
	}
	for (const file of [paths.state, paths.lock, paths.spawnLock, paths.stats]) {
		await unlink(file).catch(() => undefined);
	}
	if (process.platform !== "win32") {
		await unlink(paths.socket).catch(() => undefined);
	}
	return stopped;
}

function extractRequestUrl(input: FetchInput): URL {
	if (input instanceof Request) return new URL(input.url);
	if (input instanceof URL) return input;
	return new URL(String(input));
}

function extractRequestInit(
	input: FetchInput,
	init: RequestInit | undefined,
): { init: RequestInit; headers: Headers; replayable: boolean } {
	if (input instanceof Request) {
		const headers = new Headers(input.headers);
		if (init?.headers) {
			for (const [key, value] of new Headers(init.headers)) headers.set(key, value);
		}
		const hasStreamBody = input.body !== null && input.body !== undefined && init?.body === undefined;
		const merged: RequestInit = {
			...(init ?? {}),
			method: init?.method ?? input.method,
			headers,
			body: init?.body !== undefined ? init.body : hasStreamBody ? input.body : undefined,
			signal: init?.signal ?? input.signal,
		};
		if (hasStreamBody) (merged as RequestInit & { duplex?: string }).duplex = "half";
		return { init: merged, headers, replayable: !hasStreamBody };
	}
	const headers = new Headers(init?.headers);
	return { init: { ...(init ?? {}) }, headers, replayable: isReplayableBody(init?.body) };
}

function isReplayableBody(body: FetchBody | undefined): boolean {
	if (body === undefined || body === null) return true;
	if (typeof body === "string") return true;
	if (body instanceof Uint8Array || body instanceof ArrayBuffer) return true;
	if (body instanceof URLSearchParams || body instanceof Blob) return true;
	return false;
}

/**
 * Loopback proxy request implemented with node:http instead of global fetch.
 *
 * Pi installs an undici dispatcher with a 5-minute headersTimeout by default;
 * a queued request may legitimately wait longer than that before upstream
 * headers exist. Using node:http for the loopback hop keeps queue waits and
 * long SSE streams under the scheduler's own timeout policy instead of the
 * host HTTP idle timeout. Response bodies are streamed via Readable.toWeb so
 * pi-ai still sees a standard web Response with backpressure.
 */
function nodeHttpProxyRequest(
	state: Pick<DaemonStateFile, "socketPath" | "port">,
	proxyPath: string,
	init: RequestInit | undefined,
	headers: Headers,
): Promise<Response> {
	const endpoint = state.socketPath ? { socketPath: state.socketPath } : { hostname: "127.0.0.1", port: Number(state.port) };
	const method = (init?.method ?? "GET").toUpperCase();
	const signal = init?.signal ?? undefined;
	return new Promise<Response>((resolve, reject) => {
		if (signal?.aborted) {
			reject(createAbortError());
			return;
		}
		let settled = false;
		let streamedNode: Readable | undefined;
		let responseStream: import("node:http").IncomingMessage | undefined;
		const bodyInfo = prepareRequestBody(init?.body);
		if (bodyInfo.buffer && !headers.has("content-length")) headers.set("content-length", String(bodyInfo.buffer.length));
		const headerRecord: Record<string, string> = {};
		headers.forEach((value, key) => {
			if (key.toLowerCase() === "host" || key.toLowerCase() === "connection") return;
			headerRecord[key] = value;
		});
		const req = httpRequest(
			{
				...endpoint,
				path: proxyPath,
				method,
				headers: headerRecord,
				agent: false,
			},
			(res) => {
				if (settled) {
					res.destroy();
					return;
				}
				settled = true;
				responseStream = res;
				// Keep the abort listener attached for the whole response: aborting
				// after headers (e.g. midway through SSE) must destroy the upstream
				// proxy connection and free the scheduler slot.
				res.once("close", () => signal?.removeEventListener("abort", onAbort));
				res.once("end", () => signal?.removeEventListener("abort", onAbort));
				const status = res.statusCode ?? 502;
				const responseHeaders = new Headers();
				const raw = res.rawHeaders ?? [];
				for (let index = 0; index + 1 < raw.length; index += 2) {
					try {
						responseHeaders.append(raw[index]!, raw[index + 1]!);
					} catch {
						// skip invalid header names/values
					}
				}
				const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200);
				let response: Response;
				if (noBody) {
					res.resume();
					response = new Response(null, { status, statusText: res.statusMessage ?? "", headers: responseHeaders });
				} else {
					const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
					response = new Response(body, { status, statusText: res.statusMessage ?? "", headers: responseHeaders });
				}
				resolve(response);
			},
		);
		const onAbort = () => {
			const error = createAbortError();
			req.destroy(error);
			responseStream?.destroy(error);
		};
		req.on("error", (error) => {
			signal?.removeEventListener("abort", onAbort);
			if (settled) return;
			settled = true;
			if (signal?.aborted) reject(createAbortError());
			else reject(error);
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		if (bodyInfo.buffer) {
			if (bodyInfo.buffer.length > 0) req.write(bodyInfo.buffer);
			req.end();
		} else if (bodyInfo.stream) {
			streamedNode = Readable.fromWeb(bodyInfo.stream as never);
			streamedNode.on("error", (error) => req.destroy(error));
			streamedNode.pipe(req);
		} else {
			req.end();
		}
	});
}

function prepareRequestBody(body: RequestInit["body"]): { buffer?: Buffer; stream?: ReadableStream<Uint8Array> } {
	if (body === undefined || body === null) return {};
	if (typeof body === "string") return { buffer: Buffer.from(body) };
	if (Buffer.isBuffer(body)) return { buffer: body };
	if (body instanceof Uint8Array) return { buffer: Buffer.from(body) };
	if (body instanceof ArrayBuffer) return { buffer: Buffer.from(body) };
	if (body instanceof URLSearchParams) return { buffer: Buffer.from(body.toString()) };
	if (typeof Blob !== "undefined" && body instanceof Blob) {
		// Callers should not rely on Blob bodies for inference requests; reading it
		// synchronously is impossible, so fail clearly instead of silently dropping.
		throw new Error("bpx-endpoints queue: Blob request bodies are not supported; pass a string or Uint8Array");
	}
	if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
		return { stream: body as ReadableStream<Uint8Array> };
	}
	// XHR-style body types (FormData) are not used by pi-ai inference adapters.
	throw new Error("bpx-endpoints queue: unsupported request body type");
}

function createAbortError(): Error {
	const error = new Error("The operation was aborted.");
	error.name = "AbortError";
	return error;
}

function safeHeaderValue(value: string, maxLength: number): string {
	const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength);
	return cleaned || "unknown";
}

function isConnectionRefused(error: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current && typeof current === "object" && !seen.has(current)) {
		seen.add(current);
		const code = (current as { code?: unknown }).code;
		if (code === "ECONNREFUSED" || code === "ENOENT" || code === "ENOTSOCK" || code === "EPIPE") return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export { SCHEDULER_PROTOCOL_VERSION };
