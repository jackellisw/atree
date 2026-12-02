import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fiveHourUse, setAutopilot } from "../src/autopilot.js";
import { startTick } from "../src/plugin/tick.js";
import { type Graph, parseGraph } from "../src/schema.js";
import * as store from "../src/store.js";
import { type LaunchStubs, cli, launchStubs, node, ok, readGraph, startedIn, tempDir, tempRepo } from "./helpers.js";

const HOUR = 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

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
const started = (s: LaunchStubs) => s.api().filter((c) => c.method === "post" && c.path === "/api/session").map((c) => (c.data as { title: string }).title);
const budgetLogs = (root: string) => store.readLog(root).filter((e) => e.kind === "budget");
/** Writes the 5-hour reading the plugin would have recorded. */
const used = (root: string, utilization: number, resetsAt = iso(Date.now() + 2 * HOUR)) =>
  store.writeLimits(root, { at: iso(Date.now()), five_hour: { utilization, resets_at: resetsAt } });

describe("atree autopilot", () => {
  test("on starts ready build pieces without build, up to --max, and never a discuss piece", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"], ["c", "build", "a"], ["d", "discuss"]]);
    const r = await run(root, s, "autopilot", "on", "--max", "2");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("autopilot is on: up to 2 builds at once, under 80% of the 5-hour limit");
    expect(started(s)).toEqual(["a", "b"]);
    expect(readGraph(root)).toMatchObject({ autopilot: { on: true, budget: 0.8 }, max_builds: 2 });
    expect(readGraph(root).build_queue ?? [], "autopilot's picks never join the queue").toEqual([]);
    expect(node(root, "d").status).toBe("queued");

    // c starts once a is done; d still waits for the user.
    await startedIn(root, "a", node(root, "a").session_id!);
    expect((await run(root, s, "done", "a")).code).toBe(0);
    expect(started(s)).toEqual(["a", "b", "c"]);
    expect((await run(root, s, "pump")).code).toBe(0);
    expect(node(root, "d").status).toBe("queued");
    expect(started(s)).not.toContain("d");
  });

  test("off starts nothing new and keeps the budget", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"]]);
    expect((await run(root, s, "autopilot", "off", "--budget", "0.5")).code).toBe(0);
    expect(readGraph(root)).toMatchObject({ autopilot: { on: false, budget: 0.5 } });
    expect((await run(root, s, "pump")).code).toBe(0);
    expect(started(s)).toEqual([]);
    const status = await run(root, s, "autopilot");
    expect(status.stdout).toContain("autopilot is off");
  });

  test("refuses a bad state, max or budget and changes nothing", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"]]);
    for (const args of [["maybe"], ["on", "--max", "0"], ["on", "--max", "1.5"], ["on", "--budget", "1.2"], ["on", "--budget", "-0.1"], ["on", "--budget", "lots"], ["--max", "2"]]) {
      const r = await run(root, s, "autopilot", ...args);
      expect(r.code, args.join(" ")).toBe(1);
    }
    expect(readGraph(root)).not.toHaveProperty("autopilot");
    expect(started(s)).toEqual([]);
  });

  test("over budget it starts nothing and logs budget once; under budget again it resumes", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"], ["b", "build"], ["c", "discuss"]]);
    expect((await run(root, s, "build", "c")).code).toBe(0);
    expect(started(s)).toEqual(["c"]);
    used(root, 0.85);
    const r = await run(root, s, "autopilot", "on", "--max", "2");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("autopilot is paused: 85% of the 5-hour limit is used, at or above the 80% budget");
    expect(started(s)).toEqual(["c"]);
    for (let i = 0; i < 2; i++) expect((await run(root, s, "pump")).code).toBe(0);
    expect(started(s)).toEqual(["c"]);
    expect(budgetLogs(root)).toHaveLength(1);
    expect(budgetLogs(root)[0]).toMatchObject({ kind: "budget", data: { used: 0.85, budget: 0.8 } });

    // Usage drops: the next pump starts both.
    used(root, 0.4);
    const resumed = await run(root, s, "pump");
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(started(s)).toEqual(["c", "a", "b"]);

    // A second pause is logged again.
    await ok(root, ["add", "z", "--title", "Z", "--mode", "build"]);
    used(root, 0.9);
    expect((await run(root, s, "pump")).code).toBe(0);
    expect(budgetLogs(root)).toHaveLength(2);
    expect(node(root, "z").status).toBe("queued");
  });

  test("over budget it holds back pieces queued with build too", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"]]);
    expect((await run(root, s, "autopilot", "on", "--budget", "0.5")).code).toBe(0);
    await ok(root, ["add", "q", "--title", "Q", "--mode", "build"]);
    used(root, 0.5);
    expect((await run(root, s, "build", "q", "--max", "3")).code).toBe(0);
    expect(started(s)).toEqual(["a"]);
    expect(readGraph(root).build_queue).toEqual(["q"]);
  });

  test("a 5-hour window whose reset time has passed counts as empty", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"]]);
    used(root, 0.99, iso(Date.now() - 1000));
    expect((await run(root, s, "autopilot", "on")).code).toBe(0);
    expect(started(s)).toEqual(["a"]);
    expect(budgetLogs(root)).toHaveLength(0);
  });

  test("with autopilot off the budget does not hold back the build queue", async () => {
    const s = launchStubs();
    const root = await plan([["a", "build"]]);
    used(root, 0.99);
    expect((await run(root, s, "build", "a")).code).toBe(0);
    expect(started(s)).toEqual(["a"]);
  });
});

