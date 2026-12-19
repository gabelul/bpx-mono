/**
 * Local mock upstream for queue tests. Enforces an optional hard concurrency
 * limit, records actual peak concurrency, streams delayed SSE chunks and can
 * return 429 / drop connections on demand.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockRequestRecord {
	id: number;
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
	bodyLength: number;
	bodySha256: string;
	bodyText: string;
	startedAt: number;
	finishedAt?: number;
	status?: number;
}

export interface MockContext {
	req: IncomingMessage;
	res: ServerResponse;
	body: Buffer;
	bodyText: string;
	record: MockRequestRecord;
	/** Current active request count including this request. */
	active: number;
	sendJson(status: number, payload: unknown, headers?: Record<string, string | string[]>): void;
	sendSse(chunks: string[], delayMs: number, headers?: Record<string, string>): Promise<void>;
	streamChunks(chunks: string[], delayMs: number, headers?: Record<string, string>): Promise<void>;
}

export interface MockUpstreamOptions {
	/** When set, requests beyond this concurrency get a 429 "stream is busy" response. */
	hardLimit?: number;
	/** Default delay before a normal response (non-SSE). */
	delayMs?: number;
	/** Shared concurrency tracker to prove parallel budgets across upstreams. */
	sharedTracker?: { active: number; peak: number };
	handler?: (ctx: MockContext) => void | Promise<void>;
}

export interface MockUpstream {
	baseUrl: string;
	port: number;
	stats: {
		totalRequests: number;
		active: number;
		peakConcurrency: number;
		hardLimitViolations: number;
		requests: MockRequestRecord[];
	};
	reset(): void;
	setHandler(handler: ((ctx: MockContext) => void | Promise<void>) | undefined): void;
	close(): Promise<void>;
}

export async function startMockUpstream(options: MockUpstreamOptions = {}): Promise<MockUpstream> {
	let handler = options.handler;
	const hardLimit = options.hardLimit;
	const defaultDelayMs = options.delayMs ?? 0;
	const stats = {
		totalRequests: 0,
		active: 0,
		peakConcurrency: 0,
		hardLimitViolations: 0,
		requests: [] as MockRequestRecord[],
	};
	const sockets = new Set<import("node:net").Socket>();
	let nextId = 1;

	const server: Server = createServer((req, res) => {
		stats.totalRequests += 1;
		stats.active += 1;
		stats.peakConcurrency = Math.max(stats.peakConcurrency, stats.active);
		if (options.sharedTracker) {
			options.sharedTracker.active += 1;
			options.sharedTracker.peak = Math.max(options.sharedTracker.peak, options.sharedTracker.active);
		}
		let activeDecremented = false;
		const decrement = () => {
			if (activeDecremented) return;
			activeDecremented = true;
			stats.active = Math.max(0, stats.active - 1);
			if (options.sharedTracker) options.sharedTracker.active = Math.max(0, options.sharedTracker.active - 1);
		};
		res.once("finish", decrement);
		res.once("close", decrement);
		req.once("error", decrement);

		const record: MockRequestRecord = {
			id: nextId++,
			method: req.method ?? "GET",
			url: req.url ?? "/",
			headers: req.headers,
			bodyLength: 0,
			bodySha256: "",
			bodyText: "",
			startedAt: Date.now(),
		};
		stats.requests.push(record);
		if (hardLimit !== undefined && stats.active > hardLimit) {
			stats.hardLimitViolations += 1;
			const payload = Buffer.from(JSON.stringify({ message: "Your stream is busy with another request.", type: "invalid_request_error", code: 429 }));
			record.status = 429;
			record.finishedAt = Date.now();
			res.writeHead(429, { "content-type": "application/json", "content-length": payload.length });
			res.end(payload);
			return;
		}
		readRequest(req)
			.then(async (body) => {
				const bodyText = body.toString("utf8");
				record.bodyLength = body.length;
				record.bodySha256 = createHash("sha256").update(body).digest("hex");
				record.bodyText = body.length <= 64 * 1024 ? bodyText : "";
				const ctx: MockContext = {
					req,
					res,
					body,
					bodyText,
					record,
					active: stats.active,
					sendJson(status, payload, headers = {}) {
						record.status = status;
						record.finishedAt = Date.now();
						const buffer = Buffer.from(JSON.stringify(payload));
						res.writeHead(status, { "content-type": "application/json", "content-length": buffer.length, ...headers });
						res.end(buffer);
					},
					async sendSse(chunks, delayMs, headers = {}) {
						await ctx.streamChunks(chunks, delayMs, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", ...headers });
					},
					async streamChunks(chunks, delayMs, headers = {}) {
						record.status = 200;
						res.writeHead(200, headers);
						for (let index = 0; index < chunks.length; index += 1) {
							if (res.destroyed || res.writableEnded) break;
							res.write(chunks[index]!);
							if (delayMs > 0 && index < chunks.length - 1) await sleep(delayMs);
						}
						record.finishedAt = Date.now();
						if (!res.writableEnded) res.end();
					},
				};
				if (handler) await handler(ctx);
				else {
					if (defaultDelayMs > 0) await sleep(defaultDelayMs);
					ctx.sendJson(200, {
						ok: true,
						path: req.url,
						model: record.bodyText ? safeModel(record.bodyText) : undefined,
						bodyLength: body.length,
						bodySha256: record.bodySha256,
					});
				}
			})
			.catch((error) => {
				if (!res.headersSent && !res.writableEnded) {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: String(error) }));
				} else if (!res.writableEnded) {
					res.destroy();
				}
			});
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		port: address.port,
		stats,
		reset() {
			stats.totalRequests = 0;
			stats.peakConcurrency = 0;
			stats.hardLimitViolations = 0;
			stats.requests = [];
		},
		setHandler(next) {
			handler = next;
		},
		async close() {
			server.closeAllConnections?.();
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function readRequest(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		if (req.readableEnded) {
			resolve(Buffer.alloc(0));
			return;
		}
		req.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
		req.on("aborted", () => reject(new Error("request aborted")));
	});
}

function safeModel(bodyText: string): string | undefined {
	try {
		const parsed = JSON.parse(bodyText) as { model?: unknown };
		return typeof parsed.model === "string" ? parsed.model : undefined;
	} catch {
		return undefined;
	}
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}
