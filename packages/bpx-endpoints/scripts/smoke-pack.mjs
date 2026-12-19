// Smoke-test the packed tarball: extract it like an install, verify the
// coordinator bin target, run the CLI, and idle-start the packaged daemon.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "bpx-packed-smoke-"));
const cleanup = () => rmSync(work, { recursive: true, force: true });
try {
	const tgz = execFileSync("npm", ["pack", "--pack-destination", work], { cwd: packageRoot, encoding: "utf8" })
		.trim()
		.split(/\r?\n/)
		.pop();
	if (!tgz) throw new Error("npm pack produced no tarball name");
	const installRoot = join(work, "node_modules", "@booplex", "bpx-endpoints");
	mkdirSync(installRoot, { recursive: true });
	execFileSync("tar", ["-xzf", join(work, tgz), "-C", installRoot, "--strip-components=1"], { stdio: "inherit" });

	const pkg = JSON.parse(readFileSync(join(installRoot, "package.json"), "utf8"));
	const binTarget = typeof pkg.bin === "object" ? pkg.bin["bpx-coordinator"] : pkg.bin;
	if (!binTarget) throw new Error("packed package is missing the bpx-coordinator bin entry");
	const binPath = join(installRoot, binTarget);
	if (!existsSync(binPath)) throw new Error(`packed bin target missing: ${binTarget}`);
	const coordinatorScript = join(installRoot, "src/coordinator/coordinator.mjs");
	const daemonScript = join(installRoot, "src/scheduler/daemon.mjs");
	for (const path of [coordinatorScript, daemonScript]) {
		if (!existsSync(path)) throw new Error(`packed runtime bundle missing: ${path}`);
	}
	if (process.platform !== "win32") {
		if ((statSync(coordinatorScript).mode & 0o111) === 0) throw new Error("coordinator bundle is not executable after unpack");
		const binDir = join(work, "node_modules", ".bin");
		mkdirSync(binDir, { recursive: true });
		const link = join(binDir, "bpx-coordinator");
		symlinkSync(coordinatorScript, link);
		try {
			execFileSync(link, ["--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			throw new Error("bpx-coordinator --help exited 0 without a config");
		} catch (error) {
			const output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
			if (!/Usage: bpx-coordinator --config/.test(output)) throw new Error(`unexpected bpx-coordinator --help output: ${output}`);
		}
	} else {
		try {
			execFileSync(process.execPath, [coordinatorScript, "--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			throw new Error("bpx-coordinator --help exited 0 without a config");
		} catch (error) {
			const output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
			if (!/Usage: bpx-coordinator --config/.test(output)) throw new Error(`unexpected bpx-coordinator --help output: ${output}`);
		}
	}

	const runtimeDir = join(work, "daemon-runtime");
	mkdirSync(runtimeDir, { recursive: true });
	await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [daemonScript], {
			env: {
				...process.env,
				BPX_SCHEDULER_RUNTIME_DIR: runtimeDir,
				BPX_SCHEDULER_IDLE_MS: "700",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`packaged daemon did not exit after idle timeout; stderr=${stderr}`));
		}, 8000);
		child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			if (code !== 0) reject(new Error(`packaged daemon exited with ${code}; stderr=${stderr}`));
			else resolve();
		});
	});
	console.log("packed smoke test passed");
} finally {
	cleanup();
}
