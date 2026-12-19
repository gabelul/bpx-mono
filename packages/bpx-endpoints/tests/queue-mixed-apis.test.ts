import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { normalizeQueueConfig } from "../src/queue-config.js";
import { generateModelsConfig } from "../src/generator.js";
import { expandQueuedProviderRegistrations, derivedProviderId } from "../src/provider-registrations.js";
import { attachQueueToProvider } from "../src/queue-runtime.js";
import { registerGeneratedProviders } from "../src/command.js";
import { stopDaemonForTests } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import type { EndpointProfile, ManagedConfig, ModelsConfig, ProviderConfig } from "../src/types.js";
import { startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const dirs: string[] = [];
const mocks: MockUpstream[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

function profile(id: string, api: string, baseUrl: string): EndpointProfile {
	return {
		id,
		enabled: true,
		name: id,
		api,
		baseUrl,
		apiKey: "unused",
		discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m1", "m2"] },
		modelPolicy: { mode: "includeAll", exclude: [] },
		queue: normalizeQueueConfig({ enabled: true, maxConcurrent: 1, maxQueueSize: 16, queueTimeoutMs: 10_000, retryOnBusy: false, maxRetries: 0, retryDelayMs: 50 }, id),
	};
}

function model(id: string, api: string) {
	return {
		id,
		name: id,
		api,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
}

describe("mixed-API queued profiles", () => {
	it("expands a logical profile into one physical provider per API and shares the logical profile", () => {
		const logical = profile("p", "openai-completions", "https://api.example.com/v1");
		const managed: ManagedConfig = { version: 1, profiles: { p: logical, other: { ...profile("other", "openai-completions", "https://other.example.com/v1"), queue: undefined } } };
		const effective: ModelsConfig = {
			providers: {
				p: {
					name: "P",
					api: "openai-completions",
					baseUrl: "https://api.example.com/v1",
					apiKey: "unused",
					models: [model("m1", "openai-completions"), model("m2", "openai-responses"), model("m3", "openai-responses")],
				},
				other: { name: "Other", api: "openai-completions", baseUrl: "https://other.example.com/v1", models: [] },
			},
		};
		const expanded = expandQueuedProviderRegistrations(effective, managed);
		expect(expanded.issues).toEqual([]);
		const pRegs = expanded.registrations.filter((registration) => registration.logicalProfileId === "p");
		expect(pRegs.map((registration) => registration.providerId).sort()).toEqual(["p", derivedProviderId("p", "openai-responses")]);
		expect(pRegs.find((registration) => registration.providerId === "p")?.api).toBe("openai-completions");
		const derived = pRegs.find((registration) => registration.providerId !== "p")!;
		expect(derived.api).toBe("openai-responses");
		expect(derived.providerConfig.api).toBe("openai-responses");
		expect(derived.providerConfig.models?.map((item) => item.id)).toEqual(["m2", "m3"]);
		expect(derived.providerConfig.name).toContain("openai-responses");
		expect(derived.profile).toBe(logical);
		expect(expanded.registrations.find((registration) => registration.providerId === "other")?.providerConfig).toBe(effective.providers.other);
	});

	it("reports a collision instead of overwriting an existing provider id", () => {
		const managed: ManagedConfig = { version: 1, profiles: { p: profile("p", "openai-completions", "https://api.example.com/v1") } };
		const effective: ModelsConfig = {
			providers: {
				p: { api: "openai-completions", baseUrl: "https://api.example.com/v1", models: [model("m1", "openai-completions"), model("m2", "openai-responses")] },
				[derivedProviderId("p", "openai-responses")]: { api: "openai-responses", baseUrl: "https://other.example.com/v1", models: [] },
			},
		};
		const expanded = expandQueuedProviderRegistrations(effective, managed);
		expect(expanded.issues).toEqual(expect.arrayContaining([expect.objectContaining({ level: "error", code: "queue_provider_id_collision", profileId: "p" })]));
		expect(expanded.registrations.some((registration) => registration.logicalProfileId === "p")).toBe(false);
	});

	it("generator allows supported mixed APIs and blocks an unsupported per-model API", () => {
		const managed: ManagedConfig = {
			version: 1,
			profiles: {
				p: {
					...profile("p", "openai-completions", "https://api.example.com/v1"),
					modelOverrides: { m2: { api: "openai-responses" } },
				},
			},
		};
		const cache = {
			profiles: {
				p: {
					models: {
						m1: { id: "m1", available: true, candidates: [] as never[] },
						m2: { id: "m2", available: true, candidates: [] as never[] },
					},
				},
			},
		};
		const runtime = { adapters: ["openai-completions", "openai-responses", "pi-messages"], builtInModels: [] };
		const generated = generateModelsConfig(managed, cache, runtime);
		expect(generated.issues.filter((issue) => issue.code.startsWith("queue_"))).toEqual([]);
		expect(generated.config.providers.p?.models?.map((item) => `${item.id}:${item.api}`)).toEqual(["m1:openai-completions", "m2:openai-responses"]);

		managed.profiles.p!.modelOverrides = { m2: { api: "pi-messages" } };
		const blocked = generateModelsConfig(managed, cache, runtime);
		expect(blocked.config.providers.p).toBeUndefined();
		expect(blocked.issues.some((issue) => issue.code === "queue_unsupported_transport" && issue.level === "error")).toBe(true);
	});

	it("registers physical providers in the real Pi ModelRegistry and serializes both APIs through one group", async () => {
		const upstream = await startMockUpstream({
			hardLimit: 1,
			handler: async (ctx) => {
				await new Promise((resolve) => setTimeout(resolve, 60));
				ctx.sendJson(500, { error: { message: "mock stop" } });
			},
		});
		mocks.push(upstream);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-queue-mixed-"));
		dirs.push(agentDir);
		const logical = profile("p", "openai-completions", `${upstream.baseUrl}`);
		const managed: ManagedConfig = { version: 1, profiles: { p: logical } };
		const effective: ModelsConfig = {
			providers: {
				p: {
					name: "P",
					api: "openai-completions",
					baseUrl: upstream.baseUrl,
					apiKey: "unused",
					models: [model("m1", "openai-completions"), model("m2", "openai-responses")],
				},
			},
		};
		const expanded = expandQueuedProviderRegistrations(effective, managed);
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		const attachedConfigs: Array<{ providerId: string; config: ProviderConfig & { streamSimple?: Function } }> = [];
		for (const registration of expanded.registrations) {
			const attached = await attachQueueToProvider({
				providerId: registration.providerId,
				profile: registration.profile,
				providerConfig: registration.providerConfig,
				paths: getSchedulerPaths(agentDir),
			});
			expect(attached.diagnostics.some((issue) => issue.level === "error")).toBe(false);
			registry.registerProvider(registration.providerId, attached.config as never);
			attachedConfigs.push({ providerId: registration.providerId, config: attached.config as never });
		}
		expect(registry.find("p", "m1")?.api).toBe("openai-completions");
		expect(registry.find(derivedProviderId("p", "openai-responses"), "m2")?.api).toBe("openai-responses");
		const context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };
		const runStream = async (entry: (typeof attachedConfigs)[number], modelId: string, api: string) => {
			const model = registry.find(entry.providerId, modelId)!;
			const stream = entry.config.streamSimple!(model, context, { apiKey: "sk-mixed" });
			try {
				for await (const _event of stream) {
					// mock returns 500; the slot still goes through the scheduler
				}
			} catch {
				// adapter may throw instead of emitting an error event
			}
			expect(api).toBeTruthy();
		};
		await Promise.all([
			runStream(attachedConfigs.find((entry) => entry.providerId === "p")!, "m1", "openai-completions"),
			runStream(attachedConfigs.find((entry) => entry.providerId !== "p")!, "m2", "openai-responses"),
		]);
		expect(upstream.stats.totalRequests).toBe(2);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
		expect(upstream.stats.requests.map((request) => request.url).sort()).toEqual(["/v1/chat/completions", "/v1/responses"]);
	}, 30_000);

	it("command startup registers derived providers and removes them after config cleanup", async () => {
		const upstream = await startMockUpstream({ handler: (ctx) => ctx.sendJson(200, { ok: true }) });
		mocks.push(upstream);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-queue-mixed-cmd-"));
		dirs.push(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
		const managed: ManagedConfig = { version: 1, profiles: { p: profile("p", "openai-completions", upstream.baseUrl) } };
		const generated: ModelsConfig = {
			providers: {
				p: {
					name: "P",
					api: "openai-completions",
					baseUrl: upstream.baseUrl,
					apiKey: "unused",
					models: [model("m1", "openai-completions"), model("m2", "openai-responses")],
				},
			},
		};
		writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify(managed));
		writeFileSync(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify(generated));
		const registered = new Map<string, unknown>();
		const fakePi = {
			registerProvider: (id: string, config: unknown) => registered.set(id, config),
			unregisterProvider: (id: string) => registered.delete(id),
		};
		const state1 = await registerGeneratedProviders(fakePi as never);
		expect(state1.issues.some((issue) => issue.level === "error")).toBe(false);
		expect([...registered.keys()].sort()).toEqual(["p", derivedProviderId("p", "openai-responses")]);
		writeFileSync(
			join(agentDir, "bpx-endpoints", "models.generated.json"),
			JSON.stringify({ providers: { p: { ...generated.providers.p, models: [model("m1", "openai-completions")] } } }),
		);
		const onlyPrimary = await registerGeneratedProviders(fakePi as never);
		expect(onlyPrimary.issues.some((issue) => issue.level === "error")).toBe(false);
		expect([...registered.keys()]).toEqual(["p"]);
	}, 20_000);
});
