/**
 * Scheduler runtime-directory state: paths, daemon state file, PID checks and
 * authenticated health probes. Shared by the extension client and the daemon.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	challengeMac,
	DEFAULT_SCHEDULER_IDLE_MS,
	HEADER_SCHEDULER_TOKEN,
	SCHEDULER_PROTOCOL_VERSION,
	type DaemonHealth,
	type DaemonStateFile,
} from "./protocol.ts";

export interface SchedulerPaths {
	/** Runtime directory (0700) under the Pi agent namespace. */
	dir: string;
	state: string;
	lock: string;
	spawnLock: string;
	log: string;
	stats: string;
	socket: string;
}

/**
 * Private local transport address for a scheduler runtime directory.
 * Unix sockets live in /tmp with a short hashed name so the path stays under
 * the platform sockaddr limit; Windows uses a named pipe. Both are owner-only.
 */
export function schedulerSocketPath(dir: string): string {
	const hash = createHash("sha256").update(dir).digest("hex").slice(0, 24);
	if (process.platform === "win32") return `\\\\.\\pipe\\bpx-endpoints-${hash}`;
	const base = existsSync("/tmp") ? "/tmp" : tmpdir();
	return join(base, `bpx-sched-${hash}.sock`);
}

export function resolveAgentDir(agentDir?: string): string {
	return agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function getSchedulerPaths(agentDir?: string): SchedulerPaths {
	const dir = join(resolveAgentDir(agentDir), "bpx-endpoints", "scheduler");
	return {
		dir,
		state: join(dir, "daemon.json"),
		lock: join(dir, "daemon.lock"),
		spawnLock: join(dir, "spawn.lock"),
		log: join(dir, "daemon.log"),
		stats: join(dir, "stats.json"),
		socket: schedulerSocketPath(dir),
	};
}

export function readDaemonState(paths: Pick<SchedulerPaths, "state">): DaemonStateFile | undefined {
	try {
		const raw = JSON.parse(readFileSync(paths.state, "utf8")) as Partial<DaemonStateFile>;
		const hasSocket = typeof raw.socketPath === "string" && raw.socketPath.length > 0;
		const hasPort = typeof raw.port === "number" && Number.isFinite(raw.port) && raw.port > 0;
		if (
			raw.protocolVersion !== SCHEDULER_PROTOCOL_VERSION ||
			typeof raw.instanceId !== "string" ||
			typeof raw.pid !== "number" ||
			(!hasSocket && !hasPort) ||
			typeof raw.token !== "string" ||
			typeof raw.startedAt !== "number"
		) {
			return undefined;
		}
		return {
			protocolVersion: raw.protocolVersion,
			instanceId: raw.instanceId,
			pid: raw.pid,
			...(hasSocket ? { socketPath: raw.socketPath } : {}),
			...(hasPort ? { port: raw.port } : {}),
			token: raw.token,
			startedAt: raw.startedAt,
			idleTimeoutMs: typeof raw.idleTimeoutMs === "number" ? raw.idleTimeoutMs : DEFAULT_SCHEDULER_IDLE_MS,
		};
	} catch {
		return undefined;
	}
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function lockAgeMs(lockPath: string, now = Date.now()): number | undefined {
	try {
		return Math.max(0, now - statSync(lockPath).mtimeMs);
	} catch {
		return undefined;
	}
}

/** Raw daemon HTTP request over the private socket/pipe (or legacy loopback port) with scheduler auth. */
export function daemonHttpRequest(
	state: Pick<DaemonStateFile, "socketPath" | "port" | "token">,
	method: string,
	path: string,
	options: { body?: string | Buffer; headers?: Record<string, string>; timeoutMs?: number; includeAuth?: boolean } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
	return new Promise((resolve, reject) => {
		const payload = options.body === undefined ? undefined : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body);
		const headers: Record<string, string | number> = {
			...(options.headers ?? {}),
			accept: "application/json",
		};
		if (options.includeAuth !== false) headers[HEADER_SCHEDULER_TOKEN] = state.token;
		if (payload) {
			headers["content-type"] = "application/json";
			headers["content-length"] = payload.length;
		}
		const endpoint = state.socketPath ? { socketPath: state.socketPath } : { host: "127.0.0.1", port: state.port };
		const req = httpRequest(
			{
				...endpoint,
				method,
				path,
				headers,
				timeout: options.timeoutMs ?? 5000,
				// Never reuse a pooled connection across daemon addresses: a stale
				// socket path can be rebound, and keep-alive would keep talking to
				// the old listener.
				agent: false,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
				res.on("error", reject);
			},
		);
		req.on("timeout", () => req.destroy(new Error("scheduler request timed out")));
		req.on("error", reject);
		if (payload) req.write(payload);
		req.end();
	});
}

/**
 * Prove the listener on the recorded socket/port knows the daemon token without
 * sending the token itself (challenge response HMAC). Prevents a stale cached
 * address from sending provider credentials to an unrelated local listener.
 */
export async function verifyDaemonIdentity(state: Pick<DaemonStateFile, "socketPath" | "port" | "token">, timeoutMs = 1200): Promise<boolean> {
	try {
		const nonce = randomBytes(16).toString("hex");
		const response = await daemonHttpRequest(state, "POST", "/v1/challenge", {
			body: JSON.stringify({ nonce }),
			timeoutMs,
			includeAuth: false,
		});
		if (response.status !== 200) return false;
		const parsed = JSON.parse(response.body.toString("utf8")) as { mac?: unknown };
		if (typeof parsed.mac !== "string") return false;
		const expected = Buffer.from(challengeMac(state.token, nonce), "utf8");
		const actual = Buffer.from(parsed.mac, "utf8");
		return expected.length === actual.length && timingSafeEqual(expected, actual);
	} catch {
		return false;
	}
}

/** Verify daemon state against an identity challenge and a live authenticated health probe. */
export async function probeDaemonHealth(state: DaemonStateFile, timeoutMs = 1200): Promise<DaemonHealth | undefined> {
	if (!isProcessAlive(state.pid)) return undefined;
	if (!(await verifyDaemonIdentity(state, timeoutMs))) return undefined;
	try {
		const response = await daemonHttpRequest(state, "GET", "/v1/health", { timeoutMs });
		if (response.status !== 200) return undefined;
		const health = JSON.parse(response.body.toString("utf8")) as Partial<DaemonHealth>;
		if (
			health.ok !== true ||
			health.protocolVersion !== SCHEDULER_PROTOCOL_VERSION ||
			health.instanceId !== state.instanceId ||
			health.pid !== state.pid
		) {
			return undefined;
		}
		return health as DaemonHealth;
	} catch {
		return undefined;
	}
}

/** Return live state only when daemon.json points at a healthy matching process. */
export async function getLiveDaemonState(paths: Pick<SchedulerPaths, "state">, timeoutMs = 1200): Promise<DaemonStateFile | undefined> {
	const state = readDaemonState(paths);
	if (!state) return undefined;
	const health = await probeDaemonHealth(state, timeoutMs);
	return health ? state : undefined;
}
