import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { headStatus, isReady, parseGraph, unblocks, type NodeId } from "../src/schema.js";
import { cli, git, graphText, node, ok, readGraph, tempRepo } from "./helpers.js";

async function repoWithGraph(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery v1"]);
  return root;
}

describe("init and add", () => {
  test("init creates an empty version 1 graph for the feature, with its feature branch", async () => {
    const root = await repoWithGraph();
    expect(readGraph(root)).toEqual({
      version: 1,
      feature: "Webhook delivery v1",
      nodes: [],
      integration: { branch: "atree-feature/webhook-delivery-v1", base: git(root, "rev-parse", "HEAD").trim() },
    });
  });

  test("init refuses when a graph already exists", async () => {
    const root = await repoWithGraph();
    const r = await cli(root, ["init", "Other"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/already exists/);
    expect(readGraph(root).feature).toBe("Webhook delivery v1");
  });

  test("add creates a queued thread with no session", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "api-key-scheme", "--title", "API key scheme", "--mode", "discuss"]);
    expect(node(root, "api-key-scheme")).toMatchObject({
      id: "api-key-scheme",
      kind: "thread",
      title: "API key scheme",
      mode: "discuss",
      parent: null,
      depends_on: [],
      session_id: null,
      status: "queued",
    });
  });

  test("add creates a head with no status, mode or session", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "tenant-model", "--title", "Tenant model", "--kind", "head"]);
    const head = node(root, "tenant-model");
    expect(head.kind).toBe("head");
    expect(head).not.toHaveProperty("status");
    expect(head).not.toHaveProperty("mode");
    expect(head).not.toHaveProperty("session_id");
  });

  test("add refuses lead and user, the ids atree ask reads as the lead and the user", async () => {
    const root = await repoWithGraph();
    for (const id of ["lead", "user"]) {
      const r = await cli(root, ["add", id, "--title", "T", "--mode", "build"]);
      expect(r.code, id).toBe(1);
      expect(r.stderr).toContain(`"${id}" is reserved`);
    }
    await ok(root, ["add", "lead-session", "--title", "Lead session", "--mode", "build"]);
    expect(readGraph(root).nodes.map((n) => n.id)).toEqual(["lead-session"]);
  });

  test("add refuses a duplicate id", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    const r = await cli(root, ["add", "a", "--title", "A again", "--mode", "build"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/"a"/);
    expect(readGraph(root).nodes).toHaveLength(1);
  });

  test("add accepts a thread as parent, so a session can split its piece (DECISIONS.md change 6)", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    await ok(root, ["add", "b", "--title", "B", "--mode", "build", "--parent", "a"]);
    expect(node(root, "b").parent).toBe("a");
  });

  test("commands other than init refuse when there is no graph", async () => {
    const root = tempRepo();
    const r = await cli(root, ["add", "a", "--title", "A", "--mode", "build"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/atree init/);
  });
});

describe("unknown ids are refused", () => {
  test("add with an unknown parent", async () => {
    const root = await repoWithGraph();
    const before = graphText(root);
    const r = await cli(root, ["add", "a", "--title", "A", "--mode", "build", "--parent", "ghost"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/unknown.*"ghost"/);
    expect(graphText(root)).toBe(before);
  });

  test("depends on an unknown id", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    const before = graphText(root);
    const r = await cli(root, ["depends", "a", "ghost"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/unknown.*"ghost"/);
    expect(graphText(root)).toBe(before);
  });

  test("depends from an unknown id", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    const r = await cli(root, ["depends", "ghost", "a"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/"ghost"/);
  });

  test("done with an unknown id", async () => {
    const root = await repoWithGraph();
    const r = await cli(root, ["done", "ghost"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/"ghost"/);
  });
});

describe("cycles are refused", () => {
  test("a node depending on itself", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    const before = graphText(root);
    const r = await cli(root, ["depends", "a", "a"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/"a"/);
    expect(graphText(root)).toBe(before);
  });

  test("a cycle through depends_on links", async () => {
    const root = await repoWithGraph();
    for (const id of ["a", "b", "c"]) await ok(root, ["add", id, "--title", id, "--mode", "build"]);
    await ok(root, ["depends", "a", "b"]);
    await ok(root, ["depends", "b", "c"]);
    const before = graphText(root);
    const r = await cli(root, ["depends", "c", "a"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/cycle/);
    expect(r.stderr).toMatch(/a.*b.*c|c.*a/);
    expect(graphText(root)).toBe(before);
  });

  test("a cycle through a parent, which waits on its children", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "h", "--title", "H", "--kind", "head"]);
    await ok(root, ["add", "t", "--title", "T", "--mode", "build", "--parent", "h"]);
    const before = graphText(root);
    const r = await cli(root, ["depends", "t", "h"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/cycle/);
    expect(graphText(root)).toBe(before);
  });

  test("a cycle through a thread parent, which waits on its children too", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "t", "--title", "T", "--mode", "build"]);
    await ok(root, ["add", "c", "--title", "C", "--mode", "build", "--parent", "t"]);
    const before = graphText(root);
    const r = await cli(root, ["depends", "c", "t"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/cycle/);
    expect(graphText(root)).toBe(before);
  });

  test("adding the same dependency twice is a no-op", async () => {
    const root = await repoWithGraph();
    for (const id of ["a", "b"]) await ok(root, ["add", id, "--title", id, "--mode", "build"]);
    await ok(root, ["depends", "a", "b"]);
    await ok(root, ["depends", "a", "b"]);
    expect(node(root, "a").depends_on).toEqual(["b"]);
  });
});

