import { describe, expect, test } from "vitest";
import { type Launch, claim, release } from "../src/launch.js";
import { type NodeId, isReady, parseGraph } from "../src/schema.js";
import * as store from "../src/store.js";
import { type LaunchStubs, cli, graphText, launchStubs, node, ok, readGraph, recordIn, startedIn, tempRepo } from "./helpers.js";

const S1 = "ses_plugin1";

const T = "2026-11-27T10:00:00.000Z";
const thread = (id: string, mode = "build") => ({
  id, kind: "thread", title: id, parent: null, depends_on: [], updated_at: T, mode, session_id: null, status: "queued",
});
const head = (id: string) => ({ id, kind: "head", title: id, parent: null, depends_on: [], updated_at: T });
const graph = (extra: Record<string, unknown>) => ({ version: 1, feature: "F", nodes: [thread("a"), thread("b"), head("h")], ...extra });

describe("the build queue in graph.json", () => {
  test("a graph without build_queue or max_builds still parses", () => {
    expect(() => parseGraph(graph({}))).not.toThrow();
  });

  test("build_queue holds existing threads, each once", () => {
    expect(() => parseGraph(graph({ build_queue: ["b", "a"] }))).not.toThrow();
    expect(() => parseGraph(graph({ build_queue: ["nope"] }))).toThrow(/unknown id "nope" in build_queue/);
    expect(() => parseGraph(graph({ build_queue: ["h"] }))).toThrow(/"h" is a head/);
    expect(() => parseGraph(graph({ build_queue: ["a", "a"] }))).toThrow(/"a" is in build_queue twice/);
  });

  test("max_builds is a whole number of 1 or more", () => {
    expect(() => parseGraph(graph({ max_builds: 3 }))).not.toThrow();
    expect(() => parseGraph(graph({ max_builds: 0 }))).toThrow(/max_builds/);
    expect(() => parseGraph(graph({ max_builds: 1.5 }))).toThrow(/max_builds/);
  });
});

async function plan(pieces: [id: string, mode: "build" | "discuss", after?: string][]): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const [id, mode, after] of pieces) {
    await ok(root, ["add", id, "--title", `Title of ${id}`, "--mode", mode]);
    if (after) await ok(root, ["depends", id, after]);
  }
  return root;
}

const run = (root: string, s: LaunchStubs, ...args: string[]) => cli(root, args, undefined, s.env);
/** The pieces whose sessions the stub service created, in order. */
const started = (s: LaunchStubs) => s.api().filter((c) => c.method === "post" && c.path === "/api/session").map((c) => (c.data as { title: string }).title);
const prompts = (s: LaunchStubs) => s.api().filter((c) => c.method === "post" && c.path.endsWith("/prompt"));

describe("atree build and unbuild", () => {
  test("build starts what it can now and keeps the rest in the queue, in the order given", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"], ["c", "build"]]);
    const r = await run(root, s, "build", "c", "a", "b");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("atree: started c (build queue)");
    expect(started(s)).toEqual(["c"]);
    expect(readGraph(root).build_queue).toEqual(["a", "b"]);
    expect(node(root, "c").status).toBe("building");
  });

  test("build --all queues every queued thread in graph order and skips done and started ones", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"], ["c", "build"], ["d", "build"]]);
    await ok(root, ["done", "b"]);
    expect((await run(root, s, "launch", "c")).code).toBe(0);
    const r = await run(root, s, "build", "--all", "--max", "1");
    expect(r.code, r.stderr).toBe(0);
    expect(readGraph(root).build_queue).toEqual(["a", "d"]);
    expect(started(s)).toEqual(["c"]);
  });

  test("build refuses a head, a done piece and a started piece, and changes nothing", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"]]);
    await ok(root, ["add", "h", "--kind", "head", "--title", "H"]);
    await ok(root, ["done", "a"]);
    expect((await run(root, s, "launch", "b")).code).toBe(0);
    const before = graphText(root);
    for (const [id, why] of [["h", /"h" is a head/], ["a", /"a" is done/], ["b", /"b" is building/], ["zz", /unknown id "zz"/]] as const) {
      const r = await run(root, s, "build", id);
      expect(r.code, id).toBe(1);
      expect(r.stderr).toMatch(why);
    }
    const nothing = await run(root, s, "build");
    expect(nothing.code).toBe(1);
    expect(nothing.stderr).toMatch(/name the threads to build/);
    expect(graphText(root)).toBe(before);
  });

  test("building a queued piece again keeps one entry", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"]]);
    await ok(root, ["depends", "b", "a"]);
    await ok(root, ["add", "c", "--title", "C", "--mode", "build"]);
    await ok(root, ["depends", "c", "a"]);
    expect((await run(root, s, "build", "b", "c")).code).toBe(0);
    expect((await run(root, s, "build", "c", "b")).code).toBe(0);
    expect(readGraph(root).build_queue).toEqual(["b", "c"]);
  });

  test("unbuild takes a piece out of the queue", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build", "a"], ["c", "build", "a"]]);
    expect((await run(root, s, "build", "b", "c")).code).toBe(0);
    expect((await run(root, s, "unbuild", "b")).code).toBe(0);
    expect(readGraph(root).build_queue).toEqual(["c"]);
    const again = await run(root, s, "unbuild", "b");
    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/"b" is not in the build queue/);
    expect(readGraph(root).build_queue).toEqual(["c"]);
    const unknown = await run(root, s, "unbuild", "zz");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/unknown id "zz"/);
  });

  test("--max must be a whole number of 1 or more", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"]]);
    for (const max of ["0", "two", "1.5"]) {
      const r = await run(root, s, "build", "a", "--max", max);
      expect(r.code, max).toBe(1);
      expect(r.stderr).toMatch(/--max/);
    }
    expect(started(s)).toEqual([]);
  });

  test("status shows each queued piece's place in the queue", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"], ["c", "build"]]);
    expect((await run(root, s, "build", "--all")).code).toBe(0);
    const status = (await ok(root, ["status"])).stdout;
    expect(status).toMatch(/^b .*in build queue #1/m);
    expect(status).toMatch(/^c .*in build queue #2/m);
    expect(status).toContain("build queue: b, c; 1 of 1 builds running");
  });
});

