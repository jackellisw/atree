import { type ChildProcess, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  ENV,
  type LaunchStubs,
  cli,
  freePort,
  graphText,
  launchStubs,
  node,
  ok,
  payload,
  post,
  readGraph,
  startServe,
  stopServe,
  tempRepo,
  worktreeDir,
} from "./helpers.js";

const PLUGIN = fileURLToPath(new URL("../plugin/", import.meta.url));
const SKILL = join(PLUGIN, "skills", "plan-feature", "SKILL.md");
const S1 = "11111111-1111-4111-8111-111111111111";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function workedExample(): string {
  const blocks = [...readFileSync(SKILL, "utf8").matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");
  expect(blocks, "plan-feature/SKILL.md has exactly one ```sh block").toHaveLength(1);
  return blocks[0]!;
}

function runExample(s: LaunchStubs): { root: string; status: string } {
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

function launch(root: string, id: string, s: LaunchStubs) {
  return cli(root, ["launch", id], undefined, s.env);
}

function exampleDepends(): [string, string][] {
  return [...workedExample().matchAll(/^atree depends (\S+) (\S+)\s*$/gm)].map((m) => [m[1]!, m[2]!]);
}

describe("phase 3: the planning skill's worked example", () => {
  test("turns a 4-piece plan into a graph with the example's dependencies and exactly two ready pieces", () => {
    const s = launchStubs();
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
    const s = launchStubs();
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

    // Launch claims each piece before any hook fires, so a second launch or the build queue sees it as started.
    expect(node(root, discuss).status).toBe("building");
    expect(node(root, build)).toMatchObject({ status: "building", session_id: null });
  });

  test("the skill can queue the confirmed plan with atree build --all: the ready pieces start and the others wait in the queue", async () => {
    const text = readFileSync(SKILL, "utf8");
    expect(text).toContain("atree build --all");
    expect(text).toContain("--max");
    const s = launchStubs();
    const { root, status } = runExample(s);
    const r = await cli(root, ["build", "--all"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    const ready = readyIds(status);
    for (const id of ready) expect(r.stdout).toContain(`atree: started ${id}`);
    expect(s.calls("claude")).toHaveLength(1);
    expect(s.calls("tmux")).toHaveLength(1);
    const waiting = readGraph(root).nodes.filter((n) => n.kind === "thread" && !ready.includes(n.id)).map((n) => n.id);
    expect(readGraph(root).build_queue).toEqual(waiting);
  });

  test("launching a piece that is not ready exits 1 and runs nothing", async () => {
    const s = launchStubs();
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
      const s = launchStubs();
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
    const s = launchStubs({ TMUX: "" });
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
    const s = launchStubs({ TMUX: "", tmuxHasSession: true });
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

  test("when the tmux in $TMUX is gone, a discuss piece starts in the atree session instead", async () => {
    const s = launchStubs({ tmuxGone: true });
    const root = await onePiece("discuss");
    const r = await launch(root, "piece", s);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/tmux attach -t atree/);
    const calls = s.calls("tmux");
    expect(calls.map((c) => c.argv[0])).toEqual(["new-window", "has-session", "new-session"]);
    expect(calls[2]!.envKeys).not.toContain("TMUX");
    expect(node(root, "piece").status).toBe("building");
  });

  test("launch returns when claude exits, even if a child it leaves behind keeps its stderr open", async () => {
    const s = launchStubs({ claudeLeavesChild: true });
    const root = await onePiece("build");
    const began = Date.now();
    expect((await launch(root, "piece", s)).code).toBe(0);
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  test("a launch from a subfolder still runs claude from the repo root", async () => {
    const s = launchStubs();
    const root = await onePiece("build");
    const sub = join(root, "src");
    mkdirSync(sub);
    expect((await launch(sub, "piece", s)).code).toBe(0);
    expect(s.calls("claude")[0]!.cwd).toBe(root);
  });

  test("a claude that fails makes launch exit 1", async () => {
    const s = launchStubs({ claudeExit: 3 });
    const root = await onePiece("build");
    const r = await launch(root, "piece", s);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/claude exited 3/);
    expect(s.calls("claude")).toHaveLength(1);
  });

  test("a spawn that fails returns the piece to queued with no session, so it can be launched again", async () => {
    for (const mode of ["build", "discuss"] as const) {
      const root = await onePiece(mode);
      const r = await launch(root, "piece", launchStubs({ claudeExit: 3, tmuxExit: 4 }));
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(mode === "build" ? /claude exited 3/ : /tmux exited 4/);
      expect(node(root, "piece")).toMatchObject({ status: "queued", session_id: null });
      expect((await launch(root, "piece", launchStubs())).code).toBe(0);
    }
  });

  test("launching twice in a row starts one session", async () => {
    for (const mode of ["build", "discuss"] as const) {
      const s = launchStubs();
      const root = await onePiece(mode);
      expect((await launch(root, "piece", s)).code).toBe(0);
      const again = await launch(root, "piece", s);
      expect(again.code).toBe(1);
      expect(again.stderr).toMatch(/"piece" is building/);
      expect(s.calls("claude").length + s.calls("tmux").length).toBe(1);
    }
  });

  test("sessions start without what marks the caller as a Claude Code session, and keep its provider settings", async () => {
    const nested = { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_USE_BEDROCK: "1", TMUX_PANE: "%3" };
    const claudeFree = (keys: string[]) => keys.filter((k) => k === "CLAUDECODE" || k === "CLAUDE_CODE_ENTRYPOINT");
    for (const mode of ["build", "discuss"] as const) {
      const s = launchStubs();
      const root = await onePiece(mode);
      const r = await cli(root, ["launch", "piece"], undefined, { ...s.env, ...nested });
      expect(r.code, r.stderr).toBe(0);
      const call = (mode === "build" ? s.calls("claude") : s.calls("tmux"))[0]!;
      expect(claudeFree(call.envKeys)).toEqual([]);
      expect(call.envKeys).toContain("CLAUDE_CODE_USE_BEDROCK");
      // tmux needs $TMUX to find the user's session; a --bg session is not in tmux at all.
      if (mode === "build") expect(call.envKeys).not.toContain("TMUX_PANE");
      if (mode === "build") expect(call.envKeys).not.toContain("TMUX");
      if (mode === "discuss") expect(call.envKeys).toContain("TMUX");
    }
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
    const s = launchStubs();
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
    const s = launchStubs();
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
    const s = launchStubs();
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "piece", "--title", "P", "--mode", "build"]);
    expect((await launch(root, "piece", s)).code).toBe(0);
    expect(s.calls("claude")[0]!.argv.at(-1)).not.toContain("What earlier pieces decided");
  });

  test("the prompt says how to finish with a summary and how to split the piece", async () => {
    for (const mode of ["build", "discuss"] as const) {
      const s = launchStubs();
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

describe("POST /launch/<id>", () => {
  const servers: ChildProcess[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServe));
  });

  async function serve(opts: Parameters<typeof launchStubs>[0] = {}) {
    const s = launchStubs(opts);
    const { root } = runExample(s);
    const port = await freePort();
    servers.push(await startServe(root, port, s.env));
    const good = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "x-atree": "launch" };
    return { root, s, port, good };
  }

  test("starts a ready build piece with claude --bg and a ready discuss piece in tmux, as atree launch does", async () => {
    const { root, s, port, good } = await serve();
    const build = await post(port, "/launch/delivery-store", good);
    expect(build).toEqual({ status: 200, body: { note: "atree: started delivery-store with claude --bg" } });
    expect(s.calls("claude").map((c) => c.argv.slice(0, 5))).toEqual([["--bg", "-w", "delivery-store", "-n", "delivery-store"]]);
    expect(node(root, "delivery-store").status).toBe("building");

    const discuss = await post(port, "/launch/retry-policy", good);
    expect(discuss).toMatchObject({ status: 200, body: { note: expect.stringMatching(/^atree: started retry-policy in tmux window/) } });
    expect(s.calls("tmux").at(-1)!.argv).toContain("claude");
    expect(node(root, "retry-policy").status).toBe("building");
  });

  test("refuses a request without the launch header, from another origin or for another host, and starts nothing", async () => {
    const { root, s, port, good } = await serve();
    const { "x-atree": _, ...noHeader } = good;
    const { origin: __, ...noOrigin } = good;
    const refused: [string, Record<string, string>][] = [
      ["no X-Atree header", noHeader],
      ["goto's X-Atree value", { ...good, "x-atree": "goto" }],
      ["no Origin", noOrigin],
      ["another site's Origin", { ...good, origin: "https://evil.example" }],
      ["a rebound DNS name as Host", { ...good, host: `evil.example:${port}`, origin: `http://evil.example:${port}` }],
    ];
    for (const [why, headers] of refused) expect((await post(port, "/launch/delivery-store", headers)).status, why).toBe(403);
    expect(s.calls("claude")).toEqual([]);
    expect(s.calls("tmux")).toEqual([]);
    expect(node(root, "delivery-store").status).toBe("queued");
  });

  test("answers 409 with launch's reason for a piece that cannot start, and 400 for a bad id", async () => {
    const { s, port, good } = await serve();
    expect(await post(port, "/launch/delivery-worker", good)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/waits on/) } });
    expect(await post(port, "/launch/webhooks", good)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/is a head/) } });
    expect(await post(port, "/launch/missing", good)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/unknown id/) } });
    expect(await post(port, "/launch/Bad_Id", good)).toMatchObject({ status: 400 });
    expect(s.calls("claude")).toEqual([]);
    expect((await post(port, "/launch/delivery-store", good)).status).toBe(200);
    expect(await post(port, "/launch/delivery-store", good)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/is building/) } });
    expect(s.calls("claude")).toHaveLength(1);
  });

  test("a start that fails answers 500 with what claude said, and the piece is queued again", async () => {
    const { root, port, good } = await serve({ claudeExit: 1, claudeStderr: "Workspace not trusted. Run `claude` in the repo once.\n" });
    expect(await post(port, "/launch/delivery-store", good)).toEqual({
      status: 500,
      body: { error: "claude exited 1: Workspace not trusted. Run `claude` in the repo once." },
    });
    expect(node(root, "delivery-store")).toMatchObject({ status: "queued", session_id: null });
  });
});