describe("done", () => {
  test("marks a thread done", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    await ok(root, ["done", "a"]);
    expect(node(root, "a").status).toBe("done");
  });

  test("refuses a head, whose status is derived", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "h", "--title", "H", "--kind", "head"]);
    const r = await cli(root, ["done", "h"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/head/);
  });

  const summaryFile = (root: string, id: string) => join(root, ".atree", "summaries", `${id}.md`);

  test("--summary writes .atree/summaries/<id>.md and leaves graph.json's schema alone", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "discuss"]);
    await ok(root, ["done", "a", "--summary", "  Three retries, then drop.\nBackoff doubles from 1s.  "]);
    expect(node(root, "a").status).toBe("done");
    expect(readFileSync(summaryFile(root, "a"), "utf8")).toBe("Three retries, then drop.\nBackoff doubles from 1s.\n");
    expect(Object.keys(node(root, "a")).sort()).toEqual(
      ["depends_on", "id", "kind", "mode", "parent", "session_id", "status", "title", "updated_at"],
    );
  });

  test("without --summary, done writes no summary", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    await ok(root, ["done", "a"]);
    expect(node(root, "a").status).toBe("done");
    expect(existsSync(summaryFile(root, "a"))).toBe(false);
  });

  test("refuses an empty summary and changes nothing", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    const before = graphText(root);
    const r = await cli(root, ["done", "a", "--summary", "  "]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/--summary/);
    expect(graphText(root)).toBe(before);
    expect(existsSync(summaryFile(root, "a"))).toBe(false);
  });

  test("a refused done writes no summary", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "h", "--title", "H", "--kind", "head"]);
    for (const id of ["h", "ghost"]) {
      expect((await cli(root, ["done", id, "--summary", "Decided."])).code).toBe(1);
      expect(existsSync(summaryFile(root, id)), id).toBe(false);
    }
  });

  test("refuses a thread whose pieces are not all done, and writes no summary", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "t", "--title", "T", "--mode", "discuss"]);
    await ok(root, ["add", "c1", "--title", "C1", "--mode", "build", "--parent", "t"]);
    const r = await cli(root, ["done", "t", "--summary", "Decided."]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/waits on its pieces c1/);
    expect(node(root, "t").status).toBe("queued");
    expect(existsSync(summaryFile(root, "t"))).toBe(false);
    await ok(root, ["done", "c1"]);
    await ok(root, ["done", "t", "--summary", "Decided."]);
    expect(node(root, "t").status).toBe("done");
  });

  test("refuses a summary for a piece that is already done, and keeps the first", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    await ok(root, ["done", "a", "--summary", "First."]);
    const r = await cli(root, ["done", "a", "--summary", "Second."]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/already done/);
    expect(readFileSync(summaryFile(root, "a"), "utf8")).toBe("First.\n");
    await ok(root, ["done", "a"]);
  });

  test("refuses a new piece under a thread that is already done", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "t", "--title", "T", "--mode", "build"]);
    await ok(root, ["done", "t"]);
    const r = await cli(root, ["add", "late", "--title", "Late", "--mode", "build", "--parent", "t"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/"t" is done/);
    expect(readGraph(root).nodes.map((n) => n.id)).not.toContain("late");
  });

  test("status shows how many of a split thread's pieces are done", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "t", "--title", "T", "--mode", "discuss"]);
    await ok(root, ["add", "c1", "--title", "C1", "--mode", "build", "--parent", "t"]);
    await ok(root, ["add", "c2", "--title", "C2", "--mode", "build", "--parent", "t"]);
    await ok(root, ["done", "c1"]);
    expect((await ok(root, ["status"])).stdout).toMatch(/^t {2}T {2}queued {2}1\/2 pieces done/m);
  });
});

