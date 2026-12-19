import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Api, AssistantMessageEvent, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { normalizeQueueConfig } from "../src/queue-config.js";
import { attachQueueToProvider } from "../src/queue-runtime.js";
import { stopDaemonForTests } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import type { EndpointProfile, ProviderConfig } from "../src/types.js";
import { startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const dirs: string[] = [];
const mocks: MockUpstream[] = [];

afterEach(async () => {
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

const inheritanceSource = join(
	homedir(),
	".pi/agent/npm/node_modules/@gotgenes/pi-subagents/src/session/provider-inheritance.ts",
);
const hasPluginSource = existsSync(inheritanceSource);

type StreamSimple = (model: Model<Api>, context: never, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent>;

function sseChunks(): string[] {
	const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "test-model",
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`;
	return [chunk({ role: "assistant", content: "Hello" }), chunk({ content: " world" }), chunk({}, "stop"), "data: [DONE]\n\n"];
}

describe("queued provider inheritance", () => {
	it.skipIf(!hasPluginSource)("parent, child and grandchild via @gotgenes/pi-subagents provider inheritance share one slot", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "bpx-queue-subagent-"));
		dirs.push(workDir);
		const copiedInheritance = join(workDir, "provider-inheritance.ts");
		copyFileSync(inheritanceSource, copiedInheritance);
		const { inheritRegisteredProviders } = (await import(pathToFileURL(copiedInheritance).href)) as {
			inheritRegisteredProviders: (
				source: { getRegisteredProviderIds(): readonly string[]; getRegisteredNativeProvider(id: string): unknown; getRegisteredProviderConfig(id: string): unknown },
				target: { registerNative(provider: unknown): void; registerConfigured(id: string, config: unknown): void },
			) => void;
		};
		const upstream = await startMockUpstream({
			handler: async (ctx) => {
				await ctx.streamChunks(sseChunks(), 70, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const profile: EndpointProfile = {
			id: "baudwell",
			enabled: true,
			name: "baudwell",
			api: "openai-completions",
			baseUrl: upstream.baseUrl,
			apiKey: "unused",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: ["test-model"] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			queue: normalizeQueueConfig({ enabled: true, maxConcurrent: 1, maxQueueSize: 16, queueTimeoutMs: 10_000, retryOnBusy: true, maxRetries: 0, retryDelayMs: 50 }, "baudwell"),
		};
		const providerConfig: ProviderConfig = {
			name: "mock",
			baseUrl: upstream.baseUrl,
			apiKey: "unused",
			api: "openai-completions",
			models: [
				{
					id: "test-model",
					name: "test-model",
					api: "openai-completions",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 1024,
				},
			],
		};
		const attached = await attachQueueToProvider({
			providerId: "baudwell",
			profile,
			providerConfig,
			paths: getSchedulerPaths(workDir),
		});
		expect(attached.queued).toBe(true);
		const parentSource = {
			getRegisteredProviderIds: () => ["baudwell"],
			getRegisteredNativeProvider: () => undefined,
			getRegisteredProviderConfig: (id: string) => (id === "baudwell" ? attached.config : undefined),
		};
		const childMap = new Map<string, unknown>();
		const childRegistrar = {
			registerNative: (provider: unknown) => childMap.set("native", provider),
			registerConfigured: (id: string, config: unknown) => childMap.set(id, config),
		};
		inheritRegisteredProviders(parentSource, childRegistrar);
		const childConfig = childMap.get("baudwell") as ProviderConfig & { streamSimple?: StreamSimple };
		expect(childConfig).toBeTruthy();
		const grandchildMap = new Map<string, unknown>();
		const grandchildRegistrar = {
			registerNative: (provider: unknown) => grandchildMap.set("native", provider),
			registerConfigured: (id: string, config: unknown) => grandchildMap.set(id, config),
		};
		inheritRegisteredProviders(
			{
				getRegisteredProviderIds: () => [...childMap.keys()].filter((key) => key !== "native"),
				getRegisteredNativeProvider: () => childMap.get("native"),
				getRegisteredProviderConfig: (id: string) => childMap.get(id),
			},
			grandchildRegistrar,
		);
		const grandchildConfig = grandchildMap.get("baudwell") as ProviderConfig & { streamSimple?: StreamSimple };
		expect(grandchildConfig).toBeTruthy();
		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };
		const model = {
			id: "test-model",
			name: "test-model",
			api: "openai-completions",
			provider: "baudwell",
			baseUrl: upstream.baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		} as unknown as Model<Api>;
		const runStream = async (config: ProviderConfig & { streamSimple?: StreamSimple }) => {
			expect(config.streamSimple).toBeTypeOf("function");
			let text = "";
			for await (const event of config.streamSimple!(model, context as never, { apiKey: "sk-test-key" } as SimpleStreamOptions)) {
				if (event.type === "text_delta") text += event.delta;
				if (event.type === "error") throw new Error(event.error.errorMessage ?? "stream error");
			}
			return text;
		};
		const parentConfig = attached.config as ProviderConfig & { streamSimple?: StreamSimple };
		const texts = await Promise.all([
			runStream(parentConfig),
			runStream(childConfig),
			runStream(grandchildConfig),
		]);
		expect(texts).toEqual(["Hello world", "Hello world", "Hello world"]);
		expect(upstream.stats.totalRequests).toBe(3);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
	}, 20_000);
});
