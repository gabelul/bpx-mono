import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
await build({
	entryPoints: [join(root, "src/scheduler/daemon.ts")],
	outfile: join(root, "src/scheduler/daemon.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	banner: { js: "// Generated from src/scheduler/daemon.ts — rebuild with npm run build:daemon (esbuild). Do not edit by hand." },
});
