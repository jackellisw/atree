import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import RULES from "../docs/lead.md";
import * as store from "../src/store.js";
import { type LaunchStubs, cli, git, launchStubs, node, ok, readGraph, tempRepo, worktreeDir } from "./helpers.js";

/** A plan with build pieces a and b; `launched` are started, so the first runs as ses_test1. */
async function plan(s: LaunchStubs, check: string | null, ...launched: string[]): Promise<string> {
  const root = tempRepo();
  // The gate's merge commits need a committer; the tests' git has no global config.
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@example.com");
  await ok(root, ["init", "Feature"]);
  if (check !== null) await ok(root, ["config", "--check", check]);
  for (const id of ["a", "b"]) await ok(root, ["add", id, "--title", `Title of ${id}`, "--mode", "build"]);
  for (const id of launched) expect((await cli(root, ["launch", id], undefined, s.env)).code).toBe(0);
  return root;
}

const lead = (root: string, s: LaunchStubs, action: "start" | "stop") => cli(root, ["lead", action], undefined, s.env);
const leadId = (root: string) => (readGraph(root) as { lead_session_id?: string }).lead_session_id;

type Sent = { session: string; delivery: string; text: string; cwd: string };
const prompts = (s: LaunchStubs): Sent[] =>
  s
    .api()
    .filter((c) => c.method === "post" && c.path.endsWith("/prompt"))
    .map((c) => {
      const data = c.data as { text: string; delivery: string };
      return { session: decodeURIComponent(c.path.split("/")[3]!), delivery: data.delivery, text: data.text, cwd: c.cwd };
    });

function commitFile(dir: string, file: string, text: string): void {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-q", "--no-verify", "-m", `add ${file}`);
}

describe("atree lead", () => {
  test("start opens one session in the repo root with docs/lead.md and the plan's status, and records it", async () => {
    const s = launchStubs();
    const root = await plan(s, null, "a");
    const r = await lead(root, s, "start");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("started the lead (session ses_test2)");
    expect(leadId(root)).toBe("ses_test2");

    const created = s.api().filter((c) => c.method === "post" && c.path === "/api/session");
    expect(created.at(-1)).toMatchObject({ data: { title: "lead", location: { directory: root }, metadata: { atree: { lead: true } } } });
    const first = prompts(s).filter((p) => p.session === "ses_test2");
    expect(first).toHaveLength(1);
    expect(first[0]!.delivery).toBe("steer");
    expect(first[0]!.text).toContain(RULES.trim());
    expect(first[0]!.text).toContain("- a (Title of a); build, building");
    expect(first[0]!.text).toContain("- b (Title of b); build, queued");
    expect(store.readLog(root).find((e) => e.kind === "started" && e.to === "lead")).toMatchObject({ data: { session_id: "ses_test2" } });

    const again = await lead(root, s, "start");
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("the lead is already running (session ses_test2)");
    expect(leadId(root)).toBe("ses_test2");
  });

  test("a start whose prompt fails deletes the session and records no lead", async () => {
    const s = launchStubs({ opencode: { failPrompt: "steer" } });
    const root = await plan(s, null);
    const r = await lead(root, s, "start");
    expect(r.code).toBe(1);
    expect(leadId(root)).toBeUndefined();
    expect(s.api().some((c) => c.method === "delete" && c.path === "/api/session/ses_test1")).toBe(true);
  });

  test("stop ends the session and clears it, so questions go to the user again", async () => {
    const s = launchStubs();
    const root = await plan(s, null, "a");
    expect((await lead(root, s, "start")).code).toBe(0);
    const r = await lead(root, s, "stop");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("stopped the lead (session ses_test2)");
    expect(leadId(root)).toBeUndefined();
    expect(s.api().some((c) => c.method === "delete" && c.path === "/api/session/ses_test2")).toBe(true);

    const asked = await cli(worktreeDir(root, "a"), ["ask", "lead", "Which database?"], undefined, s.env);
    expect(asked.code, asked.stderr).toBe(0);
    expect(asked.stdout).toContain("no lead session is running");
    expect(node(root, "a").status).toBe("needs_you");

    const twice = await lead(root, s, "stop");
    expect(twice.code).toBe(1);
    expect(twice.stderr).toContain("no lead is running");
  });

  test("a question to the lead reaches the lead's session", async () => {
    const s = launchStubs();
    const root = await plan(s, null, "a");
    expect((await lead(root, s, "start")).code).toBe(0);
    const r = await cli(worktreeDir(root, "a"), ["ask", "lead", "Should b own the schema?"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    const queued = prompts(s).filter((p) => p.delivery === "queue");
    expect(queued).toHaveLength(1);
    expect(queued[0]!.session).toBe("ses_test2");
    expect(queued[0]!.text).toContain("Should b own the schema?");
    expect(node(root, "a").status).toBe("building");
  });

  test("a failed check goes to the lead as a queued message, with the report and the count of failed dones", async () => {
    const s = launchStubs();
    const root = await plan(s, "echo 'test 3 failed: boom' >&2; exit 3", "a");
    expect((await lead(root, s, "start")).code).toBe(0);
    commitFile(worktreeDir(root, "a"), "a.txt", "a\n");

    for (const time of [1, 2]) {
      const r = await cli(worktreeDir(root, "a"), ["done", "a"], undefined, s.env);
      expect(r.code).toBe(1);
      const reports = prompts(s).filter((p) => p.delivery === "queue");
      expect(reports).toHaveLength(time);
      const report = reports.at(-1)!;
      expect(report.session).toBe("ses_test2");
      expect(report.text).toContain("piece a (Title of a) failed the check on atree done");
      expect(report.text).toContain(`It has failed atree done ${time} time`);
      expect(report.text).toContain("test 3 failed: boom");
    }
    const told = store.readLog(root).filter((e) => e.kind === "told");
    expect(told).toMatchObject([
      { id: "a", to: "lead", data: { reason: "check", failed: 1 } },
      { id: "a", to: "lead", data: { reason: "check", failed: 2 } },
    ]);
    expect(node(root, "a").status).toBe("building");
  });

  test("a merge conflict goes to the lead; uncommitted work does not", async () => {
    const s = launchStubs();
    const root = await plan(s, null, "a", "b");
    expect((await lead(root, s, "start")).code).toBe(0);
    commitFile(worktreeDir(root, "a"), "shared.txt", "from a\n");
    commitFile(worktreeDir(root, "b"), "shared.txt", "from b\n");
    expect((await cli(worktreeDir(root, "a"), ["done", "a"], undefined, s.env)).code).toBe(0);

    writeFileSync(join(worktreeDir(root, "b"), "loose.txt"), "x\n");
    expect((await cli(worktreeDir(root, "b"), ["done", "b"], undefined, s.env)).code).toBe(1);
    expect(prompts(s).filter((p) => p.delivery === "queue" && p.session === "ses_test3")).toEqual([]);

    git(worktreeDir(root, "b"), "clean", "-fdq");
    const r = await cli(worktreeDir(root, "b"), ["done", "b"], undefined, s.env);
    expect(r.code).toBe(1);
    const reports = prompts(s).filter((p) => p.delivery === "queue" && p.session === "ses_test3");
    expect(reports).toHaveLength(1);
    expect(reports[0]!.text).toContain("piece b (Title of b) conflicts with the feature branch");
    expect(reports[0]!.text).toContain("shared.txt");
    expect(store.readLog(root).filter((e) => e.kind === "told")).toMatchObject([{ id: "b", to: "lead", data: { reason: "conflict" } }]);
  });
});
