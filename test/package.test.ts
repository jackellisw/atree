// Phase 4: what ships. The npm tarball, the plugin as `claude plugin install` lays it out, and
// SCHEMA.md. Nothing here starts a Claude session: the only claude calls are `claude plugin`
// management subcommands, run with no credentials and no route to anything but 127.0.0.1.
import { type ChildProcess, execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, test } from "vitest";
import { schemaMarkdown } from "../scripts/schema.ts";
import { ENV, freePort, git, health, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string; version: string };
const run = promisify(execFile);

describe("SCHEMA.md", () => {
  test("is the generator's output for src/schema.ts (run npm run schema when this fails)", () => {
    expect(readFileSync(join(ROOT, "SCHEMA.md"), "utf8")).toBe(schemaMarkdown());
  });
});

describe("the npm package", () => {
  test("npm pack ships only package.json, README.md, SCHEMA.md and dist", () => {
    // Older npm prints an array of packages; npm 12 prints an object keyed by package name.
    const packs = Object.values(
      JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, env: ENV, encoding: "utf8" })),
    ) as { files: { path: string }[] }[];
    expect(packs).toHaveLength(1);
    const files = packs[0]!.files.map((f) => f.path).sort();
    expect(files.filter((f) => !f.startsWith("dist/"))).toEqual(["README.md", "SCHEMA.md", "package.json"]);
    expect(files).toEqual(expect.arrayContaining(["dist/cli.js", "dist/web/index.html"]));
  });

  test("npx atree-cli from the packed tarball runs init, add, status and open in a fresh repo", async () => {
    const tgz = npmPack();
    const repo = tempRepo();
    const port = await freePort();
    const browser = stubBrowser();
    // A cache of its own, so npx installs atree-cli and its dependencies from scratch and the
    // user's ~/.npm is never read or written.
    const env = { ...ENV, npm_config_cache: tempDir(), npm_config_update_notifier: "false", ATREE_PORT: String(port), ...browser.env };
    const npx = async (...args: string[]) =>
      (await run("npx", ["--yes", "--package", tgz, "atree", ...args], { cwd: repo, env, encoding: "utf8" })).stdout;

    await npx("init", "Webhook delivery v1");
    await npx("add", "delivery-store", "--title", "Delivery store", "--mode", "build");
    expect(await npx("status")).toMatch(/delivery-store\s+Delivery store\s+queued\s+ready/);

    const url = `http://127.0.0.1:${port}/`;
    expect((await npx("open")).trim()).toBe(url);
    expect(browser.opened()).toBe(url);
    await expectViewer(port, repo);
  });
});

describe("the plugin bundle", () => {
  test("plugin/bin is a fresh build of src/cli.ts and the viewer (run npm run build:plugin when this fails)", async () => {
    const out = tempDir();
    await run(process.execPath, [join(ROOT, "scripts", "build-plugin.mjs"), out], { cwd: ROOT, env: ENV });
    expect(tree(join(ROOT, "plugin", "bin"))).toEqual(tree(out));
  });

  test("plugin.json carries the package version, so an install picks up each release", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, "plugin", ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest.version).toBe(pkg.version);
  });
});

const CLAUDE = claudeBinary();

