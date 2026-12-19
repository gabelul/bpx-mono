import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { normalizeQueueConfig } from "../src/queue-config.js";
import { attachQueueToProvider } from "../src/queue-runtime.js";
import { stopDaemonForTests } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import type { EndpointProfile, ProviderConfig } from "../src/types.js";
import { deferred, startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const dirs: string[] = [];
const mocks: MockUpstream[] = [];

afterEach(async () => {
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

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

describe("real nested AgentSession queueing", () => {
	it("parent, child and grandchild sessions share one queued provider registration and concurrency slot", async () => {
		const upstream = await startMockUpstream({
			hardLimit: 1,
			handler: async (ctx) => {
				await ctx.streamChunks(sseChunks(), 120, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-queue-agent-sessions-"));
		dirs.push(agentDir);
		const profile: EndpointProfile = {
			id: "baudwell",
			enabled: true,
			name: "Baudwell",
			api: "openai-completions",
			baseUrl: upstream.baseUrl,
			apiKey: "unused",
			discovery: { mode: "manual", modelsPath: "/models", modelIds: ["test-model"] },
			modelPolicy: { mode: "includeAll", exclude: [] },
			queue: normalizeQueueConfig(
				{ enabled: true, maxConcurrent: 1, maxQueueSize: 16, queueTimeoutMs: 15_000, retryOnBusy: false, maxRetries: 0, retryDelayMs: 50 },
				"baudwell",
			),
		};
		const providerConfig: ProviderConfig = {
			name: "Baudwell",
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
			paths: getSchedulerPaths(agentDir),
		});
		expect(attached.queued).toBe(true);
		expect(attached.diagnostics.some((issue) => issue.level === "error")).toBe(false);

		const sessions = [];
		const allStarted = deferred<void>();
		let ready = 0;
		for (const name of ["parent", "child", "grandchild"]) {
			const cwd = mkdtempSync(join(tmpdir(), `bpx-${name}-`));
			dirs.push(cwd);
			const authStorage = AuthStorage.inMemory();
			const modelRegistry = ModelRegistry.inMemory(authStorage);
			// A child session gets its own registry but the same inherited queued
			// provider config, matching @gotgenes/pi-subagents provider inheritance.
			modelRegistry.registerProvider("baudwell", attached.config as never);
			const model = modelRegistry.find("baudwell", "test-model");
			expect(model).toBeTruthy();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				authStorage,
				modelRegistry,
				model,
				noTools: "all",
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory(),
			});
			sessions.push({ name, session });
			ready += 1;
			if (ready === 3) allStarted.resolve();
		}
		await allStarted.promise;
		// Start all three prompts in the same tick so an unserialized path would
		// immediately hit the mock hard limit of one.
		await Promise.all(sessions.map(({ session }) => session.prompt("Say hello")));
		for (const { session } of sessions) session.dispose();
		expect(upstream.stats.totalRequests).toBe(3);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
		for (const { name, session } of sessions) {
			const assistant = session.messages.filter((message) => message.role === "assistant");
			expect(assistant.length, name).toBeGreaterThan(0);
		}
	}, 30_000);
});
