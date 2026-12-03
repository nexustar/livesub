// The caption server and its translation worker as two self-contained files
// in dist-desktop/, which the app ships as dist/. With them the app needs no
// node_modules but quickasr, a binary that is located at run time.

import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outdir = join(ROOT, "dist-desktop");

rmSync(outdir, { recursive: true, force: true });
await build({
  absWorkingDir: ROOT,
  entryPoints: ["src/server.ts", "src/mt-worker.ts"],
  outdir,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // CommonJS dependencies require() Node's own modules, which an ES module
  // has no require for.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  // Optional native speedups of ws; not installed.
  external: ["bufferutil", "utf-8-validate"],
  logLevel: "info",
});
