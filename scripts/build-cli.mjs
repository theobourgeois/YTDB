import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

// The CLI reuses the bridge's server modules outside Next, where `server-only` has no meaning.
const stubs = await mkdtemp(join(tmpdir(), "ytdb-cli-"));
try {
  await writeFile(join(stubs, "server-only.js"), "");
  await build({
    entryPoints: ["src/cli/main.ts"],
    outfile: "dist/cli.mjs",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    packages: "external",
    alias: { "server-only": join(stubs, "server-only.js"), "@": "./src" },
    logLevel: "warning",
  });
} finally {
  await rm(stubs, { recursive: true, force: true });
}
