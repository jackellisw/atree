import { type ChildProcess, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { branchFor, ensureWorktree } from "../src/launch.js";
import { readSkills } from "../src/plugin/index.js";
import type { NodeId } from "../src/schema.js";
import * as store from "../src/store.js";
import {
  type ApiCall,
  ENV,
  type LaunchStubs,
  cli,
  freePort,
  git,
  graphText,
  launchStubs,
  node,
  ok,
  post,
  readGraph,
  startServe,
  startedIn,
  stopServe,
  tempDir,
  tempRepo,
  worktreeDir,
} from "./helpers.js";

const PLUGIN = fileURLToPath(new URL("../plugin/", import.meta.url));
const SKILL = join(PLUGIN, "skills", "atree-plan", "SKILL.md");
const SES = /^ses_test\d+$/;

function workedExample(): string {
  const blocks = [...readFileSync(SKILL, "utf8").matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");
  expect(blocks, "atree-plan/SKILL.md has exactly one ```sh block").toHaveLength(1);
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

function launch(root: string, id: string, s: LaunchStubs, env: Record<string, string> = {}) {
  return cli(root, ["launch", id], undefined, { ...s.env, ...env });
}

function exampleDepends(): [string, string][] {
  return [...workedExample().matchAll(/^atree depends (\S+) (\S+)\s*$/gm)].map((m) => [m[1]!, m[2]!]);
}

const creates = (s: LaunchStubs) => s.api().filter((c) => c.method === "post" && c.path === "/api/session");
const prompts = (s: LaunchStubs) => s.api().filter((c) => c.method === "post" && c.path.endsWith("/prompt"));
const promptText = (c: ApiCall) => (c.data as { text: string }).text;
/** The tmux calls that open a window or a session, not the has-session check. */
const windows = (s: LaunchStubs) => s.calls("tmux").filter((c) => c.argv[0] !== "has-session");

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
    expect(s.calls("opencode")).toEqual([]);
    expect(s.calls("tmux")).toEqual([]);
  });

  test("launch starts the two ready pieces in their own worktrees: build in the background, discuss also in a tmux window", async () => {
    const s = launchStubs();
    const { root, status } = runExample(s);
    const ready = readyIds(status);
    const discuss = ready.find((id) => node(root, id).mode === "discuss")!;
    const build = ready.find((id) => node(root, id).mode === "build")!;
    const out: Record<string, string> = {};
    for (const id of [discuss, build]) {
      const r = await launch(root, id, s);
      expect(r.code, r.stderr).toBe(0);
      out[id] = r.stdout;
    }

    const sessions = creates(s);
    expect(sessions.map((c) => c.data)).toEqual([discuss, build].map((id) => ({ title: id, location: { directory: worktreeDir(root, id) }, metadata: { atree: { id } } })));
    for (const [i, id] of [discuss, build].entries()) {
      expect(sessions[i]!.cwd).toBe(worktreeDir(root, id));
      expect(git(worktreeDir(root, id), "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(`atree/${id}`);
    }
    const discussId = node(root, discuss).session_id!;
    const buildId = node(root, build).session_id!;
    expect(discussId).toMatch(SES);
    expect(buildId).toMatch(SES);
    expect(discussId).not.toBe(buildId);
    expect(prompts(s).map((c) => [c.path, (c.data as { delivery: string }).delivery])).toEqual([
      [`/api/session/${discussId}/prompt`, "steer"],
      [`/api/session/${buildId}/prompt`, "steer"],
    ]);

    const tmux = s.calls("tmux");
    expect(tmux).toHaveLength(1);
    const wt = worktreeDir(root, discuss);
    expect(tmux[0]!.argv).toEqual(["new-window", "-d", "-n", discuss, "-c", wt, "--", "opencode", "-s", discussId, wt]);
    expect(out[discuss]).toBe(`atree: started ${discuss} (session ${discussId}); it is in tmux window ${discuss}\n`);
    expect(out[build]).toBe(`atree: started ${build} in the background (session ${buildId}); see it with atree goto ${build}\n`);

    // Launch claims each piece and records its session, so a second launch or the build queue sees it as started.
    expect(node(root, discuss)).toMatchObject({ status: "building", session_id: discussId });
    expect(node(root, build)).toMatchObject({ status: "building", session_id: buildId });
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
    expect(creates(s)).toHaveLength(2);
    expect(windows(s)).toHaveLength(1);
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

    expect(s.calls("opencode")).toEqual([]);
    expect(s.calls("tmux")).toEqual([]);
    expect(existsSync(join(root, ".atree", "worktrees"))).toBe(false);
  });
});

async function onePiece(mode: "discuss" | "build", brief?: string): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  await ok(root, ["add", "piece", "--title", "The piece", "--mode", mode, ...(brief ? ["--brief", brief] : [])]);
  return root;
}

