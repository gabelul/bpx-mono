/**
 * Coordinator-owned proxy server for cross-user / cross-machine concurrency.
 *
 * The coordinator is the only component that connects to provider upstreams.
 * Clients send provider requests over authenticated TLS; routes, limits,
 * headers and ACLs are admin-owned server config. No route registration or
 * limit mutation API is exposed to normal clients.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadCoordinatorConfig, parseCoordinatorConfig, type CoordinatorClientConfig, type CoordinatorConfig, type CoordinatorRouteConfig } from "./config.ts";
import { SchedulerEngine, type PersistedGroupStats, type RequestHooks, type RequestRecord } from "../scheduler/engine.ts";
import { classifyRateLimit, isRetryableUpstreamConnectionError, parseRetryAfterMs } from "../scheduler/errors.ts";
import {
	ERROR_CODE_SCHEDULER_AUTH,
	HEADER_CLIENT_PID,
	HEADER_CLIENT_PROJECT,
	HEADER_CLIENT_SESSION,
	HEADER_ERROR_CODE,
	HEADER_MODEL,
	HEADER_ROUTE_MISSING,
	HEADER_SCHEDULER_TOKEN,
	SCHEDULER_PROTOCOL_VERSION,
} from "../scheduler/protocol.ts";

const MAX_BODY_BYTES = 128 * 1024 * 1024;
const MAX_429_BODY_BYTES = 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 120_000;
const UPSTREAM_IDLE_MS = 30 * 60 * 1000;

interface ProxyContext {
	entry?: RequestRecord;
	clientClosed: boolean;
	finished: boolean;
	headersSent: boolean;
	currentAbort?: AbortController;
	upstreamReq?: ReturnType<typeof httpRequest>;
	upstreamRes?: IncomingMessage;
	upstreamTimer?: ReturnType<typeof setTimeout>;
}

export interface CoordinatorHandle {
	server: Server;
	host: string;
	port: number;
	url: string;
	engine: SchedulerEngine;
	close: () => Promise<void>;
}

export async function startCoordinator(input: CoordinatorConfig | string): Promise<CoordinatorHandle> {
	const config = typeof input === "string" ? loadCoordinatorConfig(input) : input;
	const restoredStats = config.statsFile ? await loadPersistedStats(config.statsFile) : {};
	const engine = new SchedulerEngine({ restoredStats });
	let lastSavedGroups = "";
	let statsWriteChain: Promise<void> = Promise.resolve();
	let statsErrorReported = false;
	const reportStatsError = (error: unknown): void => {
		if (statsErrorReported) return;
		statsErrorReported = true;
		const name = error instanceof Error ? error.name : "Error";
		const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
		console.error(`[bpx-coordinator] failed to persist coordinator stats: ${name}${code ? ` (${code})` : ""}`);
	};
	const flushStats = (force = false): Promise<void> => {
		if (!config.statsFile) return Promise.resolve();
		const statsFile = config.statsFile;
		const write = async () => {
			const groups = engine.exportStats();
			const groupsJson = JSON.stringify(groups);
			if (!force && groupsJson === lastSavedGroups) return;
			const payload = `${JSON.stringify({ version: 1, savedAt: Date.now(), groups })}\n`;
			await mkdir(dirname(statsFile), { recursive: true });
			const tmp = `${statsFile}.tmp-${process.pid}`;
			await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
			await rename(tmp, statsFile);
			try {
				await chmod(statsFile, 0o600);
			} catch {
				// best effort (Windows)
			}
			lastSavedGroups = groupsJson;
			statsErrorReported = false;
		};
		const next = statsWriteChain.then(write, write);
		statsWriteChain = next.catch(() => undefined);
		return next;
	};
	const statsTimer = setInterval(() => void flushStats(false).catch(reportStatsError), 1000);
	statsTimer.unref?.();
	for (const route of config.routes) {
		engine.registerRoute({
			routeId: route.id,
			profileId: route.label ?? route.id,
			endpointApi: "coordinator",
			upstreamBaseUrl: route.upstreamBaseUrl,
			concurrencyGroup: route.groupId,
			policy: route.policy,
		});
	}
	const routes = new Map(config.routes.map((route) => [route.id, route]));
	const clients = config.clients;
	const startedAt = Date.now();
	const bodies = new Map<string, Buffer>();
	const handler = (req: IncomingMessage, res: ServerResponse) => {
		void handleCoordinatorRequest(req, res, { engine, routes, clients, bodies, startedAt, statsFile: config.statsFile, flushStats, reportStatsError }).catch(() => {
			if (!res.headersSent) respondJson(res, 500, { error: { message: "coordinator internal error", type: "coordinator_error" } });
			else if (!res.writableEnded) res.destroy();
		});
	};
	const server = config.tls
		? createHttpsServer({ cert: config.tls.cert, key: config.tls.key }, handler)
		: createHttpServer(handler);
	server.requestTimeout = 0;
	server.headersTimeout = 60_000;
	server.keepAliveTimeout = 5_000;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : config.port;
	const scheme = config.tls ? "https" : "http";
	const hostForUrl = config.host.includes(":") && !config.host.startsWith("[") ? `[${config.host}]` : config.host;
	return {
		server,
		host: config.host,
		port,
		url: `${scheme}://${hostForUrl}:${port}`,
		engine,
		async close() {
			clearInterval(statsTimer);
			await flushStats(true).catch(reportStatsError);
			engine.dispose();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
			});
		},
	};
}

async function loadPersistedStats(statsFile: string): Promise<Record<string, PersistedGroupStats>> {
	try {
		const raw = JSON.parse(await readFile(statsFile, "utf8")) as { version?: unknown; groups?: unknown };
		if (raw.version !== 1 || !raw.groups || typeof raw.groups !== "object" || Array.isArray(raw.groups)) return {};
		const result: Record<string, PersistedGroupStats> = {};
		for (const [groupId, value] of Object.entries(raw.groups as Record<string, unknown>)) {
			if (!groupId || groupId.length > 128) continue;
			result[groupId] = value as PersistedGroupStats;
		}
		return result;
	} catch {
		return {};
	}
}

async function handleCoordinatorRequest(
	req: IncomingMessage,
	res: ServerResponse,
	state: {
		engine: SchedulerEngine;
		routes: Map<string, CoordinatorRouteConfig>;
		clients: CoordinatorClientConfig[];
		bodies: Map<string, Buffer>;
		startedAt: number;
		statsFile?: string;
		flushStats: (force?: boolean) => Promise<void>;
		reportStatsError: (error: unknown) => void;
	},
): Promise<void> {
	const requestUrl = new URL(req.url ?? "/", "https://coordinator.local");
	const method = (req.method ?? "GET").toUpperCase();
	if (method === "CONNECT" || method === "TRACE") {
		respondJson(res, 405, { error: { message: "method not allowed", type: "method_not_allowed" } });
		return;
	}
	if (requestUrl.pathname === "/v1/health" && method === "GET") {
		respondJson(res, 200, {
			ok: true,
			protocolVersion: SCHEDULER_PROTOCOL_VERSION,
			pid: process.pid,
			startedAt: state.startedAt,
		});
		return;
	}
	const client = authenticate(req, state.clients);
	if (!client) {
		respondJson(
			res,
			401,
			{ error: { message: "coordinator authentication failed", type: ERROR_CODE_SCHEDULER_AUTH } },
			{ [HEADER_ERROR_CODE]: ERROR_CODE_SCHEDULER_AUTH },
		);
		return;
	}
	if (requestUrl.pathname === "/v1/status" && method === "GET") {
		if (!client.admin) {
			respondJson(res, 403, { error: { message: "coordinator status requires an admin client", type: "forbidden" } });
			return;
		}
		respondJson(res, 200, {
			protocolVersion: SCHEDULER_PROTOCOL_VERSION,
			pid: process.pid,
			startedAt: state.startedAt,
			uptimeMs: Date.now() - state.startedAt,
			...state.engine.snapshot(),
		});
		return;
	}
	if (requestUrl.pathname.startsWith("/v1/admin/") && method === "POST") {
		if (!client.admin) {
			respondJson(res, 403, { error: { message: "coordinator control requires an admin client", type: "forbidden" } });
			return;
		}
		const action = requestUrl.pathname.slice("/v1/admin/".length);
		const body = (await readSmallJson(req).catch(() => ({}))) as Record<string, unknown>;
		const target = typeof body.routeId === "string" ? body.routeId : typeof body.groupId === "string" ? body.groupId : "";
		const result =
			action === "pause" ? state.engine.pauseGroup(target) :
			action === "resume" ? state.engine.resumeGroup(target) :
			action === "clear" ? state.engine.clearGroup(target) :
			action === "reset-stats" ? state.engine.resetStats(target || undefined) :
			undefined;
		if (!result) {
			respondJson(res, 404, { error: { message: "unknown admin action or target", type: "bad_request" } });
			return;
		}
		if (action === "reset-stats" && result.ok) {
			try {
				await state.flushStats(true);
			} catch (error) {
				state.reportStatsError(error);
				respondJson(res, 500, { ok: false, error: { message: "failed to persist coordinator stats", type: "stats_persist_failed" } });
				return;
			}
		}
		respondJson(res, result.ok ? 200 : 404, result);
		return;
	}
	if (!requestUrl.pathname.startsWith("/proxy/")) {
		respondJson(res, 404, { error: { message: "not found", type: "not_found" } });
		return;
	}
	await handleProxyRequest(req, res, requestUrl, client, state);
}

async function handleProxyRequest(
	req: IncomingMessage,
	res: ServerResponse,
	requestUrl: URL,
	client: CoordinatorClientConfig,
	state: {
		engine: SchedulerEngine;
		routes: Map<string, CoordinatorRouteConfig>;
		clients: CoordinatorClientConfig[];
		bodies: Map<string, Buffer>;
		startedAt: number;
		statsFile?: string;
		flushStats: (force?: boolean) => Promise<void>;
		reportStatsError: (error: unknown) => void;
	},
): Promise<void> {
	const method = (req.method ?? "GET").toUpperCase();
	const afterPrefix = requestUrl.pathname.slice("/proxy/".length);
	const slashIndex = afterPrefix.indexOf("/");
	const routeId = slashIndex < 0 ? afterPrefix : afterPrefix.slice(0, slashIndex);
	const upstreamPath = slashIndex < 0 ? "/" : afterPrefix.slice(slashIndex);
	if (!routeId) {
		respondJson(res, 400, { error: { message: "missing route id", type: "bad_request" } });
		return;
	}
	const route = state.routes.get(routeId);
	if (!route) {
		respondJson(res, 404, { error: { message: `route ${routeId} is not registered`, type: "route_missing", code: HEADER_ROUTE_MISSING } }, { [HEADER_ERROR_CODE]: HEADER_ROUTE_MISSING });
		return;
	}
	const routeAllowed = client.routes.includes("*") || client.routes.includes(route.id);
	const groupAllowed = client.groups.includes("*") || client.groups.includes(route.groupId);
	if (!routeAllowed || !groupAllowed) {
		respondJson(res, 403, { error: { message: "client is not allowed to use this route or concurrency group", type: "forbidden" } });
		return;
	}
	if (!route.allowedMethods.includes(method)) {
		respondJson(res, 405, { error: { message: "method is not allowed for this coordinator route", type: "method_not_allowed" } });
		return;
	}
	const routeInfo = state.engine.getRoute(routeId);
	if (!routeInfo || !pathAllowed(routeInfo.basePath, upstreamPath) || !allowedPathMatches(route.allowedPaths, upstreamPath)) {
		respondJson(res, 403, { error: { message: "path is outside the allowed coordinator route paths", type: "forbidden" } });
		return;
	}
	const ctx: ProxyContext = { clientClosed: false, finished: false, headersSent: false };
	const hooks: RequestHooks = {
		onDispatch(entry) {
			void dispatchUpstream(entry, ctx, req, res, route, upstreamPath, requestUrl.search, state).catch(() => {
				if (ctx.finished) return;
				ctx.finished = true;
				cleanupProxyContext(entry.id, ctx, state.bodies);
				if (!res.headersSent && !res.writableEnded && !ctx.clientClosed) {
					respondJson(res, 502, { error: { message: "coordinator dispatch failed", type: "coordinator_error" } });
				} else if (!res.writableEnded) res.destroy();
				state.engine.complete(entry.id, "failed");
			});
		},
		onCanceled(entry, cancelState) {
			ctx.finished = true;
			if (cancelState === "active") {
				ctx.currentAbort?.abort();
				const upstreamReq = ctx.upstreamReq;
				const upstreamRes = ctx.upstreamRes;
				if (upstreamReq || upstreamRes) {
					let released = false;
					const release = () => {
						if (released) return;
						released = true;
						if (fallbackTimer) clearTimeout(fallbackTimer);
						cleanupProxyContext(entry.id, ctx, state.bodies);
						state.engine.complete(entry.id, "canceled");
					};
					const fallbackTimer = setTimeout(release, 1500);
					fallbackTimer.unref?.();
					upstreamReq?.once("close", release);
					upstreamRes?.once("close", release);
					upstreamReq?.destroy();
					upstreamRes?.destroy();
				} else {
					cleanupProxyContext(entry.id, ctx, state.bodies);
					state.engine.complete(entry.id, "canceled");
				}
				if (!res.writableEnded) {
					if (ctx.headersSent) res.destroy();
					else if (!ctx.clientClosed) respondJson(res, 503, { error: { message: "coordinator request canceled", type: "queue_canceled" } });
				}
			} else {
				cleanupProxyContext(entry.id, ctx, state.bodies);
				if (!ctx.clientClosed && !ctx.headersSent && !res.writableEnded) {
					respondJson(res, 503, { error: { message: "coordinator queued request canceled", type: "queue_canceled" } });
				}
			}
		},
		onTimeout(entry) {
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx, state.bodies);
			if (!ctx.clientClosed && !ctx.headersSent && !res.writableEnded) {
				respondJson(res, 504, {
					error: { message: `coordinator queue timeout for ${route.id} after ${entry.remainingQueueMs}ms remaining`, type: "queue_timeout" },
				});
			}
		},
	};
	const meta = {
		model: safeHeader(req, HEADER_MODEL, 128),
		clientPid: parseIntHeader(req, HEADER_CLIENT_PID),
		sessionId: safeHeader(req, HEADER_CLIENT_SESSION, 128),
		project: safeHeader(req, HEADER_CLIENT_PROJECT, 128),
	};
	const admitted = state.engine.admit(routeId, meta, hooks);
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
		if (ctx.entry) state.engine.cancelRequest(ctx.entry.id, true);
	});
	if (req.aborted || res.destroyed) {
		ctx.clientClosed = true;
		state.engine.cancelRequest(admitted.entry.id, true);
	}
}

async function dispatchUpstream(
	entry: RequestRecord,
	ctx: ProxyContext,
	req: IncomingMessage,
	res: ServerResponse,
	route: CoordinatorRouteConfig,
	upstreamPath: string,
	query: string,
	state: { engine: SchedulerEngine; routes: Map<string, CoordinatorRouteConfig>; clients: CoordinatorClientConfig[]; bodies: Map<string, Buffer>; startedAt: number },
): Promise<void> {
	if (ctx.finished || ctx.clientClosed || entry.finished || entry.state !== "active") return;
	const attemptAbort = new AbortController();
	ctx.currentAbort = attemptAbort;
	let body = state.bodies.get(entry.id);
	if (body === undefined) {
		try {
			body = await readBody(req, MAX_BODY_BYTES, attemptAbort.signal, UPLOAD_TIMEOUT_MS);
		} catch (error) {
			if (ctx.finished || ctx.clientClosed || entry.finished) return;
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx, state.bodies);
			const tooLarge = error instanceof Error && error.message === "request body too large";
			const uploadTimeout = error instanceof Error && error.message === "request body timeout";
			if (!res.headersSent && !res.writableEnded) {
				respondJson(res, tooLarge ? 413 : uploadTimeout ? 408 : 400, {
					error: {
						message: tooLarge ? "request body too large for coordinator" : uploadTimeout ? "request body upload timed out" : "failed to read request body",
						type: tooLarge ? "payload_too_large" : uploadTimeout ? "upload_timeout" : "bad_request",
					},
				});
			}
			state.engine.complete(entry.id, "failed");
			return;
		}
		if (ctx.finished || ctx.clientClosed || entry.finished) return;
		state.bodies.set(entry.id, body);
	}
	if (entry.finished || entry.state !== "active" || ctx.clientClosed) return;
	const base = new URL(route.upstreamBaseUrl);
	let upstreamUrl: URL;
	try {
		upstreamUrl = new URL(`${base.origin}${upstreamPath}${query}`);
	} catch {
		ctx.finished = true;
		cleanupProxyContext(entry.id, ctx, state.bodies);
		if (!res.headersSent) respondJson(res, 502, { error: { message: "invalid upstream URL", type: "upstream_error" } });
		state.engine.complete(entry.id, "failed");
		return;
	}
	const headers = buildUpstreamHeaders(req, body.length, route.headers);
	const transport = upstreamUrl.protocol === "https:" ? httpsRequest : httpRequest;
	const upstreamReq = transport(upstreamUrl, { method: req.method, headers }, (upstreamRes) => {
		void handleUpstreamResponse(entry, ctx, res, upstreamRes, upstreamReq, state).catch(() => {
			if (ctx.finished) return;
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx, state.bodies);
			if (!res.headersSent && !res.writableEnded) respondJson(res, 502, { error: { message: "coordinator upstream response failed", type: "upstream_error" } });
			else if (!res.writableEnded) res.destroy();
			state.engine.complete(entry.id, "failed");
		});
	});
	ctx.upstreamReq = upstreamReq;
	ctx.upstreamTimer = setTimeout(() => {
		if (ctx.finished) return;
		upstreamReq.destroy(new Error("upstream timeout"));
	}, UPSTREAM_IDLE_MS);
	ctx.upstreamTimer.unref?.();
	const onAbort = () => upstreamReq.destroy();
	attemptAbort.signal.addEventListener("abort", onAbort, { once: true });
	upstreamReq.on("error", (error) => {
		if (ctx.finished) return;
		if (ctx.currentAbort !== attemptAbort) return;
		if (ctx.clientClosed || attemptAbort.signal.aborted) {
			ctx.finished = true;
			cleanupProxyContext(entry.id, ctx, state.bodies);
			state.engine.complete(entry.id, "canceled");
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
			if (ctx.upstreamTimer) {
				clearTimeout(ctx.upstreamTimer);
				ctx.upstreamTimer = undefined;
			}
			if (ctx.currentAbort === attemptAbort) ctx.currentAbort = undefined;
			if (ctx.upstreamReq === upstreamReq) ctx.upstreamReq = undefined;
			ctx.upstreamRes = undefined;
			attemptAbort.signal.removeEventListener("abort", onAbort);
			const decision = state.engine.markUpstreamConnectionFailure(entry.id);
			if (decision.retried) return;
		}
		ctx.finished = true;
		cleanupProxyContext(entry.id, ctx, state.bodies);
		if (!res.headersSent && !res.writableEnded) {
			respondJson(res, 502, { error: { message: "coordinator upstream connection failed", type: "upstream_error" } });
		} else if (!res.writableEnded) {
			res.destroy();
		}
		state.engine.complete(entry.id, "failed");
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
	state: { engine: SchedulerEngine; routes: Map<string, CoordinatorRouteConfig>; clients: CoordinatorClientConfig[]; bodies: Map<string, Buffer>; startedAt: number },
): Promise<void> {
	ctx.upstreamRes = upstreamRes;
	upstreamRes.on("error", () => undefined);
	const refreshTimer = () => {
		if (ctx.finished) return;
		if (ctx.upstreamTimer) clearTimeout(ctx.upstreamTimer);
		ctx.upstreamTimer = setTimeout(() => upstreamReq.destroy(new Error("upstream timeout")), UPSTREAM_IDLE_MS);
		ctx.upstreamTimer.unref?.();
	};
	upstreamRes.on("data", refreshTimer);
	refreshTimer();
	const status = upstreamRes.statusCode ?? 502;
	if (status === 429) {
		const collected = await collectStream(upstreamRes, MAX_429_BODY_BYTES);
		if (ctx.finished || ctx.clientClosed || entry.finished) return;
		const classification = classifyRateLimit(collected.toString("utf8"), upstreamRes.headers);
		const retryAfterMs = parseRetryAfterMs(upstreamRes.headers);
		// Clear this attempt BEFORE requeueing: a zero-delay retry can dispatch
		// synchronously and install a new attempt in ctx.
		if (ctx.upstreamTimer) clearTimeout(ctx.upstreamTimer);
		ctx.upstreamTimer = undefined;
		ctx.currentAbort = undefined;
		ctx.upstreamReq = undefined;
		ctx.upstreamRes = undefined;
		const decision = state.engine.markUpstream429(entry.id, { classification, retryAfterMs });
		if (decision.retried) return;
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
			cleanupProxyContext(entry.id, ctx, state.bodies);
			state.engine.complete(entry.id, "completed");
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
		cleanupProxyContext(entry.id, ctx, state.bodies);
		if (!res.writableEnded) res.destroy();
		state.engine.complete(entry.id, "failed");
	});
	const finish = (outcome: "completed" | "failed") => {
		if (ctx.finished) return;
		ctx.finished = true;
		cleanupProxyContext(entry.id, ctx, state.bodies);
		state.engine.complete(entry.id, outcome);
	};
	upstreamRes.once("end", () => finish("completed"));
	res.once("finish", () => finish("completed"));
	res.once("close", () => {
		if (res.writableFinished || ctx.finished) return;
		if (ctx.clientClosed) return;
		ctx.clientClosed = true;
		if (ctx.entry) state.engine.cancelRequest(ctx.entry.id, true);
		else finish("failed");
	});
}

function cleanupProxyContext(entryId: string, ctx: ProxyContext, bodies: Map<string, Buffer>): void {
	bodies.delete(entryId);
	ctx.currentAbort = undefined;
	if (ctx.upstreamTimer) {
		clearTimeout(ctx.upstreamTimer);
		ctx.upstreamTimer = undefined;
	}
	ctx.upstreamReq = undefined;
	ctx.upstreamRes = undefined;
}

function authenticate(req: IncomingMessage, clients: CoordinatorClientConfig[]): CoordinatorClientConfig | undefined {
	const raw = req.headers[HEADER_SCHEDULER_TOKEN];
	const token = Array.isArray(raw) ? raw[0] : raw;
	if (!token) return undefined;
	const digest = createHash("sha256").update(token).digest();
	for (const client of clients) {
		if (client.tokenSha256.length === digest.length && timingSafeEqual(client.tokenSha256, digest)) return client;
	}
	return undefined;
}

function buildUpstreamHeaders(req: IncomingMessage, bodyLength: number, routeHeaders?: Record<string, string>): Record<string, string | number> {
	const hopByHop = new Set([
		"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
		"host", "content-length",
	]);
	const headers: Record<string, string | number> = {};
	for (let i = 0; i < req.rawHeaders.length; i += 2) {
		const key = req.rawHeaders[i]!;
		const lower = key.toLowerCase();
		if (hopByHop.has(lower) || lower.startsWith("x-bpx-") || lower === HEADER_SCHEDULER_TOKEN) continue;
		headers[lower] = req.rawHeaders[i + 1] ?? "";
	}
	if (routeHeaders) {
		for (const [key, value] of Object.entries(routeHeaders)) headers[key.toLowerCase()] = value;
	}
	headers["content-length"] = bodyLength;
	return headers;
}

function filterResponseHeaders(headers: IncomingMessage["headers"]): Record<string, string | string[]> {
	const hopByHop = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
	const filtered: Record<string, string | string[]> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value === undefined) continue;
		const lower = key.toLowerCase();
		if (hopByHop.has(lower) || lower.startsWith("x-bpx-")) continue;
		filtered[lower] = value;
	}
	return filtered;
}

function allowedPathMatches(allowedPaths: string[], requestPath: string): boolean {
	for (const allowed of allowedPaths) {
		if (allowed.endsWith("/*")) {
			const prefix = allowed.slice(0, -1);
			if (requestPath.startsWith(prefix)) return true;
		} else if (requestPath === allowed) {
			return true;
		}
	}
	return false;
}

function pathAllowed(basePath: string, requestPath: string): boolean {
	let decoded: string;
	try {
		decoded = decodeURIComponent(requestPath);
	} catch {
		return false;
	}
	if (!requestPath.startsWith("/") || requestPath.startsWith("//")) return false;
	const segments = decoded.split("/");
	if (segments.some((segment) => segment === ".." || segment === ".")) return false;
	const normalizedBase = basePath.replace(/\/+$/, "") || "/";
	if (normalizedBase === "/") return true;
	return requestPath === normalizedBase || requestPath.startsWith(`${normalizedBase}/`) || requestPath === `${normalizedBase}/`;
}

function readBody(req: IncomingMessage, maxBytes: number, signal: AbortSignal, timeoutMs: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let settled = false;
		const finish = (error?: Error, value?: Buffer) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else resolve(value ?? Buffer.alloc(0));
		};
		const timer = setTimeout(() => finish(new Error("request body timeout")), timeoutMs);
		timer.unref?.();
		const onAbort = () => finish(new Error("request aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > maxBytes) {
				req.pause();
				finish(new Error("request body too large"));
				return;
			}
			chunks.push(chunk);
		});
		req.once("end", () => finish(undefined, Buffer.concat(chunks)));
		req.once("error", (error) => finish(error));
		req.once("aborted", () => finish(new Error("request aborted")));
	});
}

function collectStream(stream: IncomingMessage, maxBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		stream.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total <= maxBytes) chunks.push(chunk);
			else {
				stream.destroy();
				resolve(Buffer.concat(chunks).subarray(0, maxBytes));
			}
		});
		stream.once("end", () => resolve(Buffer.concat(chunks)));
		stream.once("error", reject);
	});
}

function respondJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
	if (res.headersSent || res.writableEnded) return;
	const body = Buffer.from(JSON.stringify(payload));
	res.writeHead(status, { "content-type": "application/json", "content-length": body.length, ...extraHeaders });
	res.end(body);
}

function safeHeader(req: IncomingMessage, name: string, maxLength: number): string | undefined {
	const raw = req.headers[name];
	const value = Array.isArray(raw) ? raw[0] : raw;
	if (!value) return undefined;
	const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maxLength).trim();
	return cleaned || undefined;
}

function parseIntHeader(req: IncomingMessage, name: string): number | undefined {
	const value = safeHeader(req, name, 16);
	if (!value) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

async function readSmallJson(req: IncomingMessage): Promise<Record<string, unknown>> {
	const buffer = await readBody(req, 64 * 1024, new AbortController().signal, 10_000);
	const parsed = JSON.parse(buffer.toString("utf8")) as unknown;
	return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const configIndex = args.indexOf("--config");
	const configPath = configIndex >= 0 ? args[configIndex + 1] : process.env.BPX_COORDINATOR_CONFIG;
	if (!configPath) {
		console.error("Usage: bpx-coordinator --config /path/to/coordinator.json (or BPX_COORDINATOR_CONFIG)");
		process.exit(1);
	}
	const config = loadCoordinatorConfig(configPath);
	const handle = await startCoordinator(config);
	console.log(`bpx coordinator listening on ${handle.url} (${config.routes.length} route(s), ${config.clients.length} client(s))`);
	const shutdown = () => {
		void handle.close().finally(() => process.exit(0));
	};
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
}

function isDirectRun(): boolean {
	if (!process.argv[1]) return false;
	try {
		return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
	} catch {
		return false;
	}
}

if (isDirectRun()) {
	void main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
