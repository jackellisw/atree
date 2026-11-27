import { describe, expect, test } from "vitest";
import { headStatus, isReady, parseGraph, unblocks, type NodeId } from "../src/schema.js";
import { cli, graphText, node, ok, readGraph, tempRepo } from "./helpers.js";

async function repoWithGraph(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Webhook delivery v1"]);
  return root;
}

describe("init and add", () => {
  test("init creates an empty version 1 graph for the feature", async () => {
    const root = await repoWithGraph();
    expect(readGraph(root)).toEqual({ version: 1, feature: "Webhook delivery v1", nodes: [] });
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

  test("add refuses a duplicate id", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    const r = await cli(root, ["add", "a", "--title", "A again", "--mode", "build"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/"a"/);
    expect(readGraph(root).nodes).toHaveLength(1);
  });

  test("add refuses a thread as parent", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    const r = await cli(root, ["add", "b", "--title", "B", "--mode", "build", "--parent", "a"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/head/);
    expect(readGraph(root).nodes).toHaveLength(1);
  });

  test("commands other than init refuse when there is no graph", async () => {
    const root = tempRepo();
    const r = await cli(root, ["add", "a", "--title", "A", "--mode", "build"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/agent-tree init/);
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
});

describe("derived values on a small graph", () => {
  // api (head) has children schema and routes; routes depends on schema; ui depends on api.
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
    expect(unblocks(g, id("schema"))).toBe(3); // routes, api, ui
    expect(unblocks(g, id("routes"))).toBe(2); // api, ui
    expect(unblocks(g, id("api"))).toBe(1); // ui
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