describe("launch", () => {
  test("add --brief writes .atree/briefs/<id>.md and leaves graph.json's schema alone", async () => {
    const root = await onePiece("build", "Owns src/queue.ts and test/queue.test.ts.");
    expect(readFileSync(join(root, ".atree", "briefs", "piece.md"), "utf8")).toBe("Owns src/queue.ts and test/queue.test.ts.\n");
    expect(Object.keys(node(root, "piece")).sort()).toEqual(
      ["depends_on", "id", "kind", "mode", "parent", "session_id", "status", "title", "updated_at"],
    );
  });

  test("add --brief - reads a markdown brief from stdin, keeping its lines and indents", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    const brief = "Does one thing.\n\n### Build\n- a list:\n  - nested `item`\n";
    await ok(root, ["add", "piece", "--title", "P", "--mode", "build", "--brief", "-"], brief);
    expect(readFileSync(join(root, ".atree", "briefs", "piece.md"), "utf8")).toBe(brief);
    const empty = await cli(root, ["add", "other", "--title", "O", "--mode", "build", "--brief", "-"], "\n  \n");
    expect(empty.code).toBe(1);
    expect(readGraph(root).nodes.map((n) => n.id)).toEqual(["piece"]);
  });

  test("brief prints a piece's brief, and --set replaces it from stdin only while the piece has not started", async () => {
    const root = await onePiece("build", "First brief.");
    expect((await ok(root, ["brief", "piece"])).stdout).toBe("First brief.\n");
    await ok(root, ["brief", "piece", "--set"], "### Build\n- better\n");
    expect((await ok(root, ["brief", "piece"])).stdout).toBe("### Build\n- better\n");
    const blank = await cli(root, ["brief", "piece", "--set"], "  \n");
    expect(blank.code).toBe(1);
    expect((await cli(root, ["brief", "nope"])).stderr).toMatch(/unknown id "nope"/);

    await ok(root, ["add", "bare", "--title", "B", "--mode", "build"]);
    expect((await cli(root, ["brief", "bare"])).stderr).toMatch(/"bare" has no brief/);

    await startedIn(root, "piece", "ses_briefstarted0001");
    const late = await cli(root, ["brief", "piece", "--set"], "too late\n");
    expect(late.code).toBe(1);
    expect(late.stderr).toMatch(/has started/);
    expect((await ok(root, ["brief", "piece"])).stdout).toBe("### Build\n- better\n");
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
      const prompt = promptText(prompts(s)[0]!);
      expect(prompt).toContain("Owns src/queue.ts and test/queue.test.ts.");
      expect(prompt).toContain("piece");
      expect(prompt).toContain("The piece");
      expect(prompt).toContain("on the branch atree/piece");
      expect(prompt).toMatch(/files .*brief names/);
      expect(prompt).toContain("Commit your work on atree/piece. Do not push it and do not open a PR");
      expect(prompt).toMatch(/Before you run `atree done`, run the project's own verification: its verification skill if it has one, else its tests\. Say in the summary what you ran/);
      expect(prompt).toContain("atree done piece");
      expect(prompt).toContain(mode === "build" ? "This is a build piece" : "This is a discuss piece");
    }
  });

  test("a piece with no brief is told to ask which files it owns", async () => {
    const s = launchStubs();
    const root = await onePiece("build");
    expect((await launch(root, "piece", s)).code).toBe(0);
    expect(promptText(prompts(s)[0]!)).toMatch(/No brief was written for this piece/);
  });

  test("outside tmux, a discuss piece starts in a detached atree session", async () => {
    const s = launchStubs({ TMUX: "" });
    const root = await onePiece("discuss");
    const r = await launch(root, "piece", s);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/it is in tmux window atree:piece; attach with: tmux attach -t atree/);
    const sid = node(root, "piece").session_id!;
    const wt = worktreeDir(root, "piece");
    const calls = s.calls("tmux");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toEqual(["has-session", "-t", "=atree"]);
    expect(calls[1]!.argv).toEqual(["new-session", "-d", "-s", "atree", "-n", "piece", "-c", wt, "--", "opencode", "-s", sid, wt]);
  });

  test("outside tmux, a discuss piece opens a window in the existing atree session", async () => {
    const s = launchStubs({ TMUX: "", tmuxHasSession: true });
    const root = await onePiece("discuss");
    expect((await launch(root, "piece", s)).code).toBe(0);
    const sid = node(root, "piece").session_id!;
    const wt = worktreeDir(root, "piece");
    const calls = s.calls("tmux");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toEqual(["has-session", "-t", "=atree"]);
    expect(calls[1]!.argv).toEqual(["new-window", "-d", "-t", "=atree:", "-n", "piece", "-c", wt, "--", "opencode", "-s", sid, wt]);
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

  test("a discuss piece whose tmux window cannot open still starts, and says how to open it", async () => {
    for (const TMUX of ["", "/tmp/tmux-test/default,1,0"]) {
      const s = launchStubs({ TMUX, tmuxExit: 4 });
      const root = await onePiece("discuss");
      const r = await launch(root, "piece", s);
      expect(r.code, r.stderr).toBe(0);
      const sid = node(root, "piece").session_id!;
      expect(sid).toMatch(SES);
      const wt = worktreeDir(root, "piece");
      expect(r.stdout).toBe(
        `atree: started piece (session ${sid}); tmux could not open a window for it (tmux exited 4: no server running on /tmp/tmux-test/default); open it with: opencode -s ${sid} ${wt}\n`,
      );
      expect(node(root, "piece").status).toBe("building");
      expect(prompts(s)).toHaveLength(1);
      expect(s.api().filter((c) => c.method === "delete")).toEqual([]);
    }
  });

  test("launch returns when opencode api exits, even if a child it leaves behind keeps its output open", async () => {
    const s = launchStubs({ opencode: { leavesChild: true } });
    const root = await onePiece("build");
    const began = Date.now();
    const r = await launch(root, "piece", s);
    expect(r.code, r.stderr).toBe(0);
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(node(root, "piece").session_id).toMatch(SES);
  });

  test("a launch from a subfolder still puts the worktree under the repo root and runs opencode there", async () => {
    const s = launchStubs();
    const root = await onePiece("build");
    const sub = join(root, "src");
    mkdirSync(sub);
    expect((await launch(sub, "piece", s)).code).toBe(0);
    expect(s.calls("opencode").map((c) => c.cwd)).toEqual([worktreeDir(root, "piece"), worktreeDir(root, "piece")]);
  });

  test("a session the service will not create makes launch exit 1 and returns the piece to queued, so it can be launched again", async () => {
    for (const mode of ["build", "discuss"] as const) {
      const root = await onePiece(mode);
      const s = launchStubs({ opencode: { failCreate: true, failMessage: "Provider anthropic is not configured" } });
      const r = await launch(root, "piece", s);
      expect(r.code).toBe(1);
      expect(r.stderr).toBe("atree: opencode api post /api/session failed: Provider anthropic is not configured\n");
      expect(prompts(s)).toEqual([]);
      expect(s.calls("tmux")).toEqual([]);
      expect(node(root, "piece")).toMatchObject({ status: "queued", session_id: null });
      const again = launchStubs();
      expect((await launch(root, "piece", again)).code).toBe(0);
      expect(node(root, "piece")).toMatchObject({ status: "building", session_id: "ses_test1" });
    }
  });

  test("a prompt the service refuses deletes the session it made, exits 1, and returns the piece to queued", async () => {
    const s = launchStubs({ opencode: { failPrompt: true, failMessage: "model not found" } });
    const root = await onePiece("discuss");
    const r = await launch(root, "piece", s);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/opencode api post \/api\/session\/ses_test1\/prompt failed: model not found/);
    expect(s.api().filter((c) => c.method === "delete").map((c) => c.path)).toEqual(["/api/session/ses_test1"]);
    expect(s.calls("tmux")).toEqual([]);
    expect(node(root, "piece")).toMatchObject({ status: "queued", session_id: null });

    // The relaunch reuses the worktree the failed launch made.
    writeFileSync(join(worktreeDir(root, "piece"), "kept.txt"), "x");
    s.set({});
    expect((await launch(root, "piece", s)).code).toBe(0);
    expect(existsSync(join(worktreeDir(root, "piece"), "kept.txt"))).toBe(true);
    expect(node(root, "piece")).toMatchObject({ status: "building", session_id: "ses_test2" });
  });

  test("launching twice in a row starts one session", async () => {
    for (const mode of ["build", "discuss"] as const) {
      const s = launchStubs();
      const root = await onePiece(mode);
      expect((await launch(root, "piece", s)).code).toBe(0);
      const again = await launch(root, "piece", s);
      expect(again.code).toBe(1);
      expect(again.stderr).toMatch(/"piece" is building/);
      expect(creates(s)).toHaveLength(1);
    }
  });

  test("ATREE_MODEL picks the session's model, and one that is not provider/model fails the launch", async () => {
    const s = launchStubs();
    const root = await onePiece("build");
    expect((await launch(root, "piece", s, { ATREE_MODEL: "anthropic/claude-opus-5-5#high" })).code).toBe(0);
    expect(creates(s)[0]!.data).toMatchObject({ model: { providerID: "anthropic", id: "claude-opus-5-5", variant: "high" } });

    const other = await onePiece("build");
    expect((await launch(other, "piece", s, { ATREE_MODEL: "openai/gpt-6" })).code).toBe(0);
    expect(creates(s)[1]!.data).toMatchObject({ model: { providerID: "openai", id: "gpt-6" } });
    expect(creates(s)[1]!.data).not.toHaveProperty("model.variant");

    const plain = await onePiece("build");
    expect((await launch(plain, "piece", s, { ATREE_MODEL: "  " })).code).toBe(0);
    expect(creates(s)[2]!.data).not.toHaveProperty("model");

    const bad = await onePiece("build");
    const r = await launch(bad, "piece", s, { ATREE_MODEL: "opus" });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/ATREE_MODEL must look like provider\/model/);
    expect(node(bad, "piece")).toMatchObject({ status: "queued", session_id: null });
    expect(creates(s)).toHaveLength(3);
  });

  test("opencode runs without what ties the caller to its session or terminal, and keeps its provider settings", async () => {
    const nested = { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", OPENCODE_SESSION_ID: "ses_caller", TMUX_PANE: "%3", ANTHROPIC_API_KEY: "k" };
    const tied = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "OPENCODE_SESSION_ID", "TMUX", "TMUX_PANE"];
    for (const mode of ["build", "discuss"] as const) {
      const s = launchStubs();
      const root = await onePiece(mode);
      const r = await launch(root, "piece", s, nested);
      expect(r.code, r.stderr).toBe(0);
      for (const call of s.calls("opencode")) {
        expect(call.envKeys.filter((k) => tied.includes(k))).toEqual([]);
        expect(call.envKeys).toContain("ANTHROPIC_API_KEY");
      }
      // tmux needs $TMUX to find the user's session.
      if (mode === "discuss") {
        const [window] = s.calls("tmux");
        expect(window!.envKeys).toContain("TMUX");
        expect(window!.envKeys.filter((k) => ["CLAUDECODE", "OPENCODE_SESSION_ID"].includes(k))).toEqual([]);
      }
    }
  });
});

