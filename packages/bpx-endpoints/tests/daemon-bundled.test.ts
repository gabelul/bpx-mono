import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stopDaemonForTests } from "../src/scheduler/client.js";
import { getLiveDaemonState, getSchedulerPaths } from "../src/scheduler/state.js";
import { sleep } from "./helpers/mock-upstream.js";

const here = dirname(fileURLToPath(import.meta.url));
const bundled = join(here, "..", "src", "scheduler", "daemon.mjs");

describe("bundled scheduler daemon", () => {
	it("executes as plain .mjs from inside node_modules without TypeScript stripping", async () => {
		expect(existsSync(bundled)).toBe(true);
		const agentDir = mkdtempSync(join(tmpdir(), "bpx-daemon-bundle-"));
		const paths = getSchedulerPaths(agentDir);
		const installedDir = join(agentDir, "node_modules", "@booplex", "bpx-endpoints", "dist");
		mkdirSync(installedDir, { recursive: true });
		const installedDaemon = join(installedDir, "daemon.mjs");
		copyFileSync(bundled, installedDaemon);
		const child = spawn(process.execPath, [installedDaemon], {
			env: { ...process.env, BPX_SCHEDULER_RUNTIME_DIR: paths.dir, BPX_SCHEDULER_IDLE_MS: "60000" },
			stdio: "ignore",
		});
		try {
			let live;
			const deadline = Date.now() + 8000;
			while (Date.now() < deadline) {
				live = await getLiveDaemonState(paths, 500);
				if (live) break;
				await sleep(50);
			}
			expect(live).toBeTruthy();
			expect(live?.pid).toBe(child.pid);
		} finally {
			await stopDaemonForTests(paths).catch(() => undefined);
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 20_000);
});
