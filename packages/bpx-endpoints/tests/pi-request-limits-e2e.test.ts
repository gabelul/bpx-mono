import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SchedulerRuntime, stopDaemonForTests } from "../src/scheduler/client.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "..");
const extensionEntry = join(packageDir, "index.ts");

function findPiCliWithBoundaryDrafts(): string | undefined {
  const candidates = [
    process.env.BPX_PI_CLI,
    join(homedir(), ".pi", "agent", "install", "releases", "1.10.0", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
    join(packageDir, "..", "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
  ].filter((value): value is string => Boolean(value));
  for (const cli of candidates) {
    if (!existsSync(cli)) continue;
    try {
      const pkg = JSON.parse(readFileSync(join(dirname(cli), "..", "package.json"), "utf8")) as { version?: string };
      const [major = "0", minor = "0"] = (pkg.version ?? "0.0.0").split(".");
      if (Number(major) > 1 || (Number(major) === 1 && Number(minor) >= 10)) return cli;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

const piCli = findPiCliWithBoundaryDrafts();
const cleanupDirs: string[] = [];

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await stopDaemonForTests(getSchedulerPaths(join(dir, ".pi", "agent"))).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

function chunk(delta: Record<string, unknown>, finish: string | null = null): Record<string, unknown> {
  return {
    id: "chatcmpl-e2e",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function sse(events: Array<Record<string, unknown>>): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

interface CapturedRequest {
  bodyLength: number;
  isSummary: boolean;
  hasImage: boolean;
  hasSummaryMarker: boolean;
}

async function startMock(
  onMainRequest: (mainIndex: number, res: ServerResponse, markerPath: string) => void,
  markerPath: string,
): Promise<{
  baseUrl: string;
  requests: CapturedRequest[];
  mainCount: () => number;
  summaryCount: () => number;
  peakConcurrency: number;
  hardLimitViolations: number;
  close: () => Promise<void>;
}> {
  let active = 0;
  let peakConcurrency = 0;
  let hardLimitViolations = 0;
  let mainCount = 0;
  let summaryCount = 0;
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    active += 1;
    peakConcurrency = Math.max(peakConcurrency, active);
    if (active > 1) hardLimitViolations += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
    };
    res.once("finish", release);
    res.once("close", release);
    const chunks: Buffer[] = [];
    req.on("data", (part: Buffer | string) => chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part)));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const text = body.toString("utf8");
      const isSummary = text.includes("context summarization assistant") || text.includes("<conversation>");
      requests.push({
        bodyLength: body.length,
        isSummary,
        hasImage: text.includes("data:image/png;base64,"),
        hasSummaryMarker: text.includes("MOCK SUMMARY"),
      });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (isSummary) {
        summaryCount += 1;
        res.write(sse([chunk({ role: "assistant", content: "MOCK SUMMARY: early work compressed." }), chunk({}, "stop")]));
        res.end("data: [DONE]\n\n");
        return;
      }
      mainCount += 1;
      onMainRequest(mainCount, res, markerPath);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    mainCount: () => mainCount,
    summaryCount: () => summaryCount,
    get peakConcurrency() {
      return peakConcurrency;
    },
    get hardLimitViolations() {
      return hardLimitViolations;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function writeSessionFixture(sessionFile: string, dir: string): void {
  const timestamp = new Date().toISOString();
  const now = Date.now();
  const entries: Array<Record<string, unknown>> = [];
  let parentId: string | null = null;
  let nextId = 1;
  const add = (entry: Record<string, unknown>) => {
    const full = { ...entry, id: `e${nextId++}`, parentId, timestamp };
    parentId = full.id;
    entries.push(full);
  };
  const user = (text: string, imageData?: string) => ({
    role: "user",
    content: [
      { type: "text", text },
      ...(imageData ? [{ type: "image", data: imageData, mimeType: "image/png" }] : []),
    ],
    timestamp: now,
  });
  const assistant = (text: string) => ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "mock",
    model: "test-model",
    usage: { input: 100, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    stopReason: "stop",
    timestamp: now,
  });
  add({ type: "model_change", provider: "mock", modelId: "test-model" });
  // Old history carries an inline image that must not survive compaction.
  add({ type: "message", message: user(`${"U".repeat(50_000)}`, `${"QUJDRA".repeat(8000)}`) });
  add({ type: "message", message: assistant("A".repeat(42_000)) });
  add({ type: "message", message: user("V".repeat(42_000)) });
  add({ type: "message", message: assistant("B".repeat(42_000)) });
  add({ type: "message", message: user("Current request: append a marker run and report back.") });
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "sess-rl-e2e", timestamp, cwd: dir }),
    ...entries.map((entry) => JSON.stringify(entry)),
  ];
  writeFileSync(sessionFile, `${lines.join("\n")}\n`);
}

describe("real Pi request-limit integration (Pi 1.10+ boundary compaction)", () => {
  it.skipIf(!piCli)(
    "compacts inline-image history through a queued concurrency-1 provider with one tool execution and bounded summaries",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "bpx-pi-request-limits-"));
      cleanupDirs.push(dir);
      const markerPath = join(dir, "marker.txt");
      writeFileSync(markerPath, "");
      const mock = await startMock((mainIndex, res, marker) => {
        if (mainIndex === 1) {
          const toolCall = {
            index: 0,
            id: "call_bash_1",
            type: "function",
            function: { name: "bash", arguments: JSON.stringify({ command: `printf 'run\\n' >> ${JSON.stringify(marker)}` }) },
          };
          res.write(sse([chunk({ role: "assistant", content: null, tool_calls: [toolCall] }), chunk({}, "tool_calls")]));
          res.end("data: [DONE]\n\n");
        } else {
          res.write(sse([chunk({ role: "assistant", content: "FINAL ANSWER OK" }), chunk({}, "stop")]));
          res.end("data: [DONE]\n\n");
        }
      }, markerPath);
      try {
        const agentDir = join(dir, ".pi", "agent");
        mkdirSync(join(agentDir, "bpx-endpoints"), { recursive: true });
        const profile = {
          id: "mock",
          enabled: true,
          name: "Mock",
          api: "openai-completions",
          baseUrl: mock.baseUrl,
          apiKey: "sk-test",
          discovery: { mode: "manual", modelsPath: "/models", modelIds: ["test-model"] },
          modelPolicy: { mode: "includeAll", exclude: [] },
          queue: { enabled: true, maxConcurrent: 1, maxQueueSize: 8, queueTimeoutMs: 30_000, strategy: "fifo", retryOnBusy: true, maxRetries: 0, retryDelayMs: 50 },
          requestLimits: { enabled: true, maxBodyBytes: 300_000, warningPercent: 40, autoCompactPercent: 50, targetPercent: 25, maxCompactionAttempts: 2, showNotifications: false },
        };
        writeFileSync(join(agentDir, "bpx-endpoints.json"), JSON.stringify({ version: 1, settings: { schedulerIdleTimeoutMs: 30_000 }, profiles: { mock: profile } }, null, 2));
        writeFileSync(
          join(agentDir, "bpx-endpoints", "models.generated.json"),
          JSON.stringify({
            providers: {
              mock: {
                name: "Mock",
                baseUrl: mock.baseUrl,
                apiKey: "sk-test",
                api: "openai-completions",
                models: [{
                  id: "test-model",
                  name: "test-model",
                  api: "openai-completions",
                  reasoning: false,
                  input: ["text", "image"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 1_000_000,
                  maxTokens: 4096,
                }],
              },
            },
          }, null, 2),
        );
        writeFileSync(join(agentDir, "bpx-endpoints", "models.custom.json"), JSON.stringify({ providers: {} }));
        const sessionFile = join(dir, "session.jsonl");
        writeSessionFixture(sessionFile, dir);

        const child = spawn(
          process.execPath,
          [
            piCli!,
            "-p",
            "Continue.",
            "--provider",
            "mock",
            "--model",
            "test-model",
            "--session",
            sessionFile,
            "--tools",
            "bash",
            "--no-skills",
            "--no-prompt-templates",
            "--no-context-files",
            "-e",
            extensionEntry,
          ],
          {
            cwd: dir,
            env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions") },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (part: Buffer) => (stdout += part.toString()));
        child.stderr.on("data", (part: Buffer) => (stderr += part.toString()));
        const timeout = setTimeout(() => child.kill("SIGKILL"), 40_000);
        const code = await new Promise<number | null>((resolve) => child.once("close", (value) => resolve(value)));
        clearTimeout(timeout);
        expect(code, `stdout:${stdout}\nstderr:${stderr}`).toBe(0);
        expect(stdout).toContain("FINAL ANSWER OK");
        expect(mock.mainCount()).toBeGreaterThanOrEqual(2);
        expect(mock.summaryCount()).toBeGreaterThanOrEqual(2);
        expect(mock.peakConcurrency).toBe(1);
        expect(mock.hardLimitViolations).toBe(0);
        expect(readFileSync(markerPath, "utf8").split("\n").filter(Boolean)).toEqual(["run"]);
        const mainRequests = mock.requests.filter((request) => !request.isSummary);
        const summaryRequests = mock.requests.filter((request) => request.isSummary);
        expect(mainRequests[0]?.hasImage).toBe(true);
        expect(mainRequests.at(-1)?.hasImage).toBe(false);
        expect(mainRequests.at(-1)?.hasSummaryMarker).toBe(true);
        for (const request of mock.requests) expect(request.bodyLength).toBeLessThanOrEqual(300_000);
        expect(summaryRequests.length).toBeGreaterThanOrEqual(2);
        // Queue state shows completed requests and no overflowed slots.
        const runtime = new SchedulerRuntime({
          paths: getSchedulerPaths(agentDir),
          routes: [{
            profileId: "mock",
            endpointApi: "openai-completions",
            upstreamBaseUrl: mock.baseUrl,
            policy: { maxConcurrent: 1, maxQueueSize: 8, queueTimeoutMs: 30_000, strategy: "fifo", retryOnBusy: true, maxRetries: 0, retryDelayMs: 50 },
          }],
        });
        const status = await runtime.getStatus();
        expect(status?.groups[0]?.stats.completed).toBeGreaterThanOrEqual(4);
      } finally {
        await mock.close();
      }
    },
    60_000,
  );
});