describe("autopilot's rules", () => {
  const g = (extra: Partial<Graph> = {}): Graph => parseGraph({ version: 1, feature: "F", nodes: [], ...extra });

  test("setAutopilot keeps the budget it had and defaults to 0.8", () => {
    expect(setAutopilot(g(), { on: true }).autopilot).toEqual({ on: true, budget: 0.8 });
    expect(setAutopilot(g({ autopilot: { on: true, budget: 0.6 } }), { on: false }).autopilot).toEqual({ on: false, budget: 0.6 });
    expect(setAutopilot(g(), { on: true, max: 3 }).max_builds).toBe(3);
    expect(() => setAutopilot(g(), { on: true, budget: 2 })).toThrow(/budget/);
  });

  test("fiveHourUse is 0 with no reading or a past reset", () => {
    const now = Date.now();
    expect(fiveHourUse(null, now)).toBe(0);
    expect(fiveHourUse({ at: iso(now) }, now)).toBe(0);
    expect(fiveHourUse({ at: iso(now), five_hour: { utilization: 0.7, resets_at: null } }, now)).toBe(0.7);
    expect(fiveHourUse({ at: iso(now), five_hour: { utilization: 0.7, resets_at: iso(now - 1) } }, now)).toBe(0);
  });
});

describe("the plugin's tick", () => {
  let stop = () => {};
  afterEach(() => stop());

  /** A stand-in for the plugin's atree that notes each pump in a file. */
  function fakeAtree(): { atree: string; pumps: () => string[] } {
    const dir = tempDir();
    const atree = join(dir, "atree.mjs");
    const out = join(dir, "pumps.log");
    writeFileSync(atree, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(out)}, process.argv.slice(2).join(" ") + " " + (process.env.ATREE_MODEL ?? "") + "\\n");\n`);
    chmodSync(atree, 0o755);
    return { atree, pumps: () => (existsSync(out) ? readFileSync(out, "utf8").trim().split("\n") : []) };
  }

  function graphWith(root: string, autopilot: boolean): void {
    mkdirSync(join(root, ".atree"), { recursive: true });
    writeFileSync(join(root, ".atree", "graph.json"), JSON.stringify({ version: 1, feature: "F", nodes: [], autopilot: { on: autopilot, budget: 0.8 } }));
  }

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("pumps on each tick while autopilot is on, with the plugin's model, and stops when it goes off", async () => {
    const root = tempDir();
    graphWith(root, true);
    const { atree, pumps } = fakeAtree();
    stop = startTick({ options: { model: "anthropic/claude-x" } }, atree, root, 150);
    await expect.poll(() => pumps().length, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
    expect(pumps()[0]).toBe("pump anthropic/claude-x");
    graphWith(root, false);
    await wait(400);
    const count = pumps().length;
    await wait(600);
    expect(pumps().length).toBe(count);
  });

  test("never pumps with autopilot off or no graph", async () => {
    const root = tempDir();
    const { atree, pumps } = fakeAtree();
    stop = startTick({}, atree, root, 100);
    await wait(400);
    graphWith(root, false);
    await wait(400);
    expect(pumps()).toEqual([]);
  });

  test("two plugins on one plan pump once a period between them", async () => {
    const root = tempDir();
    graphWith(root, true);
    // Another plugin keeps pumping: its last pump is always recent.
    const tick = join(root, ".atree", "tick");
    writeFileSync(tick, "");
    const soon = (Date.now() + 60_000) / 1000;
    utimesSync(tick, soon, soon);
    const { atree, pumps } = fakeAtree();
    stop = startTick({}, atree, root, 200);
    await wait(700);
    expect(pumps()).toEqual([]);
    const past = (Date.now() - 5000) / 1000;
    utimesSync(tick, past, past);
    await expect.poll(() => pumps().length, { timeout: 5000 }).toBeGreaterThanOrEqual(1);
  });
});
