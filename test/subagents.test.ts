import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { SubagentEvent } from "../src/hooks.js";
import type { SessionId } from "../src/schema.js";
import { applySubagent } from "../src/subagents.js";
import { freePort, ok, post, psReply, recordIn, recorded, sessionStubs, startServe, startedIn, stopServe, tempRepo, tmuxReply } from "./helpers.js";

const S1 = "ses_1111aaaa";
const CHILD = "ses_child1" as SessionId;
const OTHER = "ses_child2" as SessionId;
const T = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

const sub = (session_id: SessionId, title: string, state: SubagentEvent["state"]): SubagentEvent => ({ kind: "subagent", session_id, title, state });

async function repoWith(...ids: string[]): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const id of ids) await ok(root, ["add", id, "--title", id, "--mode", "build"]);
  return root;
}

const subagentsOf = (root: string, id: string): unknown => {
  const file = join(root, ".atree", "subagents", `${id}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
};

describe("applySubagent", () => {
  test("a new subagent is added at the end; a known one takes the state and time and keeps when it started", () => {
    const one = applySubagent([], sub(CHILD, "Explore", "running"), T(1));
    expect(one).toEqual([{ session_id: CHILD, title: "Explore", state: "running", started_at: T(1), at: T(1) }]);
    const two = applySubagent(one, sub(OTHER, "Review", "running"), T(2));
    expect(applySubagent(two, sub(CHILD, "Explore", "finished"), T(3))).toEqual([
      { session_id: CHILD, title: "Explore", state: "finished", started_at: T(1), at: T(3) },
      { session_id: OTHER, title: "Review", state: "running", started_at: T(2), at: T(2) },
    ]);
  });

  test("an event older than the one kept changes nothing; an empty title keeps the one known", () => {
    const done = applySubagent(applySubagent([], sub(CHILD, "Explore", "running"), T(1)), sub(CHILD, "Explore", "finished"), T(5));
    expect(applySubagent(done, sub(CHILD, "Explore", "running"), T(4))).toBe(done);
    expect(applySubagent(done, sub(CHILD, "", "running"), T(6))).toMatchObject([{ title: "Explore", state: "running", at: T(6) }]);
  });
});

describe("record subagents", () => {
  test("a piece's subagents land in .atree/subagents/<id>.json as they start and finish", async () => {
    const root = await repoWith("a", "b");
    await startedIn(root, "a", S1);
    await recordIn(root, "a", S1, sub(CHILD, "Find the callers", "running"), T(1));
    await recordIn(root, "a", S1, sub(OTHER, "Review", "running"), T(2));
    await recordIn(root, "a", S1, sub(CHILD, "Find the callers", "finished"), T(3));
    expect(subagentsOf(root, "a")).toEqual([
      { session_id: CHILD, title: "Find the callers", state: "finished", started_at: T(1), at: T(3) },
      { session_id: OTHER, title: "Review", state: "running", started_at: T(2), at: T(2) },
    ]);
    expect(subagentsOf(root, "b")).toBeNull();
  });

  test("a subagent of a session of no piece is not recorded", async () => {
    const root = await repoWith("a");
    await ok(root, ["record"], recorded(S1, root, sub(CHILD, "Explore", "running"), T(1)));
    expect(existsSync(join(root, ".atree", "subagents"))).toBe(false);
  });
});

describe("POST /goto/<id>?session=<subagent>", () => {
  const servers: ChildProcess[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServe));
  });

  /** api runs in a tmux window named after it; its session started the subagent CHILD. */
  async function serve(tools: (root: string) => Parameters<typeof sessionStubs>[0]) {
    const root = await repoWith("api");
    await startedIn(root, "api", S1);
    await recordIn(root, "api", S1, sub(CHILD, "Explore", "running"));
    const s = sessionStubs(tools(root));
    const port = await freePort();
    servers.push(await startServe(root, port, s.env));
    const good = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "x-atree": "goto" };
    return { root, s, port, good };
  }
  test("opens the subagent's own session in a new terminal, not the piece's tmux window", async () => {
    const { root, s, port, good } = await serve((root) => ({
      tmux: tmuxReply([["=work:1", "work", "api", root]], [[700, "/dev/pts/3", "work", 1]]),
      ps: psReply([]),
      "xdg-terminal-exec": {},
    }));
    expect(await post(port, "/goto/api", good), "the piece's own session is its tmux window").toMatchObject({ status: 200, body: { result: "found" } });
    expect(await post(port, `/goto/api?session=${CHILD}`, good)).toEqual({ status: 200, body: { result: "opened", command: `opencode -s ${CHILD} ${root}` } });
    await expect.poll(() => s.calls("xdg-terminal-exec").map((c) => c.argv)).toEqual([["opencode", "-s", CHILD, root]]);
  });

  test("opens it as a Desktop tab with ?in=desktop", async () => {
    const { s, port, good } = await serve(() => ({
      tmux: tmuxReply([]),
      ps: psReply([[500, 1, "?", "/usr/lib/opencode-desktop/ai.opencode"]]),
      opencode: {},
    }));
    expect(await post(port, `/goto/api?in=desktop&session=${CHILD}`, good)).toEqual({
      status: 200,
      body: { result: "focused", window: "desktop", note: "Opened Explore in OpenCode Desktop." },
    });
    expect(s.api().filter((c) => c.path === "/api/rpc/atree/open")).toEqual([expect.objectContaining({ data: { input: { sessionID: CHILD } } })]);
  });

  test("only opens a session the piece recorded as its subagent", async () => {
    const { s, port, good } = await serve(() => ({ tmux: tmuxReply([]), ps: psReply([]), "xdg-terminal-exec": {} }));
    expect(await post(port, `/goto/api?session=${OTHER}`, good)).toEqual({ status: 404, body: { error: `api recorded no subagent ${OTHER}` } });
    expect(await post(port, "/goto/api?session=not-a-session", good)).toMatchObject({ status: 400 });
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });
});
