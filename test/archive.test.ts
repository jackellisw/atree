import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { listArchived } from "../src/archive.js";
import { homePlans, readRegistry } from "../src/registry.js";
import { cli, readGraph, tempDir, tempRepo } from "./helpers.js";

const stateEnv = () => ({ XDG_STATE_HOME: tempDir() });

async function run(root: string, args: string[], env: Record<string, string>): Promise<string> {
  const r = await cli(root, args, undefined, env);
  if (r.code !== 0) throw new Error(`atree ${args.join(" ")} exited ${r.code}: ${r.stderr}`);
  return r.stdout;
}

/** A repo with a plan of two pieces, `api` and `docs`, and a head over them. */
async function planned(env: Record<string, string>, feature = "Webhook delivery"): Promise<string> {
  const root = tempRepo();
  await run(root, ["init", feature], env);
  await run(root, ["add", "api", "--title", "API", "--mode", "build", "--brief", "Builds the API."], env);
  await run(root, ["add", "docs", "--title", "Docs", "--mode", "build"], env);
  await run(root, ["add", "goal", "--kind", "head", "--title", "Goal"], env);
  return root;
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

describe("atree archive", () => {
  test("refuses while a piece is not done, and changes nothing", async () => {
    const env = stateEnv();
    const root = await planned(env);
    await run(root, ["done", "docs"], env);
    const before = readFileSync(join(root, ".atree", "graph.json"), "utf8");

    const r = await cli(root, ["archive"], undefined, env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not every piece is done: api (queued)");
    expect(readFileSync(join(root, ".atree", "graph.json"), "utf8")).toBe(before);
    expect(existsSync(join(root, ".atree", "history"))).toBe(false);
    expect(readFileSync(join(root, ".atree", "log.jsonl"), "utf8")).not.toContain('"archived"');
  });

  test("with no plan, says so", async () => {
    const r = await cli(tempRepo(), ["archive"], undefined, stateEnv());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("run atree init first");
  });

  test("moves a finished plan to .atree/history/<date>-<slug>/, logs archived there and updates the registry", async () => {
    const env = stateEnv();
    const root = await planned(env);
    await run(root, ["done", "api"], env);
    await run(root, ["done", "docs"], env);
    const graph = readFileSync(join(root, ".atree", "graph.json"), "utf8");

    const out = await run(root, ["archive"], env);
    const dir = `${today()}-webhook-delivery`;
    expect(out).toContain(`archived Webhook delivery, 2 pieces, to .atree/history/${dir}`);
    expect(out).toContain("atree-feature/webhook-delivery");

    const target = join(root, ".atree", "history", dir);
    expect(readFileSync(join(target, "graph.json"), "utf8")).toBe(graph);
    expect(readFileSync(join(target, "briefs", "api.md"), "utf8")).toContain("Builds the API.");
    const log = readFileSync(join(target, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; data?: unknown });
    expect(log.at(-1)).toMatchObject({ kind: "archived", data: { dir, pieces: 2 } });
    // The plan's own files left .atree/; what belongs to the repo stayed.
    expect(readdirSync(join(root, ".atree")).sort()).toEqual(["history"]);

    expect(listArchived(root)).toEqual([{ dir, feature: "Webhook delivery", archived_at: expect.any(String), pieces: 2 }]);
    const [entry] = readRegistry(env);
    expect(entry).toMatchObject({ root, feature: "Webhook delivery" });
    expect(Date.now() - Date.parse(entry!.updated_at)).toBeLessThan(10_000);

    // A second archive finds no plan.
    const again = await cli(root, ["archive"], undefined, env);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("run atree init first");
  });

  test("an empty plan has nothing unfinished, so it archives", async () => {
    const env = stateEnv();
    const root = tempRepo();
    await run(root, ["init", "Nothing yet"], env);
    await run(root, ["archive"], env);
    expect(listArchived(root).map((a) => a.pieces)).toEqual([0]);
  });

  test("atree init starts a new plan afterwards, and a second archive the same day gets its own folder", async () => {
    const env = stateEnv();
    const root = await planned(env);
    for (const id of ["api", "docs"]) await run(root, ["done", id], env);
    await run(root, ["archive"], env);

    // The same feature name again: a new feature branch and a new plan, with none of the old one's pieces.
    const init = await run(root, ["init", "Webhook delivery"], env);
    expect(init).toContain("atree-feature/webhook-delivery-2");
    expect(readGraph(root)).toMatchObject({ feature: "Webhook delivery", nodes: [] });
    expect(existsSync(join(root, ".atree", "log.jsonl"))).toBe(false);
    await run(root, ["add", "api", "--title", "API again", "--mode", "build"], env);
    await run(root, ["done", "api"], env);
    await run(root, ["archive"], env);

    expect(listArchived(root).map((a) => a.dir)).toEqual([`${today()}-webhook-delivery-2`, `${today()}-webhook-delivery`]);
    const titles = listArchived(root).map((a) => (JSON.parse(readFileSync(join(root, ".atree", "history", a.dir, "graph.json"), "utf8")) as { nodes: { title: string }[] }).nodes[0]!.title);
    expect(titles).toEqual(["API again", "API"]);
  });
});

describe("the home view lists archived plans per repo", () => {
  test("with the repo's current plan, and on their own when no new plan has started", async () => {
    const env = stateEnv();
    const a = await planned(env, "Alpha");
    for (const id of ["api", "docs"]) await run(a, ["done", id], env);
    await run(a, ["archive"], env);

    let plans = await homePlans(env);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ root: a, feature: null, needs_you: [], archived: [{ feature: "Alpha", pieces: 2 }] });

    await run(a, ["init", "Beta"], env);
    await run(a, ["add", "x", "--title", "X", "--mode", "build"], env);
    plans = await homePlans(env);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ root: a, feature: "Beta", counts: { queued: 1 }, archived: [{ feature: "Alpha" }] });

    // A repo that never archived anything lists none.
    const b = tempRepo();
    await run(b, ["init", "Gamma"], env);
    expect((await homePlans(env)).find((p) => p.root === b)?.archived).toEqual([]);
  });
});