describe.skipIf(CLAUDE === null)("the plugin as claude plugin install lays it out (needs claude)", () => {
  test("validates, installs from a git marketplace, and its hooks and bin/atree work with no atree on PATH", async () => {
    const claude = isolatedClaude(CLAUDE!);

    // This checkout's marketplace and plugin, as a git repo that claude clones over HTTP, the way
    // it clones github.com/<owner>/atree. Install then copies plugin/ into the cache.
    const source = tempRepo();
    for (const dir of [".claude-plugin", "plugin"]) cpSync(join(ROOT, dir), join(source, dir), { recursive: true });
    git(source, "add", "-A");
    git(source, "commit", "-q", "--no-verify", "-m", "atree");
    const served = tempDir();
    git(served, "clone", "-q", "--bare", source, join(served, "atree.git"));
    const server = await serveGit(served);

    expect(await claude("plugin", "validate", source)).toMatch(/Validation passed/);
    expect(await claude("plugin", "validate", join(source, "plugin"))).toMatch(/Validation passed/);
    await claude("plugin", "marketplace", "add", `http://127.0.0.1:${server.port}/atree.git`);
    await claude("plugin", "install", "atree@atree");

    const installed = JSON.parse(readFileSync(join(claude.configDir, "plugins", "installed_plugins.json"), "utf8"));
    const pluginRoot: string = installed.plugins["atree@atree"][0].installPath;
    expect(relative(join(claude.configDir, "plugins", "cache"), pluginRoot)).toBe(join("atree", "atree", pkg.version));

    const repo = tempRepo();
    const path = pathWithoutAtree();
    const atree = (...args: string[]) =>
      run(process.execPath, [join(pluginRoot, "bin", "atree"), ...args], { cwd: repo, env: { ...ENV, PATH: path } });
    await atree("init", "Feature");
    await atree("add", "piece", "--title", "Piece", "--mode", "build");

    // Each event's hook command from the installed hooks.json, run the way Claude Code runs a
    // shell-form hook: sh -c, CLAUDE_PLUGIN_ROOT exported, the payload on stdin.
    const hooks = (JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8")) as HooksFile).hooks;
    const status = () => (JSON.parse(readFileSync(join(repo, ".atree", "graph.json"), "utf8")).nodes[0] as { status: string }).status;
    const steps: [fixture: string, expected: string][] = [
      ["p-basic.UserPromptSubmit", "building"],
      ["tmux.Notification", "needs_you"],
      ["tmux.UserPromptSubmit", "building"],
      ["p-basic.Stop", "needs_you"],
    ];
    expect(status()).toBe("queued");
    for (const [name, expected] of steps) {
      const raw = fixture(name);
      const before = status();
      const r = await runHook(hookCommand(hooks, raw), { cwd: repo, path, pluginRoot }, { ...raw, cwd: worktreeDir(repo, "piece") });
      expect(r, name).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(status(), name).toBe(expected);
      expect(status(), name).not.toBe(before);
    }

    // The skills run bare `atree`: Claude Code puts the plugin's bin/ on the Bash tool's PATH.
    const port = await freePort();
    const browser = stubBrowser();
    const skillEnv = { ...ENV, PATH: `${join(pluginRoot, "bin")}${delimiter}${path}`, ATREE_PORT: String(port), ...browser.env };
    const opened = await run("sh", ["-c", "atree open"], { cwd: repo, env: skillEnv, encoding: "utf8" });
    expect(opened.stdout.trim()).toBe(`http://127.0.0.1:${port}/`);
    await expectViewer(port, repo);
  }, 120_000);
});

// ---- helpers ----

const stopAfterAll: (() => Promise<void>)[] = [];
afterAll(async () => {
  await Promise.all(stopAfterAll.map((stop) => stop()));
});

/** Packs this checkout as npm would publish it and returns the tarball's path. */
function npmPack(): string {
  const dest = tempDir();
  // dist/ is already built by test/global-setup.ts; --ignore-scripts skips the prepack rebuild.
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", dest], { cwd: ROOT, env: ENV, stdio: "ignore" });
  return join(dest, `${pkg.name}-${pkg.version}.tgz`);
}

/** /health answers for `repo`, the viewer and its fonts load, and then the server is stopped. */
async function expectViewer(port: number, repo: string): Promise<void> {
  const h = await health(port);
  expect(h).toMatchObject({ ok: true, root: repo });
  stopAfterAll.push(() => stopPid(h!.pid, port));
  const page = await fetch(`http://127.0.0.1:${port}/`);
  expect(page.status).toBe(200);
  const html = await page.text();
  const script = html.match(/src="\/?(assets\/[^"]+\.js)"/)?.[1];
  expect(script, html).toBeDefined();
  expect((await fetch(`http://127.0.0.1:${port}/${script}`)).status).toBe(200);
  await stopPid(h!.pid, port);
}