describe("derived values on a small graph", () => {
  async function smallGraph(): Promise<string> {
    const root = await repoWithGraph();
    await ok(root, ["add", "api", "--title", "API", "--kind", "head"]);
    await ok(root, ["add", "schema", "--title", "Schema", "--mode", "build", "--parent", "api"]);
    await ok(root, ["add", "routes", "--title", "Routes", "--mode", "build", "--parent", "api"]);
    await ok(root, ["add", "ui", "--title", "UI", "--mode", "discuss"]);
    await ok(root, ["depends", "routes", "schema"]);
    await ok(root, ["depends", "ui", "api"]);
    return root;
  }
  const id = (s: string) => s as NodeId;
  const load = (root: string) => parseGraph(readGraph(root));

  test("unblocks counts every node that waits on this one, directly or through others", async () => {
    const g = load(await smallGraph());
    expect(unblocks(g, id("schema"))).toBe(3);
    expect(unblocks(g, id("routes"))).toBe(2);
    expect(unblocks(g, id("api"))).toBe(1);
    expect(unblocks(g, id("ui"))).toBe(0);
  });

  test("head status counts done children and dependencies", async () => {
    const root = await smallGraph();
    expect(headStatus(load(root), id("api"))).toEqual({ done: 0, total: 2 });
    await ok(root, ["done", "schema"]);
    expect(headStatus(load(root), id("api"))).toEqual({ done: 1, total: 2 });
    await ok(root, ["done", "routes"]);
    expect(headStatus(load(root), id("api"))).toEqual({ done: 2, total: 2 });
  });

  test("ready means queued with every dependency done", async () => {
    const root = await smallGraph();
    let g = load(root);
    expect(["schema", "routes", "ui"].filter((n) => isReady(g, id(n)))).toEqual(["schema"]);
    await ok(root, ["done", "schema"]);
    g = load(root);
    expect(["schema", "routes", "ui"].filter((n) => isReady(g, id(n)))).toEqual(["routes"]);
    await ok(root, ["done", "routes"]);
    g = load(root);
    expect(["schema", "routes", "ui"].filter((n) => isReady(g, id(n)))).toEqual(["ui"]);
  });

  test("a queued thread with children is not ready until its children are done", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "p", "--title", "P", "--mode", "discuss"]);
    await ok(root, ["add", "c1", "--title", "C1", "--mode", "build", "--parent", "p"]);
    await ok(root, ["add", "c2", "--title", "C2", "--mode", "build", "--parent", "p"]);
    expect(isReady(load(root), id("p"))).toBe(false);
    const status = (await ok(root, ["status"])).stdout;
    expect(status).toMatch(/^p {2}P {2}queued {2}0\/2 pieces done {2}unblocks 0$/m);
    expect(status).toMatch(/^ {2}c1 {2}C1 {2}queued {2}ready/m);
    await ok(root, ["done", "c1"]);
    expect(isReady(load(root), id("p"))).toBe(false);
    await ok(root, ["done", "c2"]);
    expect(isReady(load(root), id("p"))).toBe(true);
  });

  test("status prints head progress, thread status, ready and unblocks", async () => {
    const root = await smallGraph();
    await ok(root, ["done", "schema"]);
    const { stdout } = await ok(root, ["status"]);
    expect(stdout).toMatch(/Webhook delivery v1/);
    expect(stdout).toMatch(/api.*Waiting 1\/2/);
    expect(stdout).toMatch(/schema.*done/);
    expect(stdout).toMatch(/routes.*queued.*ready.*unblocks 2/);
    expect(stdout).toMatch(/ui.*queued/);
    expect(stdout).not.toMatch(/ui.*ready/);
    await ok(root, ["done", "routes"]);
    expect((await ok(root, ["status"])).stdout).toMatch(/api.*Done/);
  });
});
