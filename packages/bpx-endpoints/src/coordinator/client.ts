/**
 * Remote coordinator client. The coordinator owns routes, limits and upstream
 * connections; this client only sends provider requests over authenticated TLS
 * and never runs or falls back to a local daemon.
 */

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { statSync } from "node:fs";
import { Readable } from "node:stream";
import {
	HEADER_CLIENT_PID,
	HEADER_CLIENT_PROJECT,
	HEADER_CLIENT_SESSION,
	HEADER_MODEL,
	HEADER_SCHEDULER_TOKEN,
	SCHEDULER_PROTOCOL_VERSION,
} from "../scheduler/protocol.ts";
import type { ClientMetadata } from "../scheduler/client.ts";

export interface CoordinatorRuntimeOptions {
	url: string;
	routeId: string;
	token: string;
	ca?: string;
	upstreamBaseUrl: string;
	profileId: string;
	metadata: () => ClientMetadata;
}

type FetchInput = string | URL | Request;

export class CoordinatorRuntime {
	private readonly base: URL;
	private readonly routeId: string;
	private readonly token: string;
	private readonly ca?: string;
	private readonly upstreamBaseUrl: URL;
	private readonly profileId: string;
	private readonly metadata: () => ClientMetadata;
	private readyPromise?: Promise<void>;

	constructor(options: CoordinatorRuntimeOptions) {
		this.base = new URL(options.url);
		this.routeId = options.routeId;
		this.token = options.token;
		this.ca = options.ca;
		this.upstreamBaseUrl = new URL(options.upstreamBaseUrl);
		this.profileId = options.profileId;
		this.metadata = options.metadata;
	}

	ensureReady(_force?: boolean): Promise<void> {
		if (!this.readyPromise) {
			this.readyPromise = this.checkHealth().catch((error) => {
				this.readyPromise = undefined;
				throw error;
			});
		}
		return this.readyPromise;
	}