describe("the pump", () => {
  test("holds build pieces to max_builds and never holds back a discuss piece", async () => {
    const s = launchStubs();
    const root = await plan([["b1", "build"], ["b2", "build"], ["d1", "discuss"], ["b3", "build"]]);
    expect((await run(root, s, "build", "--all")).code).toBe(0);
    expect(started(s).sort()).toEqual(["b1", "d1"]);
    expect(readGraph(root).build_queue).toEqual(["b2", "b3"]);

    const r = await run(root, s, "build", "--max", "2");
    expect(r.code, r.stderr).toBe(0);
    expect(started(s).sort()).toEqual(["b1", "b2", "d1"]);
    expect(readGraph(root)).toMatchObject({ build_queue: ["b3"], max_builds: 2 });
  });

  test("a build piece that needs you still holds its slot", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"]]);
    expect((await run(root, s, "build", "--all")).code).toBe(0);
    await startedIn(root, "a", node(root, "a").session_id!, "needs_you");
    expect(node(root, "a").status).toBe("needs_you");
    expect((await run(root, s, "pump")).code).toBe(0);
    expect(started(s)).toEqual(["a"]);
  });

  test("a build piece being checked holds its slot and is never ready", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"]]);
    expect((await run(root, s, "build", "--all")).code).toBe(0);
    store.update(root, (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === "a" && n.kind === "thread" ? { ...n, status: "checking" as const } : n)) }));
    expect((await run(root, s, "pump")).code).toBe(0);
    expect(started(s)).toEqual(["a"]);
    expect(readGraph(root).build_queue).toEqual(["b"]);
    expect(isReady(store.load(root), "a" as NodeId)).toBe(false);
    // A session event does not move it out of checking; only done does.
    await recordIn(root, "a", node(root, "a").session_id!, { kind: "said", text: "Waiting on the check." });
    expect(node(root, "a").status).toBe("checking");
  });

    test("takes only ready pieces, in queue order", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build", "a"], ["c", "build"], ["d", "build"]]);
    const r = await run(root, s, "build", "--all", "--max", "2");
    expect(r.code, r.stderr).toBe(0);
    expect(started(s)).toEqual(["a", "c"]);
    expect(readGraph(root).build_queue).toEqual(["b", "d"]);
  });

  test("drops an entry that was started by hand or finished while it waited", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"], ["c", "build"], ["d", "build"]]);
    expect((await run(root, s, "build", "--all")).code).toBe(0);
    expect((await run(root, s, "launch", "b")).code).toBe(0);
    await ok(root, ["done", "c"]);
    expect((await run(root, s, "pump")).code).toBe(0);
    expect(readGraph(root).build_queue).toEqual(["d"]);
    expect(started(s)).toEqual(["a", "b"]);
  });

  test("done starts the next ready piece, which is building with its session recorded", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build", "a"], ["c", "build"]]);
    expect((await run(root, s, "build", "--all", "--max", "1")).code).toBe(0);
    expect(started(s)).toEqual(["a"]);

    const r = await run(root, s, "done", "a", "--summary", "A is built.");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("atree: started b (build queue)");
    expect(started(s)).toEqual(["a", "b"]);
    expect(node(root, "b")).toMatchObject({ status: "building", session_id: "ses_test2" });
    expect((prompts(s)[1]!.data as { text: string }).text).toContain("A is built.");
    expect(readGraph(root).build_queue).toEqual(["c"]);
    const log = store.readLog(root);
    expect(log.filter((e) => e.kind === "started").map((e) => e.id)).toEqual(["a", "b"]);
    expect(log.find((e) => e.kind === "started" && e.id === "b")).toMatchObject({ data: { session_id: "ses_test2", mode: "build" } });
    expect(log.filter((e) => e.kind === "status").map((e) => `${e.id}:${String(e.data?.to)}`)).toEqual(["a:building", "a:checking", "a:done", "b:building"]);
  });

  test("a failed spawn puts the piece back in the queue as queued", async () => {
    const failing = launchStubs({ opencode: { failCreate: true, failMessage: "the service is down" } });
    const root = await plan([["a", "build"], ["b", "build"]]);
    const r = await run(root, failing, "build", "--all");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/could not start a: opencode api post \/api\/session failed: the service is down/);
    expect(node(root, "a")).toMatchObject({ status: "queued", session_id: null });
    expect(readGraph(root).build_queue).toEqual(["a", "b"]);

    const s = launchStubs();
    expect((await run(root, s, "pump")).code).toBe(0);
    expect(started(s)).toEqual(["a"]);
    expect(readGraph(root).build_queue).toEqual(["b"]);
  });

  test("a piece that keeps failing goes to the back, and the next ready piece starts in the same pump", async () => {
    const s = launchStubs({ opencode: { failFor: "a", failMessage: "no" } });
    const root = await plan([["a", "build"], ["b", "build"]]);
    const r = await run(root, s, "build", "a", "b");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/could not start a: opencode api post \/api\/session failed: no; it is back at the end of the build queue/);
    expect(started(s)).toEqual(["a", "b"]);
    expect(node(root, "b").status).toBe("building");
    expect(node(root, "a")).toMatchObject({ status: "queued", session_id: null });
    expect(readGraph(root).build_queue).toEqual(["a"]);
  });

  test("a build piece that split itself holds no slot while it waits on its own pieces", async () => {
    const s = launchStubs();
    const root = await plan([["p", "build"]]);
    expect((await run(root, s, "build", "p", "--max", "1")).code).toBe(0);
    await ok(root, ["add", "c", "--title", "Child", "--mode", "build", "--parent", "p"]);
    expect((await run(root, s, "build", "c")).code).toBe(0);
    expect(started(s)).toEqual(["p", "c"]);
  });

  test("a failed launch by hand keeps the piece's place in the queue", async () => {
    const s = launchStubs();
    const root = await plan([["x", "build"], ["a", "build"]]);
    expect((await run(root, s, "build", "x", "a", "--max", "1")).code).toBe(0);
    expect(readGraph(root).build_queue).toEqual(["a"]);
    const r = await run(root, launchStubs({ opencode: { failCreate: true } }), "launch", "a");
    expect(r.code).toBe(1);
    expect(node(root, "a").status).toBe("queued");
    expect(readGraph(root).build_queue).toEqual(["a"]);
  });

  test("queue places count only pieces still waiting", async () => {
    const s = launchStubs();
    const root = await plan([["x", "build"], ["a", "build"], ["b", "build"]]);
    expect((await run(root, s, "build", "x", "a", "b", "--max", "1")).code).toBe(0);
    expect((await run(root, s, "launch", "a")).code).toBe(0);
    const status = (await ok(root, ["status"])).stdout;
    expect(status).toMatch(/build queue: b;/);
    expect(status).toMatch(/^b .*in build queue #1/m);
  });

  test("done still succeeds when the next piece fails to start", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"]]);
    expect((await run(root, s, "build", "--all")).code).toBe(0);
    const r = await run(root, launchStubs({ opencode: { failCreate: true } }), "done", "a");
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/could not start b/);
    expect(node(root, "a").status).toBe("done");
    expect(readGraph(root).build_queue).toEqual(["b"]);
  });
});