async function stopPid(pid: number, port: number): Promise<void> {
  try {
    process.kill(pid);
  } catch {
    return; // already gone
  }
  const deadline = Date.now() + 5000;
  while ((await health(port)) !== null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

/** A stand-in browser that records the url instead of opening a window. */
function stubBrowser(): { env: { BROWSER: string }; opened: () => string | null } {
  const dir = tempDir();
  const log = join(dir, "opened.txt");
  const script = join(dir, "browser.sh");
  writeFileSync(script, `#!/bin/sh\nprintf '%s' "$1" > '${log}'\n`);
  chmodSync(script, 0o755);
  return { env: { BROWSER: script }, opened: () => (existsSync(log) ? readFileSync(log, "utf8") : null) };
}

/** Each file under `dir` by relative path, with its sha256 and whether it is executable. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const file = join(d, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        const exec = (statSync(file).mode & 0o111) !== 0 ? " +x" : "";
        out[relative(dir, file)] = createHash("sha256").update(readFileSync(file)).digest("hex") + exec;
      }
    }
  };
  walk(dir);
  return out;
}

/**
 * The real claude executable, or null when there is none. mise's command wrapper resolves the
 * tool from the config under HOME, so it fails under the temp HOME; ask mise for the binary instead.
 */
function claudeBinary(): string | null {
  if (process.env.ATREE_TEST_CLAUDE) return process.env.ATREE_TEST_CLAUDE;
  for (const cmd of ["mise which claude", "command -v claude"]) {
    try {
      const found = execFileSync("sh", ["-c", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (found) return realpathSync(found);
    } catch {
      // try the next way
    }
  }
  return null;
}

type Claude = ((...args: string[]) => Promise<string>) & { configDir: string };

/**
 * Runs `claude` with a temp HOME and CLAUDE_CONFIG_DIR, so the user's ~/.claude is never read or
 * written. The environment is built from nothing: no credentials and no CLAUDE_* variables from a
 * parent session. Every proxy points at a closed port, so only 127.0.0.1 is reachable: a command
 * that tried to call a model would fail instead of spending tokens.
 */
function isolatedClaude(bin: string): Claude {
  const home = tempDir();
  const configDir = join(home, ".claude");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    CLAUDE_CONFIG_DIR: configDir,
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1",
    no_proxy: "127.0.0.1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const claude = async (...args: string[]) => {
    try {
      const r = await run(bin, args, { cwd: home, env, encoding: "utf8" });
      return r.stdout + r.stderr;
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(`claude ${args.join(" ")} failed:\n${e.stdout ?? ""}${e.stderr ?? ""}`);
    }
  };
  return Object.assign(claude, { configDir });
}

/**
 * Serves the bare repos under `root` over git's smart HTTP protocol (git http-backend as CGI).
 * claude clones marketplaces shallow, which the dumb HTTP protocol cannot do.
 */
async function serveGit(root: string): Promise<{ port: number }> {
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const cgi: ChildProcess = spawn("git", ["http-backend"], {
      env: {
        ...ENV,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      },
    });
    req.pipe(cgi.stdin!);
    const chunks: Buffer[] = [];
    cgi.stdout!.on("data", (c: Buffer) => chunks.push(c));
    cgi.on("close", () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf("\r\n\r\n");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of out.subarray(0, split).toString().split("\r\n")) {
        const [name = "", ...value] = line.split(": ");
        if (name.toLowerCase() === "status") status = Number.parseInt(value.join(": "), 10);
        else headers[name] = value.join(": ");
      }
      res.writeHead(status, headers);
      res.end(out.subarray(split + 4));
    });
  });
  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  stopAfterAll.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { port };
}

/**
 * PATH with every folder that holds an `atree` removed, plus a folder that holds only `node`,
 * so the hooks can run node and nothing can fall back to an installed atree.
 */
function pathWithoutAtree(): string {
  const nodeDir = tempDir();
  symlinkSync(process.execPath, join(nodeDir, "node"));
  const dirs = (process.env.PATH ?? "").split(delimiter).filter((d) => d !== "" && !existsSync(join(d, "atree")));
  const path = [nodeDir, ...dirs].join(delimiter);
  if (spawnSync("sh", ["-c", "command -v atree"], { env: { ...ENV, PATH: path } }).status === 0) {
    throw new Error("atree is still on PATH");
  }
  return path;
}

type HookPayload = { hook_event_name: string; notification_type?: string; [k: string]: unknown };
type HooksFile = { hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]> };

function fixture(prefix: string): HookPayload {
  const dir = fileURLToPath(new URL("./fixtures/hooks/", import.meta.url));
  const file = readdirSync(dir).find((f) => f.startsWith(`${prefix}.`));
  if (!file) throw new Error(`no fixture ${prefix}`);
  return JSON.parse(readFileSync(join(dir, file), "utf8"));
}

/** The command hooks.json runs for this payload, matching Notification types the way Claude Code does. */
function hookCommand(hooks: HooksFile["hooks"], raw: HookPayload): string {
  const entry = (hooks[raw.hook_event_name] ?? []).find(
    (e) => e.matcher === undefined || new RegExp(`^(${e.matcher})$`).test(raw.notification_type ?? ""),
  );
  const command = entry?.hooks[0]?.command;
  if (!command) throw new Error(`hooks.json runs nothing for ${raw.hook_event_name}`);
  return command;
}

async function runHook(
  command: string,
  opts: { cwd: string; path: string; pluginRoot: string },
  payload: HookPayload,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn("/bin/sh", ["-c", command], {
    cwd: opts.cwd,
    env: { ...ENV, PATH: opts.path, CLAUDE_PLUGIN_ROOT: opts.pluginRoot, CLAUDE_PROJECT_DIR: opts.cwd },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  child.stdin.end(JSON.stringify(payload));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, stdout, stderr };
}
