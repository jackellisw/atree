import { createRequire } from "node:module";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, test } from "vitest";
import { schemaMarkdown } from "../scripts/schema.ts";
import { ENV, freePort, git, health, readActivity, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string; version: string };
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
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
  test("plugin/server.js, gui-experimental.cjs and bin are a fresh build of src/plugin.ts, src/gui.ts, src/cli.ts and the viewer (run npm run build:plugin when this fails)", async () => {
    const out = tempDir();
    await run(process.execPath, [join(ROOT, "scripts", "build-plugin.mjs"), out], { cwd: ROOT, env: ENV });
    expect(readdirSync(out).sort()).toEqual(["bin", "gui-experimental.cjs", "server.js"]);
    expect(tree(join(ROOT, "plugin", "bin"))).toEqual(tree(join(out, "bin")));
    expect(hash(join(ROOT, "plugin", "server.js"))).toBe(hash(join(out, "server.js")));
    expect(hash(join(ROOT, "plugin", "gui-experimental.cjs"))).toBe(hash(join(out, "gui-experimental.cjs")));
  });

  test("plugin/gui-experimental.cjs requires nothing, and its default export has a window setup and a main setup, as OpenCode Desktop asks", () => {
    const text = readFileSync(join(ROOT, "plugin", "gui-experimental.cjs"), "utf8");
    expect(text).not.toMatch(/\brequire\(/);
    const mod = createRequire(import.meta.url)(join(ROOT, "plugin", "gui-experimental.cjs")) as { default: { setup: unknown; main: unknown } };
    expect(typeof mod.default.setup).toBe("function");
    expect(typeof mod.default.main).toBe("function");
  });

  test("the build leaves the hand-written skills beside it alone", async () => {
    const out = tempDir();
    cpSync(join(ROOT, "plugin", "skills"), join(out, "skills"), { recursive: true });
    await run(process.execPath, [join(ROOT, "scripts", "build-plugin.mjs"), out], { cwd: ROOT, env: ENV });
    expect(tree(join(out, "skills"))).toEqual(tree(join(ROOT, "plugin", "skills")));
  });

  test("plugin/server.js imports only Node built-ins, so OpenCode can load it with no dependencies installed", () => {
    const text = readFileSync(join(ROOT, "plugin", "server.js"), "utf8");
    const specifiers = [...text.matchAll(/^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|\brequire\(\s*["']([^"']+)["']\s*\)/gm)].map(
      (m) => m[1] ?? m[2] ?? m[3] ?? m[4]!,
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const spec of specifiers) expect(builtinModules, spec).toContain(spec.replace(/^node:/, ""));
  });

  test("plugin/server.js's default export is the atree plugin", async () => {
    const mod = await import(pathToFileURL(join(ROOT, "plugin", "server.js")).href);
    expect(mod.default.id).toBe("atree");
    expect(typeof mod.default.setup).toBe("function");
  });
});

/** A stand-in for the OpenCode plugin context: events the test sends, and a record of what the plugin registered. */
/**
 * `userSkills` are skills from the user's own folders. As in OpenCode, they join the registry only after the plugin's
 * setup, a moment later.
 */
