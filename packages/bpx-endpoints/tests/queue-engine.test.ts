import { describe, expect, it } from "vitest";
import { SchedulerEngine, type RequestHooks, type RequestRecord } from "../src/scheduler/engine.js";
import { classifyRateLimit } from "../src/scheduler/errors.js";
import { DEFAULT_QUEUE_POLICY, type SchedulerQueuePolicy } from "../src/scheduler/protocol.js";

function policy(overrides: Partial<SchedulerQueuePolicy> = {}): SchedulerQueuePolicy {
	return { ...DEFAULT_QUEUE_POLICY, retryDelayMs: 10, maxRetries: 2, queueTimeoutMs: 2000, ...overrides };
}

function register(engine: SchedulerEngine, profileId: string, opts: { group?: string; policy?: Partial<SchedulerQueuePolicy> } = {}) {
	return engine.registerRoute({
		routeId: `route-${profileId}`,
		profileId,
		endpointApi: "openai-completions",
		upstreamBaseUrl: `https://${profileId}.example.com/v1`,
		concurrencyGroup: opts.group,
		policy: policy(opts.policy),
	});
}

function hooks() {
	const dispatched: RequestRecord[] = [];
	const canceled: Array<{ id: string; state: string }> = [];
	const timedOut: string[] = [];
	const value: RequestHooks = {
		onDispatch: (entry) => dispatched.push(entry),
		onCanceled: (entry, state) => canceled.push({ id: entry.id, state }),
		onTimeout: (entry) => timedOut.push(entry.id),
	};
	return { value, dispatched, canceled, timedOut };
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("SchedulerEngine", () => {
	it("enforces maxConcurrent and dispatches FIFO in a shared group", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { group: "shared", policy: { maxConcurrent: 1 } });
		register(engine, "b", { group: "shared", policy: { maxConcurrent: 1 } });
		const h = hooks();
		const first = engine.admit("route-a", { model: "m1" }, h.value).entry!;
		const second = engine.admit("route-b", { model: "m2" }, h.value).entry!;
		const third = engine.admit("route-a", { model: "m3" }, h.value).entry!;
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["m1"]);
		expect(engine.snapshot().groups[0]?.activeCount).toBe(1);
		expect(engine.snapshot().groups[0]?.waitingCount).toBe(2);
		expect(engine.snapshot().groups[0]?.waiting.map((request) => request.queuePosition)).toEqual([1, 2]);
		engine.complete(first.id, "completed");
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["m1", "m2"]);
		engine.complete(second.id, "completed");
		engine.complete(third.id, "completed");
		expect(engine.isIdle()).toBe(true);
	});

	it("keeps independent budgets per concurrency group", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1 } });
		register(engine, "b", { policy: { maxConcurrent: 1 } });
		const h = hooks();
		const a = engine.admit("route-a", {}, h.value).entry!;
		const b = engine.admit("route-b", {}, h.value).entry!;
		expect(h.dispatched).toHaveLength(2);
		engine.complete(a.id, "completed");
		engine.complete(b.id, "completed");
	});

	it("uses conservative capacity and reports conflicts when aliases share a group with different settings", () => {
		const engine = new SchedulerEngine();
		const first = register(engine, "a", { group: "shared", policy: { maxConcurrent: 4 } });
		const second = register(engine, "b", { group: "shared", policy: { maxConcurrent: 1 } });
		expect(first.policy.maxConcurrent).toBe(4);
		expect(second.policy.maxConcurrent).toBe(1);
		expect(second.conflicts.join(" ")).toMatch(/maxConcurrent differs/);
		const h = hooks();
		engine.admit("route-a", {}, h.value);
		engine.admit("route-b", {}, h.value);
		expect(h.dispatched).toHaveLength(1);
	});

	it("rejects when the pending queue is full", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1, maxQueueSize: 1 } });
		const h = hooks();
		expect(engine.admit("route-a", {}, h.value).ok).toBe(true);
		expect(engine.admit("route-a", {}, h.value).ok).toBe(true);
		const third = engine.admit("route-a", {}, h.value);
		expect(third.ok).toBe(false);
		expect(third.reason).toBe("queue_full");
	});

	it("times out queued requests without dispatching them", async () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1, queueTimeoutMs: 30 } });
		const h = hooks();
		const first = engine.admit("route-a", { model: "active" }, h.value).entry!;
		const second = engine.admit("route-a", { model: "queued" }, h.value).entry!;
		await sleep(60);
		expect(h.timedOut).toEqual([second.id]);
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["active"]);
		expect(engine.snapshot().groups[0]?.stats.timedOut).toBe(1);
		engine.complete(first.id, "completed");
		expect(h.dispatched).toHaveLength(1);
	});

	it("removes canceled queued requests immediately and requires confirmation for active cancel", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1 } });
		const h = hooks();
		const active = engine.admit("route-a", { model: "active" }, h.value).entry!;
		const queued = engine.admit("route-a", { model: "queued" }, h.value).entry!;
		expect(engine.cancelRequest(active.id, false)).toMatchObject({ ok: false, state: "active" });
		expect(engine.cancelRequest(queued.id, false)).toMatchObject({ ok: true, state: "queued" });
		expect(h.canceled).toEqual([{ id: queued.id, state: "queued" }]);
		expect(engine.snapshot().groups[0]?.waitingCount).toBe(0);
		expect(engine.cancelRequest(active.id, true)).toMatchObject({ ok: true, state: "active" });
		expect(h.canceled.at(-1)).toEqual({ id: active.id, state: "active" });
		// The active slot stays held until the daemon confirms the upstream
		// socket closed, then complete(..., "canceled") frees it.
		expect(engine.snapshot().groups[0]?.activeCount).toBe(1);
		engine.complete(active.id, "canceled");
		expect(engine.isIdle()).toBe(true);
		expect(engine.snapshot().groups[0]?.stats.canceled).toBeGreaterThanOrEqual(1);
	});

	it("pause stops new dispatches without interrupting active requests; clear cancels only pending", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1 } });
		const h = hooks();
		const active = engine.admit("route-a", { model: "active" }, h.value).entry!;
		const queued = engine.admit("route-a", { model: "queued" }, h.value).entry!;
		expect(engine.pauseGroup("a").ok).toBe(true);
		engine.complete(active.id, "completed");
		expect(h.dispatched).toHaveLength(1);
		expect(engine.clearGroup("a")).toMatchObject({ ok: true, count: 1 });
		expect(h.canceled).toEqual([{ id: queued.id, state: "queued" }]);
		expect(engine.resumeGroup("a").ok).toBe(true);
		expect(engine.isIdle()).toBe(true);
	});

	it("requeues transient 429s with cooldown and respects retry limits", async () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1, retryOnBusy: true, maxRetries: 1, retryDelayMs: 10 } });
		const h = hooks();
		const first = engine.admit("route-a", { model: "m1" }, h.value).entry!;
		const second = engine.admit("route-a", { model: "m2" }, h.value).entry!;
		const classification = classifyRateLimit("Your stream is busy with another request.");
		const decision = engine.markUpstream429(first.id, { classification, retryAfterMs: 40 });
		expect(decision.retried).toBe(true);
		expect(decision.delayMs).toBe(40);
		expect(engine.snapshot().groups[0]?.cooldownRemainingMs).toBeGreaterThan(0);
		// Cooldown holds the whole group: second request is not dispatched yet.
		expect(h.dispatched).toHaveLength(1);
		await sleep(70);
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["m1", "m1"]);
		// Exhausted retries pass the 429 through (retried false, slot still held).
		const retryDecision = engine.markUpstream429(first.id, { classification, retryAfterMs: 10 });
		expect(retryDecision.retried).toBe(false);
		engine.complete(first.id, "completed");
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["m1", "m1", "m2"]);
		engine.complete(second.id, "completed");
		expect(engine.snapshot().groups[0]?.stats.upstream429).toBe(2);
		expect(engine.snapshot().groups[0]?.stats.retried).toBe(1);
	});

	it("never retries quota/billing 429s", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1, retryOnBusy: true, maxRetries: 3 } });
		const h = hooks();
		const entry = engine.admit("route-a", {}, h.value).entry!;
		const classification = classifyRateLimit("Monthly quota reached");
		expect(engine.markUpstream429(entry.id, { classification }).retried).toBe(false);
		engine.complete(entry.id, "completed");
		expect(engine.snapshot().groups[0]?.stats.retried).toBe(0);
	});

	it("requeues connection failures with the shared retry budget but without counting as 429s", async () => {
		const engine = new SchedulerEngine({ random: () => 0 });
		register(engine, "a", { policy: { maxConcurrent: 1, retryOnBusy: true, maxRetries: 2, retryDelayMs: 10 } });
		const h = hooks();
		const first = engine.admit("route-a", { model: "m1" }, h.value).entry!;
		const second = engine.admit("route-a", { model: "m2" }, h.value).entry!;
		const firstDecision = engine.markUpstreamConnectionFailure(first.id);
		expect(firstDecision).toMatchObject({ retried: true, retries: 1, delayMs: 10 });
		expect(h.dispatched).toHaveLength(1);
		await sleep(40);
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["m1", "m1"]);
		// A 429 and a connection failure share the same retry counter.
		const mixed = engine.markUpstream429(first.id, {
			classification: classifyRateLimit("Your stream is busy with another request."),
			retryAfterMs: 0,
		});
		expect(mixed).toMatchObject({ retried: true, retries: 2 });
		expect(engine.markUpstreamConnectionFailure(first.id)).toMatchObject({ retried: false, retries: 2 });
		engine.complete(first.id, "completed");
		engine.complete(second.id, "completed");
		const stats = engine.snapshot().groups[0]?.stats;
		expect(stats?.upstream429).toBe(1);
		expect(stats?.retried).toBe(2);
	});

	it("does not requeue connection failures when retries are disabled or exhausted", () => {
		for (const overrides of [{ retryOnBusy: false, maxRetries: 2 }, { retryOnBusy: true, maxRetries: 0 }]) {
			const engine = new SchedulerEngine();
			register(engine, "a", { policy: { maxConcurrent: 1, ...overrides } });
			const h = hooks();
			const entry = engine.admit("route-a", {}, h.value).entry!;
			expect(engine.markUpstreamConnectionFailure(entry.id).retried).toBe(false);
			engine.complete(entry.id, "failed");
			const stats = engine.snapshot().groups[0]?.stats;
			expect(stats?.upstream429).toBe(0);
			expect(stats?.retried).toBe(0);
			expect(stats?.failed).toBe(1);
		}
	});

	it("records queue wait stats and supports reset", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1 } });
		const h = hooks();
		const first = engine.admit("route-a", {}, h.value).entry!;
		const second = engine.admit("route-a", {}, h.value).entry!;
		engine.complete(first.id, "completed");
		engine.complete(second.id, "completed");
		const stats = engine.snapshot().groups[0]?.stats;
		expect(stats?.completed).toBe(2);
		expect(stats?.waitSamples).toBe(2);
		expect(engine.resetStats().ok).toBe(true);
		expect(engine.snapshot().groups[0]?.stats.completed).toBe(0);
	});
	it("round-robin serves queued sessions fairly while keeping FIFO inside each lane", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1, strategy: "round-robin" } });
		const h = hooks();
		const active = engine.admit("route-a", { model: "active", sessionId: "s0" }, h.value).entry!;
		const a1 = engine.admit("route-a", { model: "a1", sessionId: "A" }, h.value).entry!;
		const a2 = engine.admit("route-a", { model: "a2", sessionId: "A" }, h.value).entry!;
		const b1 = engine.admit("route-a", { model: "b1", sessionId: "B" }, h.value).entry!;
		const c1 = engine.admit("route-a", { model: "c1", sessionId: "C" }, h.value).entry!;
		const order = [active.model];
		engine.complete(active.id, "completed");
		order.push(h.dispatched.at(-1)?.model ?? "");
		engine.complete(a1.id, "completed");
		order.push(h.dispatched.at(-1)?.model ?? "");
		engine.complete(b1.id, "completed");
		order.push(h.dispatched.at(-1)?.model ?? "");
		engine.complete(c1.id, "completed");
		order.push(h.dispatched.at(-1)?.model ?? "");
		engine.complete(a2.id, "completed");
		expect(order).toEqual(["active", "a1", "b1", "c1", "a2"]);
	});

	it("round-robin falls back to client PID when session metadata is absent", () => {
		const engine = new SchedulerEngine();
		register(engine, "a", { policy: { maxConcurrent: 1, strategy: "round-robin" } });
		const h = hooks();
		const active = engine.admit("route-a", { model: "active", clientPid: 1 }, h.value).entry!;
		engine.admit("route-a", { model: "p1-a", clientPid: 1 }, h.value);
		engine.admit("route-a", { model: "p1-b", clientPid: 1 }, h.value);
		const p2 = engine.admit("route-a", { model: "p2", clientPid: 2 }, h.value).entry!;
		engine.complete(active.id, "completed");
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["active", "p1-a"]);
		engine.complete(h.dispatched[1]!.id, "completed");
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["active", "p1-a", "p2"]);
		engine.complete(p2.id, "completed");
		expect(h.dispatched.map((entry) => entry.model)).toEqual(["active", "p1-a", "p2", "p1-b"]);
		engine.complete(h.dispatched[3]!.id, "completed");
		expect(engine.isIdle()).toBe(true);
	});

	it("round-robin returns a retried lane to the front after cooldown", () => {
		const engine = new SchedulerEngine({ now: () => 1000, random: () => 0 });
		register(engine, "a", { policy: { maxConcurrent: 1, strategy: "round-robin", retryDelayMs: 10, maxRetries: 2 } });
		const h = hooks();
		const active = engine.admit("route-a", { model: "active", sessionId: "A" }, h.value).entry!;
		const a2 = engine.admit("route-a", { model: "a2", sessionId: "A" }, h.value).entry!;
		const b1 = engine.admit("route-a", { model: "b1", sessionId: "B" }, h.value).entry!;
		const retry = engine.markUpstream429(active.id, { classification: classifyRateLimit("stream is busy") });
		expect(retry.retried).toBe(true);
		engine.complete(a2.id, "completed");
		engine.complete(b1.id, "completed");
		expect(h.dispatched.some((entry) => entry.model === "active" && entry.retries === 1)).toBe(true);
	});

});