describe("releasing a claim after a failed start", () => {
  function claimed(root: string, id: string): Launch {
    let plan_!: Launch;
    store.update(root, (g) => {
      const next = claim(root, g, id as NodeId);
      plan_ = next.launch;
      return next.graph;
    });
    return plan_;
  }

  test("returns a claimed piece with no session to queued, and with requeue to the back of the queue", async () => {
    const root = await plan([["a", "build"], ["b", "build"], ["c", "build"]]);
    store.update(root, (g) => ({ ...g, build_queue: ["c" as NodeId] }));
    const a = claimed(root, "a");
    expect(node(root, "a")).toMatchObject({ status: "building", session_id: null });
    expect(release(root, [a], false).released).toEqual(["a"]);
    expect(node(root, "a")).toMatchObject({ status: "queued", session_id: null });
    expect(readGraph(root).build_queue).toEqual(["c"]);

    const b = claimed(root, "b");
    expect(release(root, [b], true).released).toEqual(["b"]);
    expect(readGraph(root).build_queue).toEqual(["c", "b"]);
  });

  test("leaves alone a piece whose session started, as start or the plugin recorded it", async () => {
    const root = await plan([["a", "build"]]);
    const a = claimed(root, "a");
    await recordIn(root, "a", S1, { kind: "working" });
    const back = release(root, [a], true);
    expect(back.released).toEqual([]);
    expect(node(root, "a")).toMatchObject({ status: "building", session_id: S1 });
    expect(readGraph(root).build_queue ?? []).toEqual([]);
  });

  test("leaves alone a piece that finished, or was taken back by hand, in the meantime", async () => {
    const root = await plan([["a", "build"]]);
    const a = claimed(root, "a");
    await ok(root, ["done", "a"]);
    expect(release(root, [a], true).released).toEqual([]);
    expect(node(root, "a").status).toBe("done");
  });
});
