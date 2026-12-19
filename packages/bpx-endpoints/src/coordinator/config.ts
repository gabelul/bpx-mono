/**
 * Standalone coordinator configuration. Admin-owned routes, policies, client
 * identities and ACLs live here, not in client profile files.
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DEFAULT_QUEUE_POLICY, type SchedulerQueuePolicy } from "../scheduler/protocol.ts";

export interface CoordinatorRouteConfig {
	id: string;
	upstreamBaseUrl: string;
	groupId: string;
	policy: SchedulerQueuePolicy;
	/** Optional server-side headers merged over client headers (e.g. provider credentials). */
	headers?: Record<string, string>;
	allowedMethods: string[];
	allowedPaths: string[];
	label?: string;
}

export interface CoordinatorClientConfig {
	id: string;
	tokenSha256: Buffer;
	admin: boolean;
	routes: string[];
	groups: string[];
}

export interface CoordinatorTlsConfig {
	cert: string;
	key: string;
}

export interface CoordinatorConfig {
	host: string;
	port: number;
	allowInsecureLoopback: boolean;
	tls?: CoordinatorTlsConfig;
	/** Optional aggregate stats file path; loaded from disk when configured. */
	statsFile?: string;
	routes: CoordinatorRouteConfig[];
	clients: CoordinatorClientConfig[];
}

export function loadCoordinatorConfig(path: string): CoordinatorConfig {
	if (process.platform !== "win32") {
		const mode = statSync(path).mode & 0o777;
		if ((mode & 0o077) !== 0) throw new Error("Coordinator config must not be readable by group/other users (chmod 600)");
	}
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`Coordinator config ${path} could not be parsed: ${error instanceof Error ? error.message : String(error)}`);
	}
	const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	const baseDir = slash >= 0 ? path.slice(0, slash) : ".";
	return parseCoordinatorConfig(raw, { baseDir, defaultStatsFile: `${baseDir}/coordinator-stats.json` });
}

