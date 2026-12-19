import { describe, expect, it } from "vitest";
import { parseManagedConfig } from "../src/config.js";
import { generateModelsConfig } from "../src/generator.js";
import {
	detectQueueGroupConflicts,
	effectiveEndpointQueueConfig,
	isQueueTransportSupported,
	normalizeQueueConfig,
	queueTransportDiagnostic,
	queueTransportMode,
	resolveEndpointQueueConfig,
} from "../src/queue-config.js";
import type { EndpointProfile, ManagedConfig } from "../src/types.js";

function profile(id: string, queue?: EndpointProfile["queue"], overrides: Partial<EndpointProfile> = {}): EndpointProfile {
	return {
		id,
		enabled: true,
		name: id,
		api: "openai-completions",
		baseUrl: "https://api.example.com/v1",
		apiKey: "sk-secret-should-never-be-a-group",
		discovery: { mode: "endpoint", modelsPath: "/models" },
		modelPolicy: { mode: "includeAll", exclude: [] },
		...(queue ? { queue } : {}),
		...overrides,
	};
}

describe("queue config normalization", () => {
	it("keeps profiles without queue settings untouched", () => {
		const parsed = parseManagedConfig({ version: 1, profiles: { p1: { id: "p1", name: "P1", api: "openai-completions", baseUrl: "https://x/v1" } } });
		expect(parsed.profiles.p1?.queue).toBeUndefined();
		expect(resolveEndpointQueueConfig(parsed.profiles.p1!)).toBeUndefined();
	});

	it("fills defaults when only enabled is set", () => {
		const parsed = parseManagedConfig({
			version: 1,
			profiles: { baudwell: { id: "baudwell", name: "Baudwell", api: "openai-completions", baseUrl: "https://x/v1", queue: { enabled: true } } },
		});
		const queue = parsed.profiles.baudwell?.queue;
		expect(queue).toEqual({
			enabled: true,
			maxConcurrent: 1,
			maxQueueSize: 64,
			queueTimeoutMs: 600_000,
			strategy: "fifo",
			retryOnBusy: true,
			maxRetries: 3,
			retryDelayMs: 5_000,
		});
		const resolved = resolveEndpointQueueConfig(parsed.profiles.baudwell!);
		expect(resolved?.concurrencyGroup).toBe("baudwell");
	});

	it("defaults the concurrency group to the endpoint id, never the API key", () => {
		const p = profile("baudwell", normalizeQueueConfig({ enabled: true }, "baudwell"));
		const effective = effectiveEndpointQueueConfig(p);
		expect(effective.concurrencyGroup).toBe("baudwell");
		expect(effective.concurrencyGroup).not.toContain("sk-secret");
		expect(JSON.stringify(effective)).not.toContain(p.apiKey!);
	});

	it("round-trips explicit settings through parseManagedConfig", () => {
		const parsed = parseManagedConfig({
			version: 1,
			settings: { schedulerIdleTimeoutMs: 600_000 },
			profiles: {
				"baudwell-main": {
					id: "baudwell-main",
					name: "Baudwell",
					api: "openai-completions",
					baseUrl: "https://x/v1",
					queue: {
						enabled: true,
						maxConcurrent: 2,
						maxQueueSize: 12,
						queueTimeoutMs: 30_000,
						strategy: "fifo",
						concurrencyGroup: "baudwell",
						retryOnBusy: false,
						maxRetries: 0,
						retryDelayMs: 250,
					},
				},
			},
		});
		expect(parsed.profiles["baudwell-main"]?.queue).toMatchObject({ maxConcurrent: 2, maxQueueSize: 12, queueTimeoutMs: 30_000, concurrencyGroup: "baudwell", retryOnBusy: false, maxRetries: 0, retryDelayMs: 250 });
		expect(parsed.settings?.schedulerIdleTimeoutMs).toBe(600_000);
	});

	it("rejects invalid queue values", () => {
		expect(() => normalizeQueueConfig({ enabled: true, maxConcurrent: 0 }, "p")).toThrow(/maxConcurrent/);
		expect(() => normalizeQueueConfig({ enabled: true, maxQueueSize: -1 }, "p")).toThrow(/maxQueueSize/);
		expect(() => normalizeQueueConfig({ enabled: true, queueTimeoutMs: 0 }, "p")).toThrow(/queueTimeoutMs/);
		expect(() => normalizeQueueConfig({ enabled: true, maxRetries: -1 }, "p")).toThrow(/maxRetries/);
		expect(() => normalizeQueueConfig({ enabled: true, retryDelayMs: -5 }, "p")).toThrow(/retryDelayMs/);
		expect(() => normalizeQueueConfig({ enabled: "yes" }, "p")).toThrow(/enabled/);
		expect(() => normalizeQueueConfig({ enabled: true, strategy: "lifo" }, "p")).toThrow(/use "fifo" or "round-robin"/);
		expect(normalizeQueueConfig({ enabled: true, strategy: "round-robin" }, "p")?.strategy).toBe("round-robin");
		expect(() => normalizeQueueConfig({ enabled: true, concurrencyGroup: "bad\nname" }, "p")).toThrow(/control characters/);
		expect(() => normalizeQueueConfig({ enabled: true, concurrencyGroup: "x".repeat(129) }, "p")).toThrow(/too long/);
	});

	it("treats a blank concurrency group as unset (endpoint id default)", () => {
		const queue = normalizeQueueConfig({ enabled: true, concurrencyGroup: "   " }, "p");
		expect(queue?.concurrencyGroup).toBeUndefined();
		expect(resolveEndpointQueueConfig(profile("p", queue))?.concurrencyGroup).toBe("p");
	});
});

