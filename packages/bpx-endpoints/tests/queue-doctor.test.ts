import { describe, expect, it } from "vitest";
import { buildDoctorReport } from "../src/doctor.js";
import { endpointDraftFromProfile, newEndpointDraft, profileFromEndpointDraft } from "../src/endpoint-manager.js";
import { formatQueueStats, formatQueueStatus } from "../src/queue-commands.js";
import { normalizeQueueConfig } from "../src/queue-config.js";
import type { SchedulerStatus } from "../src/scheduler/protocol.js";
import type { DiscoveryCache, EndpointProfile, FileLoadResult, ManagedConfig, ModelsConfig } from "../src/types.js";

const emptyLoad = { missing: true } as FileLoadResult<ModelsConfig>;
const emptyCache = { missing: true } as FileLoadResult<DiscoveryCache>;

function profile(id: string, overrides: Partial<EndpointProfile> = {}): EndpointProfile {
	return {
		id,
		enabled: true,
		name: id,
		api: "openai-completions",
		baseUrl: "https://api.example.com/v1",
		discovery: { mode: "endpoint", modelsPath: "/models" },
		modelPolicy: { mode: "includeAll", exclude: [] },
		...overrides,
	};
}

function managed(profiles: EndpointProfile[]): FileLoadResult<ManagedConfig> {
	return {
		missing: false,
		value: {
			version: 1,
			settings: {},
			profiles: Object.fromEntries(profiles.map((item) => [item.id, item])),
		},
	};
}

function doctorFor(profiles: EndpointProfile[], extra: Partial<Parameters<typeof buildDoctorReport>[0]> = {}) {
	return buildDoctorReport({
		configDir: "/tmp/bpx",
		managed: managed(profiles),
		cache: emptyCache,
		generated: emptyLoad,
		custom: emptyLoad,
		runtimeAdapters: ["openai-completions", "openai-responses", "anthropic-messages", "openai-codex-responses"],
		...extra,
	});
}

describe("queue doctor diagnostics", () => {
	it("flags queueing on unsupported transports and allows lease transports", () => {
		const unsupported = doctorFor([profile("pm", { api: "pi-messages", queue: normalizeQueueConfig({ enabled: true }, "pm") })]);
		expect(unsupported.issues.some((issue) => issue.code === "queue_unsupported_transport" && issue.level === "error")).toBe(true);
		const lease = doctorFor([profile("codex", { api: "openai-codex-responses", queue: normalizeQueueConfig({ enabled: true }, "codex") })]);
		expect(lease.issues.some((issue) => issue.code === "queue_unsupported_transport")).toBe(false);
	});

	it("ignores wildcard routing fields and flags exact model api overrides", () => {
		const report = doctorFor([
			profile("queued", {
				queue: normalizeQueueConfig({ enabled: true }, "queued"),
				modelOverrides: { "*": { api: "pi-messages" }, exact: { api: "pi-messages" } },
			}),
		]);
		const unsupported = report.issues.filter((issue) => issue.code === "queue_unsupported_transport" && issue.level === "error");
		expect(unsupported).toHaveLength(1);
		expect(unsupported[0]?.message).toContain("model exact");
	});

	it("reports conflicting concurrency groups with conservative capacity", () => {
		const report = doctorFor([
			profile("baudwell", { queue: normalizeQueueConfig({ enabled: true, maxConcurrent: 1, concurrencyGroup: "main" }, "baudwell") }),
			profile("baudwell-alt", { queue: normalizeQueueConfig({ enabled: true, maxConcurrent: 4, concurrencyGroup: "main" }, "baudwell-alt") }),
		]);
		const conflict = report.issues.find((issue) => issue.code === "queue_group_conflict");
		expect(conflict).toBeDefined();
		expect(conflict?.message).toMatch(/maxConcurrent differs/);
		expect(conflict?.message).toMatch(/effective maxConcurrent=1/);
	});

	it("includes runtime registration diagnostics passed by the command layer", () => {
		const report = doctorFor([profile("baudwell", { queue: normalizeQueueConfig({ enabled: true }, "baudwell") })], {
			queueDiagnostics: [{ level: "warning", code: "queue_registration_bypassed", profileId: "baudwell", message: "Profile baudwell has queueing enabled but no queued provider is registered." }],
		});
		expect(report.issues.some((issue) => issue.code === "queue_registration_bypassed")).toBe(true);
	});
});