export function parseCoordinatorConfig(raw: unknown, options: { baseDir?: string; defaultStatsFile?: string } = {}): CoordinatorConfig {
	if (!isRecord(raw)) throw new Error("Coordinator config must be an object");
	if (raw.version !== 1) throw new Error("Coordinator config version must be 1");
	const host = typeof raw.host === "string" && raw.host.trim() ? raw.host.trim() : "127.0.0.1";
	const port = typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 0 && raw.port <= 65535 ? raw.port : 8443;
	const allowInsecureLoopback = raw.allowInsecureLoopback === true;
	let statsFile: string | undefined;
	if (raw.statsFile !== undefined) {
		statsFile = resolvePath(requireString(raw.statsFile, "statsFile"), options.baseDir);
	} else if (options.defaultStatsFile) {
		statsFile = options.defaultStatsFile;
	}
	let tls: CoordinatorTlsConfig | undefined;
	if (raw.tls !== undefined) {
		if (!isRecord(raw.tls)) throw new Error("Coordinator tls must be an object");
		const cert = readPemField(raw.tls.cert, raw.tls.certFile, options.baseDir, "tls.cert");
		const key = readPemField(raw.tls.key, raw.tls.keyFile, options.baseDir, "tls.key");
		if (!cert || !key) throw new Error("Coordinator tls needs cert/key PEM or certFile/keyFile");
		tls = { cert, key };
	}
	if (!tls && !(allowInsecureLoopback && isLoopbackHost(host))) {
		throw new Error("Coordinator requires TLS unless listen host is loopback and allowInsecureLoopback is true");
	}
	if (!Array.isArray(raw.routes) || raw.routes.length === 0) throw new Error("Coordinator needs at least one route");
	const routeIds = new Set<string>();
	const routes: CoordinatorRouteConfig[] = [];
	for (const entry of raw.routes) {
		if (!isRecord(entry)) throw new Error("Coordinator route must be an object");
		const id = requireString(entry.id, "route.id");
		if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error(`Coordinator route id ${id} must use letters, digits, dot, underscore or dash`);
		if (routeIds.has(id)) throw new Error(`Duplicate coordinator route id ${id}`);
		routeIds.add(id);
		const upstreamBaseUrl = requireString(entry.upstreamBaseUrl, `route ${id} upstreamBaseUrl`);
		const parsed = new URL(upstreamBaseUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`Coordinator route ${id} upstreamBaseUrl must be http(s)`);
		if (parsed.protocol === "http:" && !(allowInsecureLoopback && isLoopbackHost(parsed.hostname))) {
			throw new Error(`Coordinator route ${id} upstreamBaseUrl must use https unless it is loopback with allowInsecureLoopback enabled`);
		}
		const allowedMethods = normalizeMethods(entry.allowedMethods, id);
		const allowedPaths = normalizeAllowedPaths(entry.allowedPaths, id);
		const groupId = typeof entry.groupId === "string" && entry.groupId.trim() ? entry.groupId.trim() : id;
		if (groupId.length > 128 || /[\u0000-\u001f]/.test(groupId)) throw new Error(`Coordinator route ${id} groupId is invalid`);
		const policy = normalizeCoordinatorPolicy(entry.policy, id);
		let headers: Record<string, string> | undefined;
		if (entry.headers !== undefined) {
			if (!isRecord(entry.headers)) throw new Error(`Coordinator route ${id} headers must be an object`);
			headers = {};
			for (const rawKey of Object.keys(entry.headers)) {
				const value = entry.headers[rawKey];
				const key = rawKey.trim();
				if (typeof value !== "string") throw new Error(`Coordinator route ${id} header ${key} must be a string`);
				if (!key || /[\r\n]/.test(key) || /[\r\n]/.test(value)) throw new Error(`Coordinator route ${id} header ${key} contains CR/LF`);
				const lower = key.toLowerCase();
				if (RESERVED_ROUTE_HEADERS.has(lower) || lower.startsWith("x-bpx-")) {
					throw new Error(`Coordinator route ${id} header ${key} is reserved and cannot be configured`);
				}
				headers[lower] = resolveHeaderEnv(value, id, lower);
			}
		}
		routes.push({
			id,
			upstreamBaseUrl,
			groupId,
			policy,
			allowedMethods,
			allowedPaths,
			...(headers ? { headers } : {}),
			...(typeof entry.label === "string" ? { label: entry.label } : {}),
		});
	}
	if (!Array.isArray(raw.clients) || raw.clients.length === 0) throw new Error("Coordinator needs at least one client");
	const clientIds = new Set<string>();
	const clients: CoordinatorClientConfig[] = [];
	const knownGroups = new Set(routes.map((route) => route.groupId));
	for (const entry of raw.clients) {
		if (!isRecord(entry)) throw new Error("Coordinator client must be an object");
		const id = requireString(entry.id, "client.id");
		if (clientIds.has(id)) throw new Error(`Duplicate coordinator client id ${id}`);
		clientIds.add(id);
		let tokenSha256: Buffer;
		if (typeof entry.tokenSha256 === "string" && /^[a-f0-9]{64}$/i.test(entry.tokenSha256)) {
			tokenSha256 = Buffer.from(entry.tokenSha256, "hex");
		} else if (typeof entry.token === "string" && entry.token.length >= 16) {
			tokenSha256 = createHash("sha256").update(entry.token).digest();
		} else {
			throw new Error(`Coordinator client ${id} needs token (>=16 chars) or tokenSha256`);
		}
		const routesAcl = normalizeAcl(entry.routes, `client ${id} routes`, routeIds);
		const groupsAcl = entry.groups === undefined ? ["*"] : normalizeAcl(entry.groups, `client ${id} groups`, knownGroups);
		clients.push({ id, tokenSha256, admin: entry.admin === true, routes: routesAcl, groups: groupsAcl });
	}
	return { host, port, allowInsecureLoopback, ...(tls ? { tls } : {}), ...(statsFile ? { statsFile } : {}), routes, clients };
}

function normalizeAcl(value: unknown, label: string, known: Set<string>): string[] {
	if (!Array.isArray(value) || value.length === 0) throw new Error(`Coordinator ${label} must be a non-empty array`);
	const result: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || !item.trim()) throw new Error(`Coordinator ${label} entries must be strings`);
		if (item !== "*" && known.size > 0 && !known.has(item)) throw new Error(`Coordinator ${label} references unknown id ${item}`);
		if (!result.includes(item)) result.push(item);
	}
	return result;
}