	private async checkHealth(): Promise<void> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(createTimeoutError("coordinator health check timed out")), 5000);
		timer.unref?.();
		let result: { response: Response; destroy: () => void };
		try {
			result = await coordinatorRequest(this.base, `${this.base.pathname.replace(/\/+$/, "")}/v1/health`, {
				method: "GET",
				headers: { [HEADER_SCHEDULER_TOKEN]: this.token },
				ca: this.ca,
			}, controller.signal);
		} finally {
			clearTimeout(timer);
		}
		const status = result.response.status;
		const text = await result.response.text().catch(() => "");
		if (status !== 200) throw new Error(`coordinator health check failed (${status})${text ? `: ${text.slice(0, 200)}` : ""}`);
		let parsed: { ok?: boolean; protocolVersion?: number } = {};
		try {
			parsed = JSON.parse(text) as { ok?: boolean; protocolVersion?: number };
		} catch {
			// invalid health body handled below
		}
		if (parsed.ok !== true || parsed.protocolVersion !== SCHEDULER_PROTOCOL_VERSION) {
			throw new Error("coordinator health response has an incompatible protocol version");
		}
	}

	createFetch(fixedMeta: ClientMetadata = {}): typeof fetch {
		const runtime = this;
		const fetchImpl = async (input: FetchInput, init?: RequestInit): Promise<Response> => {
			const target = input instanceof Request ? new URL(input.url) : input instanceof URL ? input : new URL(String(input));
			if (!targetMatchesBase(target, runtime.upstreamBaseUrl)) {
				throw new Error(`bpx-endpoints coordinator: ${target.origin}${target.pathname} is outside registered upstream for profile ${runtime.profileId}`);
			}
			const headers = new Headers(input instanceof Request ? input.headers : undefined);
			if (init?.headers) {
				for (const [key, value] of new Headers(init.headers)) headers.set(key, value);
			}
			for (const key of [...headers.keys()]) {
				if (key.toLowerCase().startsWith("x-bpx-") || key.toLowerCase() === "host") headers.delete(key);
			}
			const dynamic = runtime.metadata();
			const meta: ClientMetadata = { ...dynamic, ...fixedMeta };
			headers.set(HEADER_SCHEDULER_TOKEN, runtime.token);
			headers.set(HEADER_CLIENT_PID, String(process.pid));
			if (meta.model) headers.set(HEADER_MODEL, safeHeader(meta.model));
			if (meta.sessionId) headers.set(HEADER_CLIENT_SESSION, safeHeader(meta.sessionId));
			if (meta.project) headers.set(HEADER_CLIENT_PROJECT, safeHeader(meta.project));
			const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? new AbortController().signal;
			const bodyInit = init?.body ?? (input instanceof Request ? input.body : undefined);
			const body = await serializeBody(bodyInit, signal);
			const proxyPath = `${runtime.base.pathname.replace(/\/+$/, "")}/proxy/${encodeURIComponent(runtime.routeId)}${target.pathname}${target.search}`;
			const result = await coordinatorRequest(
				runtime.base,
				proxyPath,
				{
					method: init?.method ?? (input instanceof Request ? input.method : "GET"),
					headers: Object.fromEntries(headers.entries()),
					body: body.buffer.length > 0 ? body.buffer : undefined,
					ca: runtime.ca,
					contentLength: body.hasBody ? body.buffer.length : undefined,
				},
				signal,
			);
			const response = result.response;
			if (signal.aborted) {
				await response.body?.cancel().catch(() => undefined);
				result.destroy();
				throw createAbortError();
			}
			const cleanup = () => result.destroy();
			signal.addEventListener("abort", () => {
				result.destroy();
			}, { once: true });
			const status = response.status;
			const responseHeaders = new Headers();
			for (const [key, value] of response.headers.entries()) {
				if (key.toLowerCase().startsWith("x-bpx-")) continue;
				responseHeaders.set(key, value);
			}
			const noBody = (init?.method ?? "GET").toUpperCase() === "HEAD" || status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200);
			if (noBody || !response.body) {
				cleanup();
				return new Response(null, { status, statusText: response.statusText, headers: responseHeaders });
			}
			const bodyStream = response.body;
			const originalCancel = bodyStream.cancel.bind(bodyStream);
			bodyStream.cancel = async (reason?: unknown) => {
				cleanup();
				return originalCancel(reason);
			};
			return new Response(bodyStream, { status, statusText: response.statusText, headers: responseHeaders });
		};
		return fetchImpl as typeof fetch;
	}
}

interface CoordinatorRequestOptions {
	method: string;
	headers: Record<string, string>;
	body?: Buffer;
	ca?: string;
	contentLength?: number;
	/** TCP/TLS connection deadline. Response-header waits are governed by the request's own AbortSignal. */
	connectTimeoutMs?: number;
}

function coordinatorRequest(
	base: URL,
	path: string,
	options: CoordinatorRequestOptions,
	signal: AbortSignal,
): Promise<{ response: Response; destroy: () => void }> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(createAbortError());
			return;
		}
		const transport = base.protocol === "https:" ? httpsRequest : httpRequest;
		const headers: Record<string, string | number> = { ...options.headers };
		if (options.body) headers["content-length"] = Buffer.byteLength(options.body);
		else if (options.contentLength !== undefined) headers["content-length"] = options.contentLength;
		const req = transport(
			{
				protocol: base.protocol,
				hostname: base.hostname,
				port: base.port || (base.protocol === "https:" ? 443 : 80),
				method: options.method,
				path,
				headers,
				agent: false,
				...(options.ca ? { ca: options.ca } : {}),
				rejectUnauthorized: true,
			},
			(res) => {
				clearConnectTimer();
				const status = res.statusCode ?? 502;
				const responseHeaders = new Headers();
				for (let i = 0; i < res.rawHeaders.length; i += 2) {
					const key = res.rawHeaders[i]!;
					const value = res.rawHeaders[i + 1] ?? "";
					try {
						responseHeaders.append(key, value);
					} catch {
						// skip invalid upstream header
					}
				}
				const noBody = options.method.toUpperCase() === "HEAD" || status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200);
				const body = noBody ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>);
				resolve({
					response: new Response(body, { status, statusText: res.statusMessage ?? "", headers: responseHeaders }),
					destroy: () => {
						req.destroy();
						res.destroy();
					},
				});
			},
		);
		const connectTimer = setTimeout(() => {
			req.destroy(createTimeoutError("coordinator connection timed out"));
		}, options.connectTimeoutMs ?? 15_000);
		connectTimer.unref?.();
		const clearConnectTimer = () => clearTimeout(connectTimer);
		req.once("socket", (socket) => {
			if (!socket.connecting) {
				clearConnectTimer();
				return;
			}
			const readyEvent = base.protocol === "https:" ? "secureConnect" : "connect";
			socket.once(readyEvent, clearConnectTimer);
			socket.once("error", clearConnectTimer);
			socket.once("close", clearConnectTimer);
		});
		req.on("error", (error) => {
			clearConnectTimer();
			reject(error);
		});
		const onAbort = () => {
			const error = createAbortError();
			req.destroy(error);
			reject(error);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		req.once("close", () => {
			clearConnectTimer();
			signal.removeEventListener("abort", onAbort);
		});
		if (options.body && options.body.length > 0) req.write(options.body);
		req.end();
	});
}