describe("concurrency group conflicts", () => {
	it("detects conflicting settings on a shared group and computes conservative limits", () => {
		const a = profile("baudwell", normalizeQueueConfig({ enabled: true, maxConcurrent: 1, maxQueueSize: 64, maxRetries: 3, retryDelayMs: 5000, concurrencyGroup: "shared" }, "baudwell"));
		const b = profile("baudwell-alt", normalizeQueueConfig({ enabled: true, maxConcurrent: 4, maxQueueSize: 16, maxRetries: 1, retryDelayMs: 1000, retryOnBusy: false, concurrencyGroup: "shared" }, "baudwell-alt"));
		const conflicts = detectQueueGroupConflicts([a, b]);
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0]?.group).toBe("shared");
		expect(conflicts[0]?.profileIds).toEqual(["baudwell", "baudwell-alt"]);
		expect(conflicts[0]?.messages.join(" | ")).toMatch(/maxConcurrent differs/);
		expect(conflicts[0]?.effectivePolicy.maxConcurrent).toBe(1);
		expect(conflicts[0]?.effectivePolicy.maxQueueSize).toBe(16);
		expect(conflicts[0]?.effectivePolicy.maxRetries).toBe(1);
		expect(conflicts[0]?.effectivePolicy.retryOnBusy).toBe(false);
		expect(conflicts[0]?.effectivePolicy.retryDelayMs).toBe(5000);
	});

	it("does not flag matching shared group settings or independent groups", () => {
		const a = profile("a", normalizeQueueConfig({ enabled: true, concurrencyGroup: "shared" }, "a"));
		const b = profile("b", normalizeQueueConfig({ enabled: true, concurrencyGroup: "shared" }, "b"));
		const c = profile("c", normalizeQueueConfig({ enabled: true, concurrencyGroup: "other" }, "c"));
		expect(detectQueueGroupConflicts([a, b, c])).toEqual([]);
	});

	it("resolves mixed FIFO and round-robin strategies in one group to FIFO with a conflict", () => {
		const a = profile("a", normalizeQueueConfig({ enabled: true, strategy: "round-robin", concurrencyGroup: "shared" }, "a"));
		const b = profile("b", normalizeQueueConfig({ enabled: true, strategy: "fifo", concurrencyGroup: "shared" }, "b"));
		const conflicts = detectQueueGroupConflicts([a, b]);
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0]?.messages.join(" ")).toMatch(/strategy differs/);
		expect(conflicts[0]?.effectivePolicy.strategy).toBe("fifo");
		const matching = detectQueueGroupConflicts([
			profile("c", normalizeQueueConfig({ enabled: true, strategy: "round-robin", concurrencyGroup: "rr" }, "c")),
			profile("d", normalizeQueueConfig({ enabled: true, strategy: "round-robin", concurrencyGroup: "rr" }, "d")),
		]);
		expect(matching).toEqual([]);
	});

	it("ignores disabled profiles and disabled queues", () => {
		const a = profile("a", normalizeQueueConfig({ enabled: true, maxConcurrent: 1, concurrencyGroup: "shared" }, "a"));
		const b = profile("b", normalizeQueueConfig({ enabled: true, maxConcurrent: 4, concurrencyGroup: "shared" }, "b"), { enabled: false });
		const c = profile("c", normalizeQueueConfig({ enabled: false, maxConcurrent: 4, concurrencyGroup: "shared" }, "c"));
		expect(detectQueueGroupConflicts([a, b, c])).toEqual([]);
	});
});

