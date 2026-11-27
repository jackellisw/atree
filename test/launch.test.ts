import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { CLI, ENV, cli, graphText, node, ok, readGraph, tempDir, tempRepo } from "./helpers.js";

const PLUGIN = fileURLToPath(new URL("../plugin/", import.meta.url));
const SKILL = join(PLUGIN, "skills", "plan-feature", "SKILL.md");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Call = { argv: string[]; cwd: string };

type Stubs = {
  env: Record<string, string>;
  calls: (tool: "claude" | "tmux") => Call[];
};

/**
 * A folder of stub `claude` and `tmux` executables, first on PATH, plus an `agent-tree` that runs
 * the built CLI. Each stub appends its argv and cwd as one JSON line to <tool>.log and runs nothing.
 * `tmux` is the TMUX variable the CLI sees; "" means outside tmux.
 */
function stubs(opts: { tmux?: string; tmuxHasSession?: boolean; claudeExit?: number } = {}): Stubs {
  const dir = tempDir();
  const log = (tool: string) => join(dir, `${tool}.log`);
  const stub = (tool: string, exit: string) => {
    const file = join(dir, tool);
    writeFileSync(
      file,
      `#!${process.execPath}
const argv = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log(tool))}, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
process.exit(${exit});
`,
    );
    chmodSync(file, 0o755);
  };
  stub("claude", String(opts.claudeExit ?? 0));
  // has-session answers whether an "agent-tree" tmux session exists; every other call succeeds.
  stub("tmux", `argv[0] === "has-session" ? ${opts.tmuxHasSession ? 0 : 1} : 0`);
  const shim = join(dir, "agent-tree");
  writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`);
  chmodSync(shim, 0o755);

  const env = {
    PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
    TMUX: opts.tmux ?? "/tmp/tmux-test/default,1,0",
  };
  // Fail loudly, before anything runs, if a real claude or tmux would win over the stubs.
  const resolved = execFileSync("sh", ["-c", "command -v claude; command -v tmux; command -v agent-tree"], {
    env: { ...ENV, ...env },
    encoding: "utf8",
  }).trim();
  const expected = ["claude", "tmux", "agent-tree"].map((t) => join(dir, t)).join("\n");
  if (resolved !== expected) throw new Error(`stubs are not first on PATH:\n${resolved}\nexpected:\n${expected}`);

  const calls = (tool: string): Call[] =>
    existsSync(log(tool))
      ? readFileSync(log(tool), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as Call)
      : [];
  return { env, calls };
}

/** The one fenced ```sh block in plan-feature/SKILL.md: the worked example. */
function workedExample(): string {
  const blocks = [...readFileSync(SKILL, "utf8").matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");
  expect(blocks, "plan-feature/SKILL.md has exactly one ```sh block").toHaveLength(1);
  return blocks[0]!;
}

/** Runs the worked example in a fresh repo with the stubs on PATH, as the planning session would. */
function runExample(s: Stubs): { root: string; status: string } {
  const root = tempRepo();
  const r = spawnSync("sh", ["-e", "-c", workedExample()], { cwd: root, env: { ...ENV, ...s.env }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`worked example exited ${r.status}:\n${r.stderr}`);
  return { root, status: r.stdout };
}

/** The ids that `agent-tree status` marks ready: what the skill tells the session to launch. */
function readyIds(status: string): string[] {
  return status
    .split("\n")
    .filter((l) => l.split(/\s{2,}/).includes("ready"))
    .map((l) => l.trim().split(/\s{2,}/)[0]!);
}

function launch(root: string, id: string, s: Stubs) {
  return cli(root, ["launch", id], undefined, s.env);
}

/** `agent-tree depends a b` lines in the worked example, as [a, b] pairs. */
function exampleDepends(): [string, string][] {
  return [...workedExample().matchAll(/^agent-tree depends (\S+) (\S+)\s*$/gm)].map((m) => [m[1]!, m[2]!]);
}

describe("phase 3: the planning skill's worked example", () => {
  test("turns a 4-piece plan into a graph with the example's dependencies and exactly two ready pieces", () => {
    const s = stubs();
    const { root, status } = runExample(s);
    const threads = readGraph(root).nodes.filter((n) => n.kind === "thread");
    expect(threads).toHaveLength(4);

    const deps = exampleDepends();
    expect(deps.length).toBeGreaterThan(0);
    for (const t of threads) {
      expect(t.depends_on.sort(), `depends_on of ${t.id}`).toEqual(deps.filter(([a]) => a === t.id).map(([, b]) => b).sort());
      expect(existsSync(join(root, ".agent-tree", "briefs", `${t.id}.md`)), `brief for ${t.id}`).toBe(true);
    }

    const ready = readyIds(status);
    expect(ready).toHaveLength(2);
    expect(ready.map((id) => node(root, id).mode).sort()).toEqual(["build", "discuss"]);
    // Writing the plan runs nothing.
    expect(s.calls("claude")).toEqual([]);
    expect(s.calls("tmux")).toEqual([]);
  });

  test("launch starts the two ready pieces: discuss in a tmux window with the saved session id, build with claude --bg", async () => {
    const s = stubs();
    const { root, status } = runExample(s);
    const ready = readyIds(status);
    const discuss = ready.find((id) => node(root, id).mode === "discuss")!;
    const build = ready.find((id) => node(root, id).mode === "build")!;
    for (const id of [discuss, build]) {
      const r = await launch(root, id, s);
      expect(r.code, r.stderr).toBe(0);
    }

    const sessionId = node(root, discuss).session_id;
    expect(sessionId).toMatch(UUID);
    const tmux = s.calls("tmux");
    expect(tmux).toHaveLength(1);
    expect(tmux[0]!.argv.slice(0, -1)).toEqual([
      "new-window", "-d", "-n", discuss, "-c", root, "--",
      "claude", "-w", discuss, "-n", discuss, "--session-id", sessionId,
    ]);

    const claude = s.calls("claude");
    expect(claude).toHaveLength(1);
    expect(claude[0]!.argv.slice(0, -1)).toEqual(["--bg", "-w", build, "-n", build]);
    expect(claude[0]!.argv).not.toContain("--session-id");
    expect(claude[0]!.cwd).toBe(root);

    // Status stays queued until the session's first prompt fires the UserPromptSubmit hook.
    expect(node(root, discuss).status).toBe("queued");
    expect(node(root, build)).toMatchObject({ status: "queued", session_id: null });
  });

  test("launching a piece that is not ready exits 1 and runs nothing", async () => {
    const s = stubs();
    const { root, status } = runExample(s);
    const ready = readyIds(status);
    const blocked = readGraph(root).nodes.filter((n) => n.kind === "thread" && !ready.includes(n.id));
    expect(blocked).toHaveLength(2);
    const head = readGraph(root).nodes.find((n) => n.kind === "head");
    const before = graphText(root);

    for (const n of blocked) {
      const r = await launch(root, n.id, s);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(new RegExp(`"${n.id}" waits on .*not done`));
    }
    if (head) {
      const r = await launch(root, head.id, s);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/is a head/);
    }
    const unknown = await launch(root, "no-such-piece", s);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/unknown id "no-such-piece"/);
    // A refused launch saves no session id.
    expect(graphText(root)).toBe(before);

    await ok(root, ["done", ready[0]!]);
    const done = await launch(root, ready[0]!, s);
    expect(done.code).toBe(1);
    expect(done.stderr).toMatch(/is done/);

    expect(s.calls("claude")).toEqual([]);
    expect(s.calls("tmux")).toEqual([]);
  });
});

describe("launch", () => {
  async function onePiece(mode: "discuss" | "build", brief?: string): Promise<string> {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "piece", "--title", "The piece", "--mode", mode, ...(brief ? ["--brief", brief] : [])]);
    return root;
  }

  test("add --brief writes .agent-tree/briefs/<id>.md and leaves graph.json's schema alone", async () => {
    const root = await onePiece("build", "Owns src/queue.ts and test/queue.test.ts.");
    expect(readFileSync(join(root, ".agent-tree", "briefs", "piece.md"), "utf8")).toBe("Owns src/queue.ts and test/queue.test.ts.\n");
    expect(Object.keys(node(root, "piece")).sort()).toEqual(
      ["depends_on", "id", "kind", "mode", "parent", "session_id", "status", "title", "updated_at"],
    );
  });

  test("add refuses an empty brief and adds nothing", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    const r = await cli(root, ["add", "piece", "--title", "P", "--mode", "build", "--brief", "  "]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/--brief/);
    expect(readGraph(root).nodes).toEqual([]);
  });

  test("the brief and the piece's rules reach the prompt", async () => {
    for (const mode of ["build", "discuss"] as const) {
      const s = stubs();
      const root = await onePiece(mode, "Owns src/queue.ts and test/queue.test.ts.");
      expect((await launch(root, "piece", s)).code).toBe(0);
      const argv = mode === "build" ? s.calls("claude")[0]!.argv : s.calls("tmux")[0]!.argv;
      const prompt = argv.at(-1)!;
      expect(prompt).toContain("Owns src/queue.ts and test/queue.test.ts.");
      expect(prompt).toContain("piece");
      expect(prompt).toContain("The piece");
      expect(prompt).toMatch(/files .*brief names/);
      expect(prompt).toMatch(/one branch and one PR .*main/);
      expect(prompt).toContain("agent-tree done piece");
    }
  });

  test("outside tmux, a discuss piece starts in a detached agent-tree session", async () => {
    const s = stubs({ tmux: "" });
    const root = await onePiece("discuss");
    const r = await launch(root, "piece", s);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/tmux attach -t agent-tree/);
    const sessionId = node(root, "piece").session_id!;
    const calls = s.calls("tmux");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toEqual(["has-session", "-t", "=agent-tree"]);
    expect(calls[1]!.argv.slice(0, -1)).toEqual([
      "new-session", "-d", "-s", "agent-tree", "-n", "piece", "-c", root, "--",
      "claude", "-w", "piece", "-n", "piece", "--session-id", sessionId,
    ]);
  });

  test("outside tmux, a discuss piece opens a window in the existing agent-tree session", async () => {
    const s = stubs({ tmux: "", tmuxHasSession: true });
    const root = await onePiece("discuss");
    expect((await launch(root, "piece", s)).code).toBe(0);
    const sessionId = node(root, "piece").session_id!;
    const calls = s.calls("tmux");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toEqual(["has-session", "-t", "=agent-tree"]);
    expect(calls[1]!.argv.slice(0, -1)).toEqual([
      "new-window", "-d", "-t", "=agent-tree:", "-n", "piece", "-c", root, "--",
      "claude", "-w", "piece", "-n", "piece", "--session-id", sessionId,
    ]);
  });

  test("a launch from a subfolder still runs claude from the repo root", async () => {
    const s = stubs();
    const root = await onePiece("build");
    const sub = join(root, "src");
    mkdirSync(sub);
    expect((await launch(sub, "piece", s)).code).toBe(0);
    expect(s.calls("claude")[0]!.cwd).toBe(root);
  });

  test("a claude that fails makes launch exit 1", async () => {
    const s = stubs({ claudeExit: 3 });
    const root = await onePiece("build");
    const r = await launch(root, "piece", s);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/claude exited 3/);
    expect(s.calls("claude")).toHaveLength(1);
  });
});

describe("plugin", () => {
  test("plugin.json names the plugin and every skill has name and description frontmatter", () => {
    const manifest = JSON.parse(readFileSync(join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "agent-tree" });
    expect(typeof manifest.description).toBe("string");
    for (const name of ["plan-feature", "agent-tree"]) {
      const text = readFileSync(join(PLUGIN, "skills", name, "SKILL.md"), "utf8");
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
      expect(front, name).toMatch(new RegExp(`^name: ${name}$`, "m"));
      expect(front, name).toMatch(/^description: \S.*$/m);
    }
  });

  test("the /agent-tree skill runs agent-tree open", () => {
    expect(readFileSync(join(PLUGIN, "skills", "agent-tree", "SKILL.md"), "utf8")).toMatch(/`agent-tree open`/);
  });
});
