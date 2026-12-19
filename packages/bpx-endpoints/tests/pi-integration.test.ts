import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SchedulerRuntime, stopDaemonForTests } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import { startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "..");
const repoRoot = join(here, "..", "..", "..");
const piCli = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
const extensionEntry = join(packageDir, "index.ts");

const dirs: string[] = [];
const mocks: MockUpstream[] = [];

afterEach(async () => {
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

function openAiChunks(): string[] {
	const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-real-pi",
			object: "chat.completion.chunk",
			created: 1,
			model: "test-model",
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`;
	return [chunk({ role: "assistant", content: "Hi" }), chunk({}, "stop"), "data: [DONE]\n\n"];
}

function writeAgentFixture(agentDir: string, upstreamBaseUrl: string): void {
	mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
	const queue = {
		enabled: true,
		maxConcurrent: 1,
		maxQueueSize: 16,
		queueTimeoutMs: 30_000,
		strategy: "fifo",
		retryOnBusy: true,
		maxRetries: 0,
		retryDelayMs: 100,
	};
	writeFileSync(
		join(agentDir, "bpx-endpoints.json"),
		JSON.stringify(
			{
				version: 1,
				settings: { schedulerIdleTimeoutMs: 60_000 },
				profiles: {
					mock: {
						id: "mock",
						enabled: true,
						name: "Mock",
						api: "openai-completions",
						baseUrl: upstreamBaseUrl,
						apiKey: "sk-test-key",
						discovery: { mode: "manual", modelsPath: "/models", modelIds: ["test-model"] },
						modelPolicy: { mode: "includeAll", exclude: [] },
						queue,
					},
				},
			},
			null,
			2,
		),
	);
	writeFileSync(
		join(agentDir, "bpx-endpoints", "models.generated.json"),
		JSON.stringify(
			{
				providers: {
					mock: {
						name: "Mock",
						baseUrl: upstreamBaseUrl,
						apiKey: "sk-test-key",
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
					},
				},
			},
			null,
			2,
		),
	);
	writeFileSync(join(agentDir, "bpx-endpoints", "models.custom.json"), JSON.stringify({ providers: {} }, null, 2));
}

function runPi(agentDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			[
				piCli,
				"-p",
				"Say hi",
				"--provider",
				"mock",
				"--model",
				"test-model",
				"--no-session",
				"--no-tools",
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--no-context-files",
				"--offline",
				"-e",
				extensionEntry,
			],
			{
				cwd: agentDir,
				env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (code: number | null, extraError = "") => {
			if (settled) return;
			settled = true;
			resolve({ code, stdout, stderr: extraError ? `${stderr}\n${extraError}` : stderr });
		};
		child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		child.once("error", (error) => finish(null, error.message));
		child.once("close", (code) => finish(code));
	});
}

describe("real Pi process integration", () => {
	it.skipIf(!existsSync(piCli))("three independent Pi processes share one concurrency slot through the extension", async () => {
		const upstream = await startMockUpstream({
			hardLimit: 1,
			handler: async (ctx) => {
				await ctx.streamChunks(openAiChunks(), 90, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-pi-integration-"));
		dirs.push(agentDir);
		writeAgentFixture(agentDir, upstream.baseUrl);
		const results = await Promise.all([runPi(agentDir), runPi(agentDir), runPi(agentDir)]);
		for (const result of results) {
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout).toContain("Hi");
		}
		expect(upstream.stats.totalRequests).toBe(3);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
		const runtime = new SchedulerRuntime({
			paths: getSchedulerPaths(agentDir),
			routes: [
				{
					profileId: "mock",
					endpointApi: "openai-completions",
					upstreamBaseUrl: upstream.baseUrl,
					policy: { maxConcurrent: 1, maxQueueSize: 16, queueTimeoutMs: 30_000, strategy: "fifo", retryOnBusy: true, maxRetries: 0, retryDelayMs: 100 },
				},
			],
		});
		await runtime.ensureReady();
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.completed).toBe(3);
		expect(status?.groups[0]?.stats.upstream429 ?? 0).toBe(0);
	}, 60_000);
});