describe("ensureWorktree", () => {
  const exclude = (root: string) => readFileSync(join(root, ".git", "info", "exclude"), "utf8");
  const EXCLUDED = "/.atree/worktrees/";

  test("adds the piece's worktree at .atree/worktrees/<id> on branch atree/<id> from HEAD", async () => {
    const root = tempRepo();
    git(root, "commit", "-q", "--allow-empty", "--no-verify", "-m", "second");
    const dir = await ensureWorktree(root, "piece" as NodeId, ENV);
    expect(dir).toBe(worktreeDir(root, "piece"));
    expect(branchFor("piece" as NodeId)).toBe("atree/piece");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("atree/piece");
    expect(git(dir, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "HEAD"));
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
  });

  test("keeps .atree/worktrees/ out of git status, adding the exclude line once", async () => {
    const root = tempRepo();
    await ensureWorktree(root, "a" as NodeId, ENV);
    await ensureWorktree(root, "b" as NodeId, ENV);
    await ensureWorktree(root, "a" as NodeId, ENV);
    expect(exclude(root).split("\n").filter((l) => l === EXCLUDED)).toHaveLength(1);
    expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  test("adds the exclude line on a line of its own, and creates the exclude file when there is none", async () => {
    const root = tempRepo();
    writeFileSync(join(root, ".git", "info", "exclude"), "*.log");
    await ensureWorktree(root, "a" as NodeId, ENV);
    expect(exclude(root)).toBe(`*.log\n${EXCLUDED}\n`);

    const bare = tempRepo();
    rmSync(join(bare, ".git", "info"), { recursive: true, force: true });
    await ensureWorktree(bare, "a" as NodeId, ENV);
    expect(exclude(bare)).toBe(`${EXCLUDED}\n`);
  });

  test("refuses a repo with no commits, saying so, and leaves the piece queued", async () => {
    const root = tempDir();
    git(root, "init", "-q", "-b", "main");
    await expect(ensureWorktree(root, "piece" as NodeId, ENV)).rejects.toThrow("the repo has no commits yet");
    expect(existsSync(worktreeDir(root, "piece"))).toBe(false);

    const s = launchStubs();
    await ok(root, ["init", "Empty"]);
    await ok(root, ["add", "piece", "--title", "Piece", "--mode", "build"]);
    const r = await cli(root, ["launch", "piece"], undefined, s.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("the repo has no commits yet");
    expect(node(root, "piece").status).toBe("queued");
    expect(s.calls("opencode"), "no session is created").toEqual([]);
  });

  test("reuses the worktree a relaunched piece already has", async () => {
    const root = tempRepo();
    const dir = await ensureWorktree(root, "piece" as NodeId, ENV);
    writeFileSync(join(dir, "work.txt"), "in progress");
    expect(await ensureWorktree(root, "piece" as NodeId, ENV)).toBe(dir);
    expect(readFileSync(join(dir, "work.txt"), "utf8")).toBe("in progress");
  });

  test("reuses the piece's branch, and what is on it, when its worktree was removed", async () => {
    const root = tempRepo();
    const dir = await ensureWorktree(root, "piece" as NodeId, ENV);
    writeFileSync(join(dir, "built.txt"), "x");
    git(dir, "add", "built.txt");
    git(dir, "commit", "-q", "--no-verify", "-m", "built");
    const tip = git(dir, "rev-parse", "HEAD");
    git(root, "worktree", "remove", dir);
    expect(existsSync(dir)).toBe(false);
    expect(await ensureWorktree(root, "piece" as NodeId, ENV)).toBe(dir);
    expect(git(dir, "rev-parse", "HEAD")).toBe(tip);
    expect(existsSync(join(dir, "built.txt"))).toBe(true);
  });

  test("fails with git's reason outside a repo", async () => {
    const root = tempRepo();
    rmSync(join(root, ".git"), { recursive: true });
    await expect(ensureWorktree(root, "piece" as NodeId, ENV)).rejects.toThrow(/git rev-parse failed/);
  });
});

describe("what earlier pieces decided reaches the session", () => {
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

  test("the launch prompt has the summary of each done piece it waits on: dependencies, children, and a head's children", async () => {
    const s = launchStubs();
    const root = await plan();
    const r = await launch(root, "target", s);
    expect(r.code, r.stderr).toBe(0);
    const prompt = promptText(prompts(s)[0]!);
    expect(prompt).toContain("What earlier pieces decided");
    for (const id of ["dep", "g1", "part"]) {
      expect(prompt).toContain(`${id} (Title of ${id})`);
      expect(prompt).toContain(`${id} decided this.`);
    }
    expect(prompt).not.toContain("other decided this.");
    expect(prompt).not.toContain("g2 (");
    expect(store.readTold(root, "target" as NodeId).sort()).toEqual(["dep", "g1", "g2", "part"]);
  });

  test("a done after launch tells the session only what the launch prompt did not say", async () => {
    const s = launchStubs();
    const root = await plan();
    expect((await launch(root, "target", s)).code).toBe(0);
    await ok(root, ["add", "late", "--title", "Late part", "--mode", "build", "--parent", "target"]);
    const r = await cli(root, ["done", "late", "--summary", "late decided this."], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("atree: told target that late finished");
    const told = prompts(s).slice(1);
    expect(told).toHaveLength(1);
    expect(told[0]!.data).toMatchObject({ delivery: "queue" });
    expect(promptText(told[0]!)).toContain("late decided this.");
    expect(promptText(told[0]!)).not.toContain("dep decided this.");
  });

  test("a piece with nothing decided before it gets no such section", async () => {
    const s = launchStubs();
    const root = await onePiece("build");
    expect((await launch(root, "piece", s)).code).toBe(0);
    expect(promptText(prompts(s)[0]!)).not.toContain("What earlier pieces decided");
  });

  test("the prompt says how to finish with a summary and how to split the piece", async () => {
    for (const mode of ["build", "discuss"] as const) {
      const s = launchStubs();
      const root = await onePiece(mode);
      expect((await launch(root, "piece", s)).code).toBe(0);
      const prompt = promptText(prompts(s)[0]!);
      expect(prompt).toContain('atree done piece --summary "');
      expect(prompt).toMatch(/atree add <child-id> --parent piece --mode discuss\|build --title .* --brief /);
      expect(prompt).toContain("atree depends");
      expect(prompt).toContain("atree launch");
    }
  });
});

describe("done tells the sessions that wait on a piece", () => {
  /** A running discuss piece, `policy`, that split itself into `backoff` and `drops`. Its session is ses_test1. */
  async function splitPiece(s: LaunchStubs): Promise<string> {
    const root = await onePiece("discuss");
    await ok(root, ["add", "policy", "--title", "Retry policy", "--mode", "discuss"]);
    expect((await launch(root, "policy", s)).code).toBe(0);
    await ok(root, ["add", "backoff", "--title", "Backoff curve", "--mode", "build", "--parent", "policy"]);
    await ok(root, ["add", "drops", "--title", "When to drop", "--mode", "build", "--parent", "policy"]);
    return root;
  }
  const done = (root: string, s: LaunchStubs, ...args: string[]) => cli(root, ["done", ...args], undefined, s.env);
  const toldPrompts = (s: LaunchStubs) => prompts(s).filter((c) => (c.data as { delivery: string }).delivery === "queue");

  test("a queued prompt reaches the waiting session, with each finished piece's summary, once", async () => {
    const s = launchStubs();
    const root = await splitPiece(s);
    const sid = node(root, "policy").session_id!;

    const first = await done(root, s, "backoff", "--summary", "Backoff doubles from 1s to 1h.\nThe table is in src/backoff.ts.");
    expect(first).toEqual({ code: 0, stdout: "atree: told policy that backoff finished\n", stderr: "" });
    const [told] = toldPrompts(s);
    expect(told!.path).toBe(`/api/session/${sid}/prompt`);
    expect(told!.cwd).toBe(root);
    const text = promptText(told!);
    expect(text).toContain("atree: pieces that policy waits on have finished.");
    expect(text).toContain("backoff (Backoff curve) is done. Its summary:\nBackoff doubles from 1s to 1h.\nThe table is in src/backoff.ts.");
    expect(text).toMatch(/Carry on with policy .*Do not just acknowledge it\./);
    expect(text).not.toContain("drops");
    expect(store.readTold(root, "policy" as NodeId)).toContain("backoff");

    const second = await done(root, s, "drops");
    expect(second.stdout).toBe("atree: told policy that drops finished\n");
    const last = promptText(toldPrompts(s)[1]!);
    expect(last).toContain("drops (When to drop) is done. It left no summary.");
    expect(last).not.toContain("backoff");
    expect(toldPrompts(s)).toHaveLength(2);
  });

  test("a session that needs you is told too; a piece with no session, a done piece and one that does not wait are not", async () => {
    const s = launchStubs();
    const root = await onePiece("build");
    for (const id of ["waiting", "idle", "finished", "unrelated"]) await ok(root, ["add", id, "--title", id, "--mode", "build"]);
    for (const id of ["waiting", "idle", "finished"]) await ok(root, ["depends", id, "piece"]);
    await startedIn(root, "waiting", "ses_waiting", "needs_you");
    await startedIn(root, "finished", "ses_finished");
    await ok(root, ["done", "finished"]);
    await startedIn(root, "unrelated", "ses_unrelated");
    const r = await done(root, s, "piece");
    expect(r).toMatchObject({ code: 0, stdout: "atree: told waiting that piece finished\n", stderr: "" });
    expect(toldPrompts(s).map((c) => c.path)).toEqual(["/api/session/ses_waiting/prompt"]);
  });

  test("a head's last child reaches the sessions that wait on the head", async () => {
    const s = launchStubs();
    const root = await onePiece("build");
    await ok(root, ["add", "store", "--kind", "head", "--title", "Store"]);
    await ok(root, ["add", "table", "--title", "Deliveries table", "--mode", "build", "--parent", "store"]);
    await ok(root, ["depends", "piece", "store"]);
    await startedIn(root, "piece", "ses_piece");
    const r = await done(root, s, "table", "--summary", "Deliveries live in the deliveries table.");
    expect(r.stdout).toContain("atree: told piece that table finished");
    expect(promptText(toldPrompts(s)[0]!)).toContain("table (Deliveries table) is done. Its summary:\nDeliveries live in the deliveries table.");
  });

  test("a prompt the service refuses leaves done done, says so, and the piece is told with the next done", async () => {
    const s = launchStubs();
    const root = await splitPiece(s);
    s.set({ failPrompt: "queue", failMessage: "the service is restarting" });
    const r = await done(root, s, "backoff", "--summary", "Backoff doubles.");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(
      `atree: could not tell policy that backoff finished: opencode api post /api/session/${node(root, "policy").session_id}/prompt failed: the service is restarting\n`,
    );
    expect(node(root, "backoff").status).toBe("done");
    expect(store.readTold(root, "policy" as NodeId)).not.toContain("backoff");

    s.set({});
    const next = await done(root, s, "drops");
    expect(next.stdout).toBe("atree: told policy that backoff, drops finished\n");
    const text = promptText(toldPrompts(s).at(-1)!);
    expect(text).toContain("Backoff doubles.");
    expect(text).toContain("drops (When to drop)");
  });

  test("with no opencode to run, done still succeeds", async () => {
    const s = launchStubs();
    const root = await splitPiece(s);
    const r = await cli(root, ["done", "backoff"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/^atree: could not tell policy that backoff finished: .*opencode is not stubbed in this test/);
    expect(node(root, "backoff").status).toBe("done");
  });
});

describe("the plugin's skills", () => {
  test("every skill has name and description frontmatter, and the plugin reads them", () => {
    const skills = readSkills(join(PLUGIN, "skills"));
    expect(skills.map((s) => s.id).sort()).toEqual(["atree", "atree-plan"]);
    for (const skill of skills) {
      expect(skill.name, skill.id).toBe(skill.id);
      expect(skill.description, skill.id).toMatch(/^\S/);
      expect(skill.path).toBe(join(PLUGIN, "skills", skill.id, "SKILL.md"));
      expect(skill.content, skill.id).not.toMatch(/^---/);
    }
  });

  test("the atree skill runs atree open", () => {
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

  test("starts a ready build piece in the background and a ready discuss piece in tmux, as atree launch does", async () => {
    const { root, s, port, good } = await serve();
    const build = await post(port, "/launch/delivery-store", good);
    expect(build).toEqual({
      status: 200,
      body: { note: "atree: started delivery-store in the background (session ses_test1); see it with atree goto delivery-store" },
    });
    expect(creates(s).map((c) => (c.data as { title: string }).title)).toEqual(["delivery-store"]);
    expect(node(root, "delivery-store")).toMatchObject({ status: "building", session_id: "ses_test1" });

    const discuss = await post(port, "/launch/retry-policy", good);
    expect(discuss).toEqual({ status: 200, body: { note: "atree: started retry-policy (session ses_test2); it is in tmux window retry-policy" } });
    expect(s.calls("tmux").at(-1)!.argv.slice(-4)).toEqual(["opencode", "-s", "ses_test2", worktreeDir(root, "retry-policy")]);
    expect(node(root, "retry-policy")).toMatchObject({ status: "building", session_id: "ses_test2" });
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
    expect(s.calls("opencode")).toEqual([]);
    expect(s.calls("tmux")).toEqual([]);
    expect(node(root, "delivery-store").status).toBe("queued");
  });

  test("answers 409 with launch's reason for a piece that cannot start, and 400 for a bad id", async () => {
    const { s, port, good } = await serve();
    expect(await post(port, "/launch/delivery-worker", good)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/waits on/) } });
    expect(await post(port, "/launch/webhooks", good)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/is a head/) } });
    expect(await post(port, "/launch/missing", good)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/unknown id/) } });
    expect(await post(port, "/launch/Bad_Id", good)).toMatchObject({ status: 400 });
    expect(s.calls("opencode")).toEqual([]);
    expect((await post(port, "/launch/delivery-store", good)).status).toBe(200);
    expect(await post(port, "/launch/delivery-store", good)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/is building/) } });
    expect(creates(s)).toHaveLength(1);
  });

  test("a start that fails answers 500 with what the service said, and the piece is queued again", async () => {
    const { root, port, good } = await serve({ opencode: { failCreate: true, failMessage: "Provider anthropic is not configured" } });
    expect(await post(port, "/launch/delivery-store", good)).toEqual({
      status: 500,
      body: { error: "opencode api post /api/session failed: Provider anthropic is not configured" },
    });
    expect(node(root, "delivery-store")).toMatchObject({ status: "queued", session_id: null });
  });
});