describe("queue transport support", () => {
	it("supports the fetch-injectable inference transports", () => {
		for (const api of ["openai-completions", "openai-responses", "anthropic-messages", "azure-openai-responses"]) {
			expect(isQueueTransportSupported(api)).toBe(true);
			expect(queueTransportDiagnostic(api)).toBeUndefined();
		}
	});

	it("supports WebSocket and SDK transports through lease mode", () => {
		for (const api of ["openai-codex-responses", "bedrock-converse-stream"]) {
			expect(isQueueTransportSupported(api)).toBe(true);
			expect(queueTransportMode(api)).toBe("lease");
			expect(queueTransportDiagnostic(api)).toBeUndefined();
		}
		expect(queueTransportMode("openai-completions")).toBe("proxy");
		expect(isQueueTransportSupported("pi-messages")).toBe(false);
		expect(queueTransportDiagnostic("pi-messages")).toMatch(/not a verified/);
	});
});

describe("generator queue gates", () => {
	const runtime = { adapters: ["openai-completions", "openai-codex-responses"], builtInModels: [] };
	const cache = { profiles: { p: { models: { m1: { id: "m1", available: true, candidates: [] as never[] } } } } };

	it("keeps generated output unchanged when queueing is absent or disabled", () => {
		const base: ManagedConfig = { version: 1, profiles: { p: profile("p") } };
		const disabled: ManagedConfig = { version: 1, profiles: { p: profile("p", normalizeQueueConfig({ enabled: false, maxConcurrent: 4 }, "p")) } };
		const a = generateModelsConfig(base, cache, runtime);
		const b = generateModelsConfig(disabled, cache, runtime);
		expect(a.issues.filter((issue) => issue.code.startsWith("queue_"))).toEqual([]);
		expect(b.issues.filter((issue) => issue.code.startsWith("queue_"))).toEqual([]);
		expect(JSON.stringify(a.config)).toBe(JSON.stringify(b.config));
		expect(a.config.providers.p).not.toHaveProperty("streamSimple");
	});

	it("allows lease-mode transports and still blocks unsupported ones", () => {
		const leaseManaged: ManagedConfig = { version: 1, profiles: { p: profile("p", normalizeQueueConfig({ enabled: true }, "p"), { api: "openai-codex-responses" }) } };
		const generatedLease = generateModelsConfig(leaseManaged, cache, runtime);
		expect(generatedLease.config.providers.p).toBeDefined();
		expect(generatedLease.issues.some((issue) => issue.code === "queue_unsupported_transport")).toBe(false);

		const managed: ManagedConfig = { version: 1, profiles: { p: profile("p", normalizeQueueConfig({ enabled: true }, "p"), { api: "pi-messages" }) } };
		const generated = generateModelsConfig(managed, cache, runtime);
		expect(generated.config.providers.p).toBeUndefined();
		expect(generated.issues.some((issue) => issue.code === "queue_unsupported_transport" && issue.level === "error")).toBe(true);
	});
});
