import { chmodSync, cpSync, existsSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";

const root = fileURLToPath(new URL("..", import.meta.url));
const outArg = process.argv[2];
if (!outArg) throw new Error("usage: node scripts/build-plugin.mjs <out>");
const out = resolve(outArg);
const web = join(root, "dist", "web");
if (!existsSync(join(web, "index.html"))) throw new Error("dist/web is missing; run npm run build:dist first");

rmSync(out, { recursive: true, force: true });
await build({
  config: false,
  entry: { atree: join(root, "src", "cli.ts") },
  outDir: out,
  format: ["esm"],
  target: "node22",
  platform: "node",
  noExternal: [/./],
  silent: true,
  // commander and proper-lockfile are CommonJS and call require(); an ES module has none.
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
renameSync(join(out, "atree.js"), join(out, "atree"));
chmodSync(join(out, "atree"), 0o755);
cpSync(web, join(out, "web"), { recursive: true });
