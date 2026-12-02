import { chmodSync, cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";

/**
 * Builds the OpenCode plugin's generated files into <out>: server.js, the part the OpenCode service loads;
 * gui-experimental.cjs, the part OpenCode Desktop loads; and bin/, the self-contained CLI and the viewer. The skills
 * beside them are written by hand, so this leaves the rest of <out> alone.
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const outArg = process.argv[2];
if (!outArg) throw new Error("usage: node scripts/build-plugin.mjs <plugin-dir>");
const out = resolve(outArg);
const bin = join(out, "bin");
const web = join(root, "dist", "web");
if (!existsSync(join(web, "index.html"))) throw new Error("dist/web is missing; run npm run build:dist first");

rmSync(bin, { recursive: true, force: true });
rmSync(join(out, "server.js"), { force: true });
rmSync(join(out, "gui-experimental.cjs"), { force: true });
mkdirSync(out, { recursive: true });
await build({
  config: false,
  entry: { atree: join(root, "src", "cli.ts") },
  outDir: bin,
  format: ["esm"],
  target: "node22",
  platform: "node",
  noExternal: [/./],
  silent: true,
  // docs/lead.md, the lead session's rules, is built into the CLI as text.
  loader: { ".md": "text" },
  // commander and proper-lockfile are CommonJS and call require(); an ES module has none.
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
renameSync(join(bin, "atree.js"), join(bin, "atree"));
chmodSync(join(bin, "atree"), 0o755);
cpSync(web, join(bin, "web"), { recursive: true });
// OpenCode runs plugins in Bun. The plugin imports only Node built-ins, so it needs no bundled dependencies.
await build({
  config: false,
  entry: { server: join(root, "src", "plugin", "index.ts") },
  outDir: out,
  format: ["esm"],
  target: "node22",
  platform: "node",
  silent: true,
});
// OpenCode Desktop loads a plugin folder's gui-experimental.cjs: one CommonJS file whose default export has setup and main.
await build({
  config: false,
  entry: { "gui-experimental": join(root, "src", "gui.ts") },
  outDir: out,
  format: ["cjs"],
  outExtension: () => ({ js: ".cjs" }),
  target: "node22",
  platform: "neutral",
  silent: true,
});
