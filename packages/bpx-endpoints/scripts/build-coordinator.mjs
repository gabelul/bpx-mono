import { build } from "esbuild";
import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "src/coordinator/coordinator.mjs");
await build({
	entryPoints: [join(root, "src/coordinator/server.ts")],
	outfile,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	banner: { js: "#!/usr/bin/env node\n// Generated from src/coordinator/server.ts — rebuild with npm run build:coordinator (esbuild). Do not edit by hand." },
});
try {
	chmodSync(outfile, 0o755);
} catch {
	// Windows uses the bin shim / node invocation instead of the mode bit.
}
