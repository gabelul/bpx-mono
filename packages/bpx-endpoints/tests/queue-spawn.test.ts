import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SchedulerRuntime } from "../src/scheduler/client.js";
import { DEFAULT_QUEUE_POLICY } from "../src/scheduler/protocol.js";
import { getSchedulerPaths } from "../src/scheduler/state.js";

describe("scheduler spawn prerequisites", () => {
	it("fails fast with an actionable error when BPX_SCHEDULER_NODE is not executable", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-spawn-preflight-"));
		const paths = getSchedulerPaths(agentDir);
		const previous = process.env.BPX_SCHEDULER_NODE;
		process.env.BPX_SCHEDULER_NODE = join(agentDir, "definitely-not-node");
		const started = Date.now();
		try {
			const runtime = new SchedulerRuntime({
				paths,
				routes: [
					{
						profileId: "p1",
						upstreamBaseUrl: "http://127.0.0.1:9/v1",
						endpointApi: "openai-completions",
						policy: DEFAULT_QUEUE_POLICY,
					},
				],
			});
			await expect(runtime.ensureReady()).rejects.toThrow(/BPX_SCHEDULER_NODE/);
			expect(Date.now() - started).toBeLessThan(5000);
			expect(existsSync(paths.spawnLock)).toBe(false);
			expect(existsSync(paths.state)).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.BPX_SCHEDULER_NODE;
			else process.env.BPX_SCHEDULER_NODE = previous;
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 10_000);
});
