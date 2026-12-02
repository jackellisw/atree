import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { AskId } from "../src/schema.js";
import * as store from "../src/store.js";
import { type LaunchStubs, cli, graphPath, launchStubs, node, ok, readActivity, tempRepo, worktreeDir } from "./helpers.js";

const LEAD = "ses_lead1";

/** A plan with build pieces a and b, both started, so a runs as ses_test1 and b as ses_test2. */
async function started(s: LaunchStubs, ...ids: string[]): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const id of ["a", "b", "c"]) await ok(root, ["add", id, "--title", `Title of ${id}`, "--mode", "build"]);
  for (const id of ids) expect((await cli(root, ["launch", id], undefined, s.env)).code).toBe(0);
  return root;
}

function setLead(root: string, session: string): void {
  const g = JSON.parse(readFileSync(graphPath(root), "utf8"));
  writeFileSync(graphPath(root), JSON.stringify({ ...g, lead_session_id: session }));
}

const prompts = (s: LaunchStubs) =>
  s
    .api()
    .filter((c) => c.method === "post" && c.path.endsWith("/prompt") && (c.data as { delivery: string }).delivery === "queue")
    .map((c) => ({ session: decodeURIComponent(c.path.split("/")[3]!), text: (c.data as { text: string }).text }));

const askIdIn = (out: string) => AskId.parse(/\(ask ([a-z0-9-]+)\)/.exec(out)![1]);

describe("atree ask", () => {
  test("a piece asks another piece: the question is stored, logged and queued to that piece's session", async () => {
    const s = launchStubs();
    const root = await started(s, "a", "b");
    const r = await cli(worktreeDir(root, "a"), ["ask", "b", "Which port does the server use?"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    const id = askIdIn(r.stdout);
    expect(store.readAsk(root, id)).toMatchObject({ from: "a", to: "b", question: "Which port does the server use?", answer: null });
    const sent = prompts(s);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.session).toBe("ses_test2");
    expect(sent[0]!.text).toContain("Which port does the server use?");
    expect(sent[0]!.text).toContain(`atree answer ${id}`);
    expect(store.readLog(root).filter((e) => e.kind === "asked")).toMatchObject([{ id: "a", to: "b", data: { ask: id } }]);
    expect(node(root, "a").status).toBe("building");
  });

  test("a piece asks the lead: the question goes to the lead session", async () => {
    const s = launchStubs();
    const root = await started(s, "a");
    setLead(root, LEAD);
    const r = await cli(worktreeDir(root, "a"), ["ask", "lead", "Should b own the schema?"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(prompts(s)).toMatchObject([{ session: LEAD }]);
    expect(store.readLog(root).find((e) => e.kind === "asked")).toMatchObject({ id: "a", to: "lead" });
    expect(node(root, "a").status).toBe("building");
  });

  test("with no lead running, the question goes to the user and the asker needs you", async () => {
    const s = launchStubs();
    const root = await started(s, "a");
    const r = await cli(worktreeDir(root, "a"), ["ask", "lead", "Which database?"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("no lead session is running");
    expect(prompts(s)).toEqual([]);
    expect(node(root, "a").status).toBe("needs_you");
    expect(readActivity(root, "a")?.text).toContain("Which database?");
    const id = askIdIn(r.stdout);
    expect(store.readAsk(root, id)).toMatchObject({ from: "a", to: "lead" });
    const log = store.readLog(root);
    expect(log.find((e) => e.kind === "asked")).toMatchObject({ id: "a", to: "user", data: { asked: "lead" } });
    expect(log.find((e) => e.kind === "status" && e.id === "a" && e.data?.to === "needs_you")).toBeDefined();
  });

  test("a piece with no session cannot be asked, so the user is", async () => {
    const s = launchStubs();
    const root = await started(s, "a");
    const r = await cli(worktreeDir(root, "a"), ["ask", "c", "Is c starting soon?"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("c has no session");
    expect(prompts(s)).toEqual([]);
    expect(node(root, "a").status).toBe("needs_you");
  });

  test("a question the service refuses goes to the user", async () => {
    const s = launchStubs();
    const root = await started(s, "a", "b");
    s.set({ failPrompt: "queue", failMessage: "session gone" });
    const r = await cli(worktreeDir(root, "a"), ["ask", "b", "Still there?"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("session gone");
    expect(node(root, "a").status).toBe("needs_you");
  });

  test("the lead asks the user about a piece: that piece needs you", async () => {
    const s = launchStubs();
    const root = await started(s, "a");
    setLead(root, LEAD);
    const r = await cli(root, ["ask", "user", "Merge a as is?", "--about", "a"], undefined, { ...s.env, OPENCODE_SESSION_ID: LEAD });
    expect(r.code, r.stderr).toBe(0);
    const id = askIdIn(r.stdout);
    expect(store.readAsk(root, id)).toMatchObject({ from: "lead", to: "user", about: "a" });
    expect(node(root, "a").status).toBe("needs_you");
    expect(prompts(s)).toEqual([]);
    expect(store.readLog(root).find((e) => e.kind === "asked")).toMatchObject({ id: "a", to: "user" });
  });

  test("--about is only for the lead asking the user", async () => {
    const s = launchStubs();
    const root = await started(s, "a", "b");
    const r = await cli(worktreeDir(root, "a"), ["ask", "user", "Hm?", "--about", "b"], undefined, s.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--about is for the lead");
  });

  test("outside a piece and not the lead, ask says to name who asks", async () => {
    const s = launchStubs();
    const root = await started(s, "a");
    const r = await cli(root, ["ask", "a", "Who am I?"], undefined, s.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--from");
  });
});

describe("atree answer", () => {
  test("the answer reaches the asking piece as a queued message and is logged", async () => {
    const s = launchStubs();
    const root = await started(s, "a", "b");
    const asked = await cli(worktreeDir(root, "a"), ["ask", "b", "Which port?"], undefined, s.env);
    const id = askIdIn(asked.stdout);
    const r = await cli(worktreeDir(root, "b"), ["answer", id, "4317"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    const sent = prompts(s);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.session).toBe("ses_test1");
    expect(sent[1]!.text).toContain("Which port?");
    expect(sent[1]!.text).toContain("4317");
    expect(store.readAsk(root, id)?.answer?.text).toBe("4317");
    expect(store.readLog(root).find((e) => e.kind === "answered")).toMatchObject({ id: "b", to: "a", data: { ask: id } });
    const again = await cli(root, ["answer", id, "4318"], undefined, s.env);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already answered");
  });

  test("the user answers the lead's question", async () => {
    const s = launchStubs();
    const root = await started(s, "a");
    setLead(root, LEAD);
    const asked = await cli(root, ["ask", "a", "Done yet?"], undefined, { ...s.env, OPENCODE_SESSION_ID: LEAD });
    expect(asked.code, asked.stderr).toBe(0);
    expect(prompts(s)).toMatchObject([{ session: "ses_test1" }]);
    const id = askIdIn(asked.stdout);
    expect((await cli(root, ["answer", id, "Nearly"], undefined, s.env)).code).toBe(0);
    expect(prompts(s)[1]).toMatchObject({ session: LEAD });
    expect(store.readLog(root).find((e) => e.kind === "answered")).toMatchObject({ id: "a", to: "lead" });
  });

  test("an unknown ask id is refused", async () => {
    const s = launchStubs();
    const root = await started(s);
    const r = await cli(root, ["answer", "a-000000", "x"], undefined, s.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('no question "a-000000"');
  });
});