const MAX_COORDINATOR_BODY_BYTES = 128 * 1024 * 1024;

async function serializeBody(body: unknown, signal: AbortSignal): Promise<{ buffer: Buffer; hasBody: boolean }> {
	if (signal.aborted) throw createAbortError();
	if (body === undefined || body === null) return { buffer: Buffer.alloc(0), hasBody: false };
	if (typeof body === "string") {
		const buffer = Buffer.from(body);
		if (buffer.length > MAX_COORDINATOR_BODY_BYTES) throw new Error("bpx-endpoints coordinator: request body exceeds 128MB limit");
		return { buffer, hasBody: true };
	}
	if (body instanceof Uint8Array) {
		if (body.byteLength > MAX_COORDINATOR_BODY_BYTES) throw new Error("bpx-endpoints coordinator: request body exceeds 128MB limit");
		return { buffer: Buffer.from(body), hasBody: true };
	}
	if (body instanceof ArrayBuffer) {
		if (body.byteLength > MAX_COORDINATOR_BODY_BYTES) throw new Error("bpx-endpoints coordinator: request body exceeds 128MB limit");
		return { buffer: Buffer.from(body), hasBody: true };
	}
	if (body instanceof URLSearchParams) {
		const buffer = Buffer.from(body.toString());
		if (buffer.length > MAX_COORDINATOR_BODY_BYTES) throw new Error("bpx-endpoints coordinator: request body exceeds 128MB limit");
		return { buffer, hasBody: true };
	}
	if (body instanceof Blob) {
		if (body.size > MAX_COORDINATOR_BODY_BYTES) throw new Error("bpx-endpoints coordinator: request body exceeds 128MB limit");
		const buffer = Buffer.from(await body.arrayBuffer());
		if (signal.aborted) throw createAbortError();
		return { buffer, hasBody: true };
	}
	if (body instanceof ReadableStream) {
		const chunks: Buffer[] = [];
		let total = 0;
		const reader = body.getReader();
		const onAbort = () => {
			void reader.cancel().catch(() => undefined);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			for (;;) {
				if (signal.aborted) throw createAbortError();
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = Buffer.from(value);
				total += chunk.length;
				if (total > MAX_COORDINATOR_BODY_BYTES) {
					await reader.cancel().catch(() => undefined);
					throw new Error("bpx-endpoints coordinator: request body exceeds 128MB limit");
				}
				chunks.push(chunk);
			}
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
		return { buffer: Buffer.concat(chunks), hasBody: true };
	}
	throw new Error("bpx-endpoints coordinator: unsupported request body type");
}

function targetMatchesBase(target: URL, base: URL): boolean {
	if (target.origin !== base.origin) return false;
	const basePath = base.pathname.replace(/\/+$/, "") || "/";
	if (basePath === "/") return true;
	return target.pathname === basePath || target.pathname.startsWith(`${basePath}/`);
}

function safeHeader(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 128);
}

function createAbortError(): Error {
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}

function createTimeoutError(message: string): Error {
	const error = new Error(message);
	error.name = "TimeoutError";
	return error;
}