describe("queue status formatting", () => {
	const status: SchedulerStatus = {
		protocolVersion: 1,
		instanceId: "inst",
		pid: 4242,
		startedAt: Date.now() - 5000,
		uptimeMs: 5000,
		idleTimeoutMs: 300_000,
		totals: { groups: 1, active: 1, waiting: 1 },
		groups: [
			{
				id: "baudwell-main",
				profileIds: ["baudwell"],
				routes: ["r_1"],
				policy: { maxConcurrent: 1, maxQueueSize: 64, queueTimeoutMs: 600_000, strategy: "fifo", retryOnBusy: true, maxRetries: 3, retryDelayMs: 5000 },
				conflicts: [],
				activeCount: 1,
				waitingCount: 1,
				paused: false,
				cooldownRemainingMs: 0,
				stats: { completed: 4, failed: 0, canceled: 1, timedOut: 0, upstream429: 2, retried: 1, avgWaitMs: 120, p95WaitMs: 340, waitSamples: 5 },
				active: [
					{ id: "req_active", routeId: "r_1", profileId: "baudwell", groupId: "baudwell-main", model: "deepseek-v4", clientPid: 1234, sessionId: "sess-1", project: "bpx-mono", retries: 0, enqueuedAt: Date.now() - 3000, dispatchAt: Date.now() - 1000, ageMs: 3000, waitMs: 200 },
				],
				waiting: [
					{ id: "req_wait", routeId: "r_1", profileId: "baudwell", groupId: "baudwell-main", model: "deepseek-v4", clientPid: 5678, sessionId: "sess-2", project: "other-project", retries: 1, enqueuedAt: Date.now() - 500, ageMs: 500, waitMs: 500, queuePosition: 1 },
				],
			},
		],
	};

	it("renders groups, active/waiting details, wait stats and metadata without secrets", () => {
		const text = formatQueueStatus(status, undefined, 300_000);
		expect(text).toContain("baudwell-main");
		expect(text).toContain("active 1/1");
		expect(text).toContain("waiting 1/64");
		expect(text).toContain("req_active");
		expect(text).toContain("req_wait");
		expect(text).toContain("model=deepseek-v4");
		expect(text).toContain("pid=1234");
		expect(text).toContain("session=sess-1");
		expect(text).toContain("project=bpx-mono");
		expect(text).toContain("retries=1");
		expect(text).toContain("avgWait=120ms");
		expect(text).toContain("p95=340ms");
		expect(text).toContain("upstream429=2");
	});

	it("explains when the scheduler is not running and shows configured profiles", () => {
		const config: ManagedConfig = {
			version: 1,
			profiles: { baudwell: profile("baudwell", { queue: normalizeQueueConfig({ enabled: true, maxConcurrent: 1, concurrencyGroup: "baudwell-main" }, "baudwell") }) },
		};
		const text = formatQueueStatus(undefined, config, 300_000);
		expect(text).toContain("not running");
		expect(text).toContain("baudwell: maxConcurrent=1");
		expect(text).toContain("group=baudwell-main");
		expect(formatQueueStats(undefined)).toContain("not running");
		expect(formatQueueStats(status)).toContain("completed=4");
	});
});

describe("endpoint editor queue draft", () => {
	it("round-trips queue settings through the draft", () => {
		const original = profile("baudwell", { queue: normalizeQueueConfig({ enabled: true, maxConcurrent: 1, maxQueueSize: 12, queueTimeoutMs: 45_000, concurrencyGroup: "baudwell-main", retryOnBusy: false, maxRetries: 2, retryDelayMs: 750 }, "baudwell") });
		const draft = endpointDraftFromProfile(original);
		expect(draft.queueConfigured).toBe(true);
		expect(draft.queueEnabled).toBe(true);
		expect(draft.queueConcurrencyGroup).toBe("baudwell-main");
		const roundTripped = profileFromEndpointDraft(draft);
		expect(roundTripped.queue).toMatchObject({ enabled: true, maxConcurrent: 1, maxQueueSize: 12, queueTimeoutMs: 45_000, concurrencyGroup: "baudwell-main", retryOnBusy: false, maxRetries: 2, retryDelayMs: 750 });
	});

	it("does not add queue settings to a profile that never configured them", () => {
		const original = profile("legacy");
		const draft = endpointDraftFromProfile(original);
		expect(draft.queueConfigured).toBe(false);
		const roundTripped = profileFromEndpointDraft(draft);
		expect(roundTripped.queue).toBeUndefined();
		const fresh = newEndpointDraft({ version: 1, profiles: {} });
		expect(fresh.queueEnabled).toBe(false);
		expect(fresh.queueMaxConcurrent).toBe("1");
		expect(fresh.queueTimeoutMs).toBe("600000");
		expect(profileFromEndpointDraft({ ...fresh, name: "New", api: "openai-completions" }).queue).toBeUndefined();
	});

	it("rejects invalid queue values from the editor draft", () => {
		const draft = endpointDraftFromProfile(profile("bad", { queue: normalizeQueueConfig({ enabled: true }, "bad") }));
		draft.queueMaxConcurrent = "0";
		expect(() => profileFromEndpointDraft(draft)).toThrow(/maxConcurrent/);
	});
});
