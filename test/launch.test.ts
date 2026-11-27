import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { CLI, ENV, cli, graphText, node, ok, payload, readGraph, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const PLUGIN = fileURLToPath(new URL("../plugin/", import.meta.url));
const SKILL = join(PLUGIN, "skills", "plan-feature", "SKILL.md");
const S1 = "11111111-1111-4111-8111-111111111111";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Call = { argv: string[]; cwd: string };

type Stubs = {
  env: Record<string, string>;
  calls: (tool: "claude" | "tmux") => Call[];
};

function stubs(opts: { TMUX?: string; tmuxHasSession?: boolean; claudeExit?: number } = {}): Stubs {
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
  stub("tmux", `argv[0] === "has-session" ? ${opts.tmuxHasSession ? 0 : 1} : 0`);
  const shim = join(dir, "atree");
  writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`);
  chmodSync(shim, 0o755);

  const env = {
    PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
    TMUX: opts.TMUX ?? "/tmp/tmux-test/default,1,0",
  };
  const resolved = execFileSync("sh", ["-c", "command -v claude; command -v tmux; command -v atree"], {
    env: { ...ENV, ...env },
    encoding: "utf8",
  }).trim();
  const expected = ["claude", "tmux", "atree"].map((t) => join(dir, t)).join("\n");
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

function workedExample(): string {
  const blocks = [...readFileSync(SKILL, "utf8").matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");
  expect(blocks, "plan-feature/SKILL.md has exactly one ```sh block").toHaveLength(1);
  return blocks[0]!;
}

function runExample(s: Stubs): { root: string; status: string } {
  const root = tempRepo();
  const r = spawnSync("sh", ["-e", "-c", workedExample()], { cwd: root, env: { ...ENV, ...s.env }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`worked example exited ${r.status}:\n${r.stderr}`);
  return { root, status: r.stdout };
}

function readyIds(status: string): string[] {
  return status
    .split("\n")
    .filter((l) => l.split(/\s{2,}/).includes("ready"))
    .map((l) => l.trim().split(/\s{2,}/)[0]!);
}

function launch(root: string, id: string, s: Stubs) {
  return cli(root, ["launch", id], undefined, s.env);
}

function exampleDepends(): [string, string][] {
  return [...workedExample().matchAll(/^atree depends (\S+) (\S+)\s*$/gm)].map((m) => [m[1]!, m[2]!]);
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
      expect(existsSync(join(root, ".atree", "briefs", `${t.id}.md`)), `brief for ${t.id}`).toBe(true);
    }

    const ready = readyIds(status);
    expect(ready).toHaveLength(2);
    expect(ready.map((id) => node(root, id).mode).sort()).toEqual(["build", "discuss"]);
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

  test("add --brief writes .atree/briefs/<id>.md and leaves graph.json's schema alone", async () => {
    const root = await onePiece("build", "Owns src/queue.ts and test/queue.test.ts.");
    expect(readFileSync(join(root, ".atree", "briefs", "piece.md"), "utf8")).toBe("Owns src/queue.ts and test/queue.test.ts.\n");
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
      expect(prompt).toContain("atree done piece");
    }
  });

  test("outside tmux, a discuss piece starts in a detached atree session", async () => {
    const s = stubs({ TMUX: "" });
    const root = await onePiece("discuss");
    const r = await launch(root, "piece", s);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/tmux attach -t atree/);
    const sessionId = node(root, "piece").session_id!;
    const calls = s.calls("tmux");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toEqual(["has-session", "-t", "=atree"]);
    expect(calls[1]!.argv.slice(0, -1)).toEqual([
      "new-session", "-d", "-s", "atree", "-n", "piece", "-c", root, "--",
      "claude", "-w", "piece", "-n", "piece", "--session-id", sessionId,
    ]);
  });

  test("outside tmux, a discuss piece opens a window in the existing atree session", async () => {
    const s = stubs({ TMUX: "", tmuxHasSession: true });
    const root = await onePiece("discuss");
    expect((await launch(root, "piece", s)).code).toBe(0);
    const sessionId = node(root, "piece").session_id!;
    const calls = s.calls("tmux");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toEqual(["has-session", "-t", "=atree"]);
    expect(calls[1]!.argv.slice(0, -1)).toEqual([
      "new-window", "-d", "-t", "=atree:", "-n", "piece", "-c", root, "--",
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

describe("what earlier pieces decided reaches the prompt", () => {
  /**
   * `target` waits on `dep` (a thread), on head `group` (whose children are `g1` and `g2`), and on its own child `part`.
   * `other` is done too but `target` does not wait on it.
   */
  async function plan(): Promise<string> {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "group", "--kind", "head", "--title", "Group"]);
    for (const [id, parent] of [["dep"], ["g1", "group"], ["g2", "group"], ["other"], ["target"], ["part", "target"]] as const) {
      await ok(root, ["add", id, "--title", `Title of ${id}`, "--mode", "build", ...(parent ? ["--parent", parent] : [])]);
    }
    await ok(root, ["depends", "target", "dep"]);
    await ok(root, ["depends", "target", "group"]);
    for (const id of ["dep", "g1", "other", "part"]) await ok(root, ["done", id, "--summary", `${id} decided this.`]);
    await ok(root, ["done", "g2"]);
    return root;
  }

  test("the summary of each done piece it waits on: dependencies, children, and a head's children", async () => {
    const s = stubs();
    const root = await plan();
    const r = await launch(root, "target", s);
    expect(r.code, r.stderr).toBe(0);
    const prompt = s.calls("claude")[0]!.argv.at(-1)!;
    expect(prompt).toContain("What earlier pieces decided");
    for (const id of ["dep", "g1", "part"]) {
      expect(prompt).toContain(`${id} (Title of ${id})`);
      expect(prompt).toContain(`${id} decided this.`);
    }
    expect(prompt).not.toContain("other decided this.");
    expect(prompt).not.toContain("g2 (");
  });

  test("context adds nothing the launch prompt already said, then only what finishes later", async () => {
    const s = stubs();
    const root = await plan();
    expect((await launch(root, "target", s)).code).toBe(0);
    const prompt = () => cli(root, ["context"], payload("UserPromptSubmit", S1, worktreeDir(root, "target")));
    expect(await prompt()).toEqual({ code: 0, stdout: "", stderr: "" });
    await ok(root, ["add", "late", "--title", "Late part", "--mode", "build", "--parent", "target"]);
    await ok(root, ["done", "late", "--summary", "late decided this."]);
    const r = await prompt();
    expect(r.stdout).toContain("late decided this.");
    expect(r.stdout).not.toContain("dep decided this.");
  });

  test("a piece with nothing decided before it gets no such section", async () => {
    const s = stubs();
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "piece", "--title", "P", "--mode", "build"]);
    expect((await launch(root, "piece", s)).code).toBe(0);
    expect(s.calls("claude")[0]!.argv.at(-1)).not.toContain("What earlier pieces decided");
  });

  test("the prompt says how to finish with a summary and how to split the piece", async () => {
    for (const mode of ["build", "discuss"] as const) {
      const s = stubs();
      const root = tempRepo();
      await ok(root, ["init", "Feature"]);
      await ok(root, ["add", "piece", "--title", "P", "--mode", mode]);
      expect((await launch(root, "piece", s)).code).toBe(0);
      const prompt = (mode === "build" ? s.calls("claude") : s.calls("tmux"))[0]!.argv.at(-1)!;
      expect(prompt).toContain('atree done piece --summary "');
      expect(prompt).toMatch(/atree add <child-id> --parent piece --mode discuss\|build --title .* --brief /);
      expect(prompt).toContain("atree depends");
      expect(prompt).toContain("atree launch");
    }
  });
});

describe("plugin", () => {
  test("plugin.json names the plugin and every skill has name and description frontmatter", () => {
    const manifest = JSON.parse(readFileSync(join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "atree" });
    expect(typeof manifest.description).toBe("string");
    for (const name of ["plan-feature", "atree"]) {
      const text = readFileSync(join(PLUGIN, "skills", name, "SKILL.md"), "utf8");
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
      expect(front, name).toMatch(new RegExp(`^name: ${name}$`, "m"));
      expect(front, name).toMatch(/^description: \S.*$/m);
    }
  });

  test("the /atree skill runs atree open", () => {
    expect(readFileSync(join(PLUGIN, "skills", "atree", "SKILL.md"), "utf8")).toMatch(/`atree open`/);
  });
});