function fakeContext(
  directory: string,
  sessions: Record<string, { parentID?: string; directory?: string }>,
  options?: Record<string, unknown>,
  userSkills: { id: string; content: string }[] = [],
) {
  const pending: unknown[] = [];
  let wake: (() => void) | null = null;
  const send = (e: unknown) => {
    pending.push(e);
    wake?.();
  };
  const hooks: ((e: { env: Record<string, string | undefined> }) => void)[] = [];
  type Skill = { id: string; name: string; description: string; path: string; content: string; autoinvoke?: boolean };
  const skills: Skill[] = [];
  setTimeout(() => {
    for (const u of userSkills) skills.push({ name: u.id, description: "", path: `/skills/${u.id}/SKILL.md`, ...u });
  }, 50);
  const editor = {
    add: (s: Skill) => void skills.push(s),
    list: () => skills,
    update: (id: string, fn: (s: Skill) => void) => {
      const found = skills.find((s) => s.id === id);
      if (found) fn(found);
    },
  };
  type Invocation = { sessionID: string; prompt: { text: string; skills?: { id: string }[] }; delivery: "steer" | "queue" };
  const commands: { name: string; description: string; execute(i: Invocation): Promise<void> }[] = [];
  const synthetic: { sessionID: string; text: string; description?: string; resume?: boolean }[] = [];
  const prompts: Record<string, unknown>[] = [];
  type RpcHandlers = Record<string, (input: Record<string, unknown>) => Promise<unknown>>;
  const rpc: { id?: string; handlers?: RpcHandlers; emitted: { name: string; data: unknown }[] } = { emitted: [] };
  const stored = new Map<string, unknown>();
  const ctx = {
    location: { directory },
    options,
    event: {
      subscribe({ signal }: { signal: AbortSignal }) {
        return (async function* () {
          while (!signal.aborted) {
            if (pending.length === 0) await new Promise<void>((r) => ((wake = r), signal.addEventListener("abort", () => r(), { once: true })));
            while (pending.length > 0) yield pending.shift();
          }
        })();
      },
    },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        const s = sessions[sessionID];
        if (!s) throw new Error(`no session ${sessionID}`);
        return { id: sessionID, ...(s.parentID ? { parentID: s.parentID } : {}), location: { directory: s.directory ?? directory } };
      },
      async synthetic(i: { sessionID: string; text: string; description?: string; resume?: boolean }) {
        synthetic.push(i);
      },
      async prompt(i: Record<string, unknown>) {
        prompts.push(i);
      },
    },
    shell: { hook: async (_name: string, fn: (e: { env: Record<string, string | undefined> }) => void) => void hooks.push(fn) },
    skill: {
      transform: async (fn: (e: typeof editor) => void) => fn(editor),
      list: async () => ({ data: skills.map((s) => ({ ...s })) }),
    },
    command: { transform: async (fn: (editor: { add(c: (typeof commands)[number]): void }) => void) => fn({ add: (c) => commands.push(c) }) },
    rpc: {
      async register(definition: { id: string }, handlers: RpcHandlers) {
        rpc.id = definition.id;
        rpc.handlers = handlers;
        return { events: { emit: async (name: string, data: unknown) => void rpc.emitted.push({ name, data }) } };
      },
    },
    storage: {
      get: async (key: string) => stored.get(key),
      set: async (key: string, value: unknown) => void stored.set(key, value),
      remove: async (key: string) => void stored.delete(key),
    },
  };
  const shellEnv = (env: Record<string, string | undefined>) => {
    const e = { env: { ...env } };
    for (const fn of hooks) fn(e);
    return e.env;
  };
  return { ctx, send, shellEnv, skills, commands, synthetic, prompts, rpc, stored };
}