function normalizeCoordinatorPolicy(value: unknown, routeId: string): SchedulerQueuePolicy {
	if (value === undefined) return { ...DEFAULT_QUEUE_POLICY };
	if (!isRecord(value)) throw new Error(`Coordinator route ${routeId} policy must be an object`);
	if (value.strategy !== undefined && value.strategy !== "fifo" && value.strategy !== "round-robin") {
		throw new Error(`Coordinator route ${routeId} strategy must be fifo or round-robin`);
	}
	if (value.retryOnBusy !== undefined && typeof value.retryOnBusy !== "boolean") {
		throw new Error(`Coordinator route ${routeId} retryOnBusy must be boolean`);
	}
	return {
		maxConcurrent: integerField(value.maxConcurrent, DEFAULT_QUEUE_POLICY.maxConcurrent, 1, routeId, "maxConcurrent"),
		maxQueueSize: integerField(value.maxQueueSize, DEFAULT_QUEUE_POLICY.maxQueueSize, 0, routeId, "maxQueueSize"),
		queueTimeoutMs: integerField(value.queueTimeoutMs, DEFAULT_QUEUE_POLICY.queueTimeoutMs, 1, routeId, "queueTimeoutMs"),
		strategy: value.strategy === "round-robin" ? "round-robin" : "fifo",
		retryOnBusy: value.retryOnBusy === undefined ? DEFAULT_QUEUE_POLICY.retryOnBusy : value.retryOnBusy,
		maxRetries: integerField(value.maxRetries, DEFAULT_QUEUE_POLICY.maxRetries, 0, routeId, "maxRetries"),
		retryDelayMs: integerField(value.retryDelayMs, DEFAULT_QUEUE_POLICY.retryDelayMs, 0, routeId, "retryDelayMs"),
	};
}

function integerField(value: unknown, fallback: number, min: number, routeId: string, field: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Error(`Coordinator route ${routeId} ${field} must be an integer >= ${min}`);
	return value;
}

function resolvePath(value: string, baseDir: string | undefined): string {
	if (isAbsolute(value) || !baseDir) return value;
	return join(baseDir, value);
}

function requireString(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`Coordinator ${label} must be a non-empty string`);
	return value.trim();
}

function readPemField(inline: unknown, file: unknown, baseDir: string | undefined, label: string): string | undefined {
	if (typeof inline === "string" && inline.trim()) return inline;
	if (typeof file === "string" && file.trim()) {
		const resolved = file.startsWith("/") || !baseDir ? file : `${baseDir}/${file}`;
		return readFileSync(resolved, "utf8");
	}
	if (inline !== undefined || file !== undefined) throw new Error(`Coordinator ${label} must be PEM string or file path`);
	return undefined;
}

const RESERVED_ROUTE_HEADERS = new Set([
	"host",
	"connection",
	"content-length",
	"transfer-encoding",
	"upgrade",
	"te",
	"trailer",
	"proxy-authenticate",
	"proxy-authorization",
	"keep-alive",
]);

function normalizeMethods(value: unknown, routeId: string): string[] {
	const raw = value === undefined ? ["POST"] : value;
	if (!Array.isArray(raw) || raw.length === 0) throw new Error(`Coordinator route ${routeId} allowedMethods must be a non-empty array`);
	const methods = raw.map((item) => {
		if (typeof item !== "string" || !/^[A-Za-z]+$/.test(item.trim())) throw new Error(`Coordinator route ${routeId} allowedMethods has invalid method`);
		const method = item.trim().toUpperCase();
		if (method === "CONNECT" || method === "TRACE") throw new Error(`Coordinator route ${routeId} cannot allow ${method}`);
		return method;
	});
	return [...new Set(methods)];
}

function normalizeAllowedPaths(value: unknown, routeId: string): string[] {
	if (!Array.isArray(value) || value.length === 0) throw new Error(`Coordinator route ${routeId} allowedPaths must be a non-empty array`);
	const result: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || !item.trim().startsWith("/") || /[\u0000-\u001f]/.test(item)) {
			throw new Error(`Coordinator route ${routeId} allowedPaths entries must start with /`);
		}
		const path = item.trim();
		if (path.split("/").some((segment) => segment === ".." || segment === ".")) throw new Error(`Coordinator route ${routeId} allowedPaths cannot contain dot segments`);
		if (!result.includes(path)) result.push(path);
	}
	return result;
}

function resolveHeaderEnv(value: string, routeId: string, header: string): string {
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, braced, bare) => {
		const name = String(braced ?? bare);
		const resolved = process.env[name];
		if (!resolved) throw new Error(`Coordinator route ${routeId} header ${header} references unset environment variable ${name}`);
		return resolved;
	});
}

export function isLoopbackHost(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
