import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SchedulerRuntime, stopDaemonForTests } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";
import { startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "..");
const extensionEntry = join(packageDir, "index.ts");
const pluginRoot = join(homedir(), ".pi/agent/npm/node_modules/@gotgenes/pi-subagents");
const pluginEntry = join(pluginRoot, "src/index.ts");
const managedPi = process.env.BPX_PLUGIN_PI_BIN ?? join(homedir(), ".pi/agent/bin/pi");
const canRunPlugin = existsSync(pluginEntry) && existsSync(managedPi);

const dirs: string[] = [];
const mocks: MockUpstream[] = [];

afterEach(async () => {
	for (const mock of mocks.splice(0)) await mock.close().catch(() => undefined);
	for (const dir of dirs.splice(0)) {
		await stopDaemonForTests(getSchedulerPaths(dir)).catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

function sse(chunks: Array<{ delta: Record<string, unknown>; finish?: string }>): string[] {
	const out = chunks.map(({ delta, finish }) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-plugin",
			object: "chat.completion.chunk",
			created: 1,
			model: "test-model",
			choices: [{ index: 0, delta, finish_reason: finish ?? null }],
		})}\n\n`,
	);
	out.push("data: [DONE]\n\n");
	return out;
}

function textChunks(text: string): string[] {
	return sse([
		{ delta: { role: "assistant", content: text } },
		{ delta: {}, finish: "stop" },
	]);
}

function toolCallChunks(): string[] {
	return sse([
		{
			delta: {
				role: "assistant",
				tool_calls: [
					{
						index: 0,
						id: "call_plugin_queue_test",
						type: "function",
						function: { name: "plugin_queue_test", arguments: "{}" },
					},
				],
			},
		},
		{ delta: {}, finish: "tool_calls" },
	]);
}

function writeFixture(agentDir: string, upstreamBaseUrl: string): void {
	mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
	writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify({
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
				queue: {
					enabled: true,
					maxConcurrent: 1,
					maxQueueSize: 32,
					queueTimeoutMs: 45_000,
					strategy: "fifo",
					retryOnBusy: true,
					maxRetries: 0,
					retryDelayMs: 100,
				},
			},
		},
	}, null, 2));
	writeFileSync(join(agentDir, "bpx-endpoints", "models.generated.json"), JSON.stringify({
		providers: {
			mock: {
				name: "Mock",
				baseUrl: upstreamBaseUrl,
				apiKey: "sk-test-key",
				api: "openai-completions",
				models: [{
					id: "test-model",
					name: "test-model",
					api: "openai-completions",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 1024,
				}],
			},
		},
	}, null, 2));
	writeFileSync(join(agentDir, "bpx-endpoints", "models.custom.json"), JSON.stringify({ providers: {} }, null, 2));
	writeFileSync(join(agentDir, "plugin-fixture.ts"), `
import { Type } from "typebox";
export default function pluginFixture(pi: any) {
  pi.registerTool({
    name: "plugin_queue_test",
    label: "Plugin Queue Test",
    description: "Spawn three concurrent pi-subagents through the published service.",
    parameters: Type.Object({}),
    async execute() {
      const key = Symbol.for("@gotgenes/pi-subagents:service");
      const svc = (globalThis as any)[key];
      if (!svc) throw new Error("pi-subagents service was not published");
      const ids = ["CHILD_A", "CHILD_B", "CHILD_C"].map((tag: string) =>
        svc.spawn("general-purpose", "LEAF_" + tag, { foreground: true, maxTurns: 1 }),
      );
      await svc.waitForAll();
      return { content: [{ type: "text", text: "spawned:" + ids.join(",") }], details: {} };
    },
  });
}
`);
}


function runPi(agentDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(
			managedPi,
			[
				"-p",
				"Run the plugin_queue_test tool now.",
				"--provider",
				"mock",
				"--model",
				"test-model",
				"--no-session",
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--no-context-files",
				"--offline",
				"-e",
				extensionEntry,
				"-e",
				pluginEntry,
				"-e",
				join(agentDir, "plugin-fixture.ts"),
			],
			{
				cwd: agentDir,
				env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		child.once("close", (code) => resolve({ code, stdout, stderr }));
	});
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${label}`);
}

describe("real Pi plugin subagent dispatch", () => {
	it.skipIf(!canRunPlugin)("parent tool spawns three sibling pi-subagents sessions that contend for one endpoint slot", async () => {
		let releaseFirstChild: (() => void) | undefined;
		const childGate = new Promise<void>((resolve) => {
			releaseFirstChild = resolve;
		});
		let firstChildSeen = false;
		const upstream = await startMockUpstream({
			hardLimit: 1,
			handler: async (ctx) => {
				const body = ctx.bodyText;
				if (body.includes("spawned:")) {
					await ctx.streamChunks(textChunks("all done"), 70, { "content-type": "text/event-stream" });
					return;
				}
				if (body.includes("LEAF_")) {
					if (!firstChildSeen) {
						firstChildSeen = true;
						await childGate;
					}
					await ctx.streamChunks(textChunks("child ok"), 70, { "content-type": "text/event-stream" });
					return;
				}
				await ctx.streamChunks(toolCallChunks(), 70, { "content-type": "text/event-stream" });
			},
		});
		mocks.push(upstream);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-plugin-subagents-"));
		dirs.push(agentDir);
		writeFixture(agentDir, upstream.baseUrl);
		const runtime = new SchedulerRuntime({
			paths: getSchedulerPaths(agentDir),
			routes: [{
				profileId: "mock",
				endpointApi: "openai-completions",
				upstreamBaseUrl: upstream.baseUrl,
				policy: { maxConcurrent: 1, maxQueueSize: 32, queueTimeoutMs: 45_000, strategy: "fifo", retryOnBusy: true, maxRetries: 0, retryDelayMs: 100 },
			}],
		});
		const runPromise = runPi(agentDir);
		let waitError: unknown;
		let maxWaiting = 0;
		try {
			await waitFor(() => firstChildSeen, 30_000, "first subagent request at the mock upstream");
			await waitFor(async () => {
				const status = await runtime.getStatus();
				maxWaiting = Math.max(maxWaiting, status?.totals.waiting ?? 0);
				return (status?.totals.active ?? 0) >= 1 && (status?.totals.waiting ?? 0) >= 2;
			}, 20_000, "two sibling subagent requests queued behind the active child");
		} catch (error) {
			waitError = error;
		} finally {
			releaseFirstChild?.();
		}
		const result = await runPromise;
		if (waitError) throw waitError;
		expect(maxWaiting).toBeGreaterThanOrEqual(2);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain("all done");
		expect(upstream.stats.totalRequests).toBeGreaterThanOrEqual(5);
		expect(upstream.stats.peakConcurrency).toBe(1);
		expect(upstream.stats.hardLimitViolations).toBe(0);
		const allBodies = upstream.stats.requests.map((request) => request.bodyText).join("\n");
		for (const tag of ["LEAF_CHILD_A", "LEAF_CHILD_B", "LEAF_CHILD_C"]) expect(allBodies).toContain(tag);
		const status = await runtime.getStatus();
		expect(status?.groups[0]?.stats.completed).toBe(upstream.stats.totalRequests);
	}, 90_000);
});