async function until(what: string, check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("the plugin as OpenCode loads it, from a copy of plugin/", () => {
  async function installed() {
    const dir = join(tempDir(), "atree");
    cpSync(join(ROOT, "plugin"), dir, { recursive: true });
    const mod = await import(pathToFileURL(join(dir, "server.js")).href);
    return { dir, plugin: mod.default as { id: string; setup(ctx: unknown): Promise<(() => void) | undefined> } };
  }

  test("records each session event of its location through its own bin/atree", async () => {
    const { plugin } = await installed();
    const repo = tempRepo();
    const atree = (...args: string[]) => run(process.execPath, [join(ROOT, "plugin", "bin", "atree"), ...args], { cwd: repo, env: ENV });
    await atree("init", "Feature");
    await atree("add", "piece", "--title", "Piece", "--mode", "build");
    const loc = worktreeDir(repo, "piece");
    git(repo, "worktree", "add", "-q", "-b", "atree/piece", loc);
    const f = fakeContext(loc, { ses_main: {}, ses_child: { parentID: "ses_main" }, ses_elsewhere: { directory: repo } });
    const stop = await plugin.setup(f.ctx);
    stopAfterAll.push(async () => stop?.());
    const graphNode = () => (JSON.parse(readFileSync(join(repo, ".atree", "graph.json"), "utf8")).nodes[0] as { status: string; session_id: string | null });
    const ev = (type: string, data: Record<string, unknown>, directory = loc) => ({ type, created: Date.now(), location: { directory }, data });

    f.send(ev("session.execution.started", { sessionID: "ses_main" }));
    await until("building", () => graphNode().status === "building");
    expect(graphNode()).toEqual(expect.objectContaining({ status: "building", session_id: "ses_main" }));

    f.send(ev("session.tool.input.started", { sessionID: "ses_main", id: "call_1", name: "shell" }));
    f.send(ev("session.tool.called", { sessionID: "ses_main", id: "call_1", input: { command: "npm test", description: "Run the tests" } }));
    await until("the tool call", () => readActivity(repo, "piece")?.text === "Run the tests");

    // A subagent's tool calls stay its own, but its permission asks are its piece's, as are other locations' events not.
    f.send(ev("session.tool.called", { sessionID: "ses_child", id: "call_2", name: "read", input: { filePath: "/x" } }));
    f.send(ev("session.execution.started", { sessionID: "ses_elsewhere" }));
    f.send(ev("session.execution.succeeded", { sessionID: "ses_main" }, repo));
    f.send(ev("permission.asked", { sessionID: "ses_child", source: { id: "call_9" }, action: "bash", resources: ["rm -rf build"] }));
    // The main session's finished turn also makes the piece needs_you, so wait for the permission's own activity.
    await until("the subagent's permission ask", () => readActivity(repo, "piece")?.kind === "permission");
    expect(graphNode().status).toBe("needs_you");
    expect(graphNode().session_id).toBe("ses_main");
    expect(readActivity(repo, "piece")).toMatchObject({ kind: "permission", text: "Wants permission: bash rm -rf build", session_id: "ses_main" });

    f.send(ev("permission.replied", { sessionID: "ses_child" }));
    await until("carrying on", () => readActivity(repo, "piece")?.text === "Carrying on after your answer");
    expect(graphNode().status).toBe("building");
    f.send(ev("session.text.ended", { sessionID: "ses_main", text: "All tests pass." }));
    f.send(ev("session.execution.succeeded", { sessionID: "ses_main" }));
    await until("the last words", () => readActivity(repo, "piece")?.text === "All tests pass.");
    expect(graphNode().status).toBe("needs_you");
  });

  test("does nothing outside a repo or in a repo with no graph", async () => {
    const { plugin } = await installed();
    for (const dir of [tempDir(), tempRepo()]) {
      const f = fakeContext(dir, { ses_main: {} });
      const stop = await plugin.setup(f.ctx);
      f.send({ type: "session.execution.started", created: Date.now(), location: { directory: dir }, data: { sessionID: "ses_main" } });
      await new Promise((r) => setTimeout(r, 300));
      stop?.();
      expect(existsSync(join(dir, ".atree"))).toBe(false);
      expect(f.skills.map((s) => s.id).sort()).toEqual(["atree", "atree-plan"]);
    }
  });

  test("puts its bin/ on the agent's shell PATH once, and the model option in ATREE_MODEL unless it is set", async () => {
    const { dir, plugin } = await installed();
    const bin = join(dir, "bin");
    const plain = fakeContext(tempDir(), {});
    await plugin.setup(plain.ctx);
    expect(plain.shellEnv({ PATH: "/usr/bin" })).toEqual({ PATH: `${bin}${delimiter}/usr/bin` });
    expect(plain.shellEnv({ PATH: `${bin}${delimiter}/usr/bin` })).toEqual({ PATH: `${bin}${delimiter}/usr/bin` });

    const withModel = fakeContext(tempDir(), {}, { model: "anthropic/claude-opus-5-5" });
    await plugin.setup(withModel.ctx);
    expect(withModel.shellEnv({ PATH: "/usr/bin" })).toEqual({ PATH: `${bin}${delimiter}/usr/bin`, ATREE_MODEL: "anthropic/claude-opus-5-5" });
    expect(withModel.shellEnv({ PATH: "/usr/bin", ATREE_MODEL: "openai/gpt-6" }).ATREE_MODEL).toBe("openai/gpt-6");
  });

  test("adds the skills, and the bare atree they run is its bin/atree, with no other atree on PATH", async () => {
    const { dir, plugin } = await installed();
    const repo = tempRepo();
    const f = fakeContext(repo, {});
    await plugin.setup(f.ctx);
    expect(f.skills.map((s) => [s.id, s.path]).sort()).toEqual([
      ["atree", join(dir, "skills", "atree", "SKILL.md")],
      ["atree-plan", join(dir, "skills", "atree-plan", "SKILL.md")],
    ]);
    for (const s of f.skills) expect(s.content, s.id).toMatch(/atree/);

    const port = await freePort();
    const browser = stubBrowser();
    const path = f.shellEnv({ PATH: pathWithoutAtree() }).PATH!;
    const shell = (cmd: string) => run("sh", ["-c", cmd], { cwd: repo, env: { ...ENV, PATH: path, ATREE_PORT: String(port), ...browser.env }, encoding: "utf8" });
    expect((await shell("command -v atree")).stdout.trim()).toBe(join(dir, "bin", "atree"));
    await shell('atree init Feature && atree add piece --title Piece --mode build');
    expect((await shell("atree status")).stdout).toMatch(/piece\s+Piece\s+queued\s+ready/);
    expect((await shell("atree open")).stdout.trim()).toBe(`http://127.0.0.1:${port}/`);
    await expectViewer(port, repo);
  });

  test("its atree RPC keeps a Desktop open request, tells Desktop, and forgets it once opened or after a minute", async () => {
    const { plugin } = await installed();
    const f = fakeContext(tempDir(), {});
    await plugin.setup(f.ctx);
    expect(f.rpc.id).toBe("atree");
    const call = (name: string, input: Record<string, unknown> = {}) => f.rpc.handlers![name]!(input);
    expect(await call("pending")).toEqual({});
    expect(await call("open", { sessionID: "ses_a" })).toEqual({});
    expect(f.rpc.emitted).toEqual([{ name: "open", data: { sessionID: "ses_a" } }]);
    expect(await call("pending")).toEqual({ sessionID: "ses_a" });
    expect(await call("opened", { sessionID: "ses_other" })).toEqual({});
    expect(await call("pending"), "another session's ack leaves it").toEqual({ sessionID: "ses_a" });
    await call("opened", { sessionID: "ses_a" });
    expect(await call("pending")).toEqual({});

    await call("open", { sessionID: "ses_b" });
    f.stored.set("open", { sessionID: "ses_b", at: Date.now() - 61_000 });
    expect(await call("pending"), "a Desktop that starts a minute later does not open it").toEqual({});
  });

  test("ends architect and grilling with the atree step once the user's skills load, keeping all they said; atree-plan is not offered to the model", async () => {
    const { plugin } = await installed();
    const architect = "# Architect\n\nSketch two shapes, pick one.";
    const grilling = "Interview the user relentlessly.";
    const f = fakeContext(tempRepo(), {}, undefined, [
      { id: "architect", content: architect },
      { id: "grilling", content: grilling },
      { id: "sharpen", content: "Make it deeper." },
    ]);
    await plugin.setup(f.ctx);
    const content = (id: string) => f.skills.find((s) => s.id === id)?.content ?? "";
    await expect.poll(() => content("architect"), { timeout: 3000 }).toMatch(/record it in atree/);
    for (const [id, original] of [["architect", architect], ["grilling", grilling]] as const) {
      expect(content(id).startsWith(original), `${id} starts with all it said`).toBe(true);
      expect(content(id)).toContain("## Then, if the plan splits into pieces: record it in atree");
      expect(content(id)).toContain("### 2. Write the graph");
      expect(content(id)).toContain("atree add retry-policy");
    }
    expect(content("sharpen")).toBe("Make it deeper.");
    expect(f.skills.find((s) => s.id === "atree-plan")?.autoinvoke).toBe(false);
    expect(f.skills.find((s) => s.id === "atree")?.autoinvoke, "the viewer skill stays offered").toBeUndefined();
  });

  test("the extend option picks the skills to end with the atree step, and false turns it off", async () => {
    const { plugin } = await installed();
    const user = [
      { id: "architect", content: "A." },
      { id: "domain-modeling", content: "D." },
    ];
    const picked = fakeContext(tempRepo(), {}, { extend: ["domain-modeling", "missing"] }, user);
    await plugin.setup(picked.ctx);
    const content = (f: typeof picked, id: string) => f.skills.find((s) => s.id === id)?.content ?? "";
    await expect.poll(() => content(picked, "domain-modeling"), { timeout: 3000 }).toMatch(/record it in atree/);
    expect(content(picked, "architect")).toBe("A.");

    const off = fakeContext(tempRepo(), {}, { extend: false }, user);
    await plugin.setup(off.ctx);
    await new Promise((r) => setTimeout(r, 400));
    expect(off.skills.filter((s) => /record it in atree/.test(s.content))).toEqual([]);
  });

  test("/atree-plan sends the user's feature as a prompt with the atree-plan skill attached", async () => {
    const { plugin } = await installed();
    const f = fakeContext(tempRepo(), {});
    await plugin.setup(f.ctx);
    const plan = f.commands.find((c) => c.name === "atree-plan")!;
    await plan.execute({ sessionID: "ses_main", prompt: { text: "  Webhook retries  ", skills: [{ id: "other" }] }, delivery: "queue" });
    await plan.execute({ sessionID: "ses_main", prompt: { text: "" }, delivery: "steer" });
    expect(f.prompts).toEqual([
      { sessionID: "ses_main", text: "Plan this feature with atree:\n\nWebhook retries", skills: [{ id: "other" }, { id: "atree-plan" }], delivery: "queue" },
      { sessionID: "ses_main", text: "Plan a feature with atree. Ask me which feature first.", skills: [{ id: "atree-plan" }], delivery: "steer" },
    ]);
    expect(f.synthetic, "no viewer message").toEqual([]);
  });

  test("/atree opens the viewer for the session's repo and shows its URL without starting a turn", async () => {
    const { plugin } = await installed();
    const repo = tempRepo();
    await run(process.execPath, [join(ROOT, "plugin", "bin", "atree"), "init", "Feature"], { cwd: repo, env: ENV });
    const f = fakeContext(tempDir(), { ses_main: { directory: repo } });
    await plugin.setup(f.ctx);
    expect(f.commands.map((c) => c.name)).toEqual(["atree", "atree-plan"]);
    const port = await freePort();
    const browser = stubBrowser();
    const saved = { port: process.env.ATREE_PORT, browser: process.env.BROWSER };
    process.env.ATREE_PORT = String(port);
    process.env.BROWSER = browser.env.BROWSER;
    try {
      await f.commands[0]!.execute({ sessionID: "ses_main", prompt: { text: "" }, delivery: "steer" });
    } finally {
      for (const [k, v] of [["ATREE_PORT", saved.port], ["BROWSER", saved.browser]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(f.synthetic).toEqual([{ sessionID: "ses_main", text: `atree viewer: http://127.0.0.1:${port}/`, description: "atree", resume: false }]);
    expect(browser.opened()).toBe(`http://127.0.0.1:${port}/`);
    await expectViewer(port, repo);
  });
});

const stopAfterAll: (() => Promise<void>)[] = [];
afterAll(async () => {
  await Promise.all(stopAfterAll.map((stop) => stop()));
});

function npmPack(): string {
  const dest = tempDir();
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", dest], { cwd: ROOT, env: ENV, stdio: "ignore" });
  return join(dest, `${pkg.name}-${pkg.version}.tgz`);
}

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
    return;
  }
  const deadline = Date.now() + 5000;
  while ((await health(port)) !== null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

function stubBrowser(): { env: { BROWSER: string }; opened: () => string | null } {
  const dir = tempDir();
  const log = join(dir, "opened.txt");
  const script = join(dir, "browser.sh");
  writeFileSync(script, `#!/bin/sh\nprintf '%s' "$1" > '${log}'\n`);
  chmodSync(script, 0o755);
  return { env: { BROWSER: script }, opened: () => (existsSync(log) ? readFileSync(log, "utf8") : null) };
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const file = join(d, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        const exec = (statSync(file).mode & 0o111) !== 0 ? " +x" : "";
        out[relative(dir, file)] = hash(file) + exec;
      }
    }
  };
  walk(dir);
  return out;
}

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

describe("planningStep, the atree step the planning skills end with", () => {
  test("nests the atree-plan steps one heading level deeper under its own heading, leaving code fences as written", async () => {
    const { planningStep } = await import(pathToFileURL(join(ROOT, "plugin", "server.js")).href);
    const step: string = planningStep(["# Plan a feature", "", "Intro.", "", "## 1. Split", "### Briefs", "```markdown", "### Build", "# not a heading", "```", "Done."].join("\n"));
    expect(step.split("\n")[0]).toBe("## Then, if the plan splits into pieces: record it in atree");
    expect(step).not.toContain("# Plan a feature");
    expect(step).toContain("\n### 1. Split\n#### Briefs\n```markdown\n### Build\n# not a heading\n```\nDone.");
    expect(step).toMatch(/Skip it when the work fits one session/);
  });
});
