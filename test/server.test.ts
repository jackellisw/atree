import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  cli,
  freePort,
  graphPath,
  health,
  ok,
  payload,
  readGraph,
  startServe,
  stopServe,
  tempDir,
  tempRepo,
  waitForHealth,
  worktreeDir,
} from "./helpers.js";

const S1 = "44444444-4444-4444-8444-444444444444";

const servers: ChildProcess[] = [];
const detachedPids: number[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(stopServe));
  for (const pid of detachedPids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
});

async function serve(root: string): Promise<number> {
  const port = await freePort();
  servers.push(await startServe(root, port));
  return port;
}

async function repoWithGraph(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
  return root;
}

/** Reads server-sent events from /events, one parsed `data:` payload at a time. */
async function subscribe(port: number) {
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/events`, { signal: controller.signal });
  expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    async next(timeoutMs = 5000): Promise<unknown> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = message
            .split("\n")
            .filter((l) => l.startsWith("data: "))
            .map((l) => l.slice(6))
            .join("\n");
          if (data) return JSON.parse(data);
          continue; // a comment such as a heartbeat
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error("no event in time");
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no event in time")), left)),
        ]);
        if (chunk.done) throw new Error("event stream ended");
        buffer += chunk.value;
      }
    },
    close: () => controller.abort(),
  };
}

describe("serve", () => {
  test("/health answers with the repo root and the server's pid", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    expect(await health(port)).toEqual({ ok: true, root, pid: servers[0]!.pid });
  });

  test("/health answers with the main repo root when serve starts in a worktree folder", async () => {
    const root = await repoWithGraph();
    const sub = worktreeDir(root, "a");
    mkdirSync(sub, { recursive: true });
    const port = await serve(sub);
    expect((await health(port))?.root).toBe(root);
  });

  test("/graph returns graph.json as stored", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    const res = await fetch(`http://127.0.0.1:${port}/graph`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(readGraph(root));
  });

  test("/graph is 404 with a clear message when there is no graph", async () => {
    const root = tempRepo();
    const port = await serve(root);
    const res = await fetch(`http://127.0.0.1:${port}/graph`);
    expect(res.status).toBe(404);
    expect(await res.text()).toMatch(/agent-tree init/);
  });

  test("/events sends the graph on connect and again after a CLI write", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    const events = await subscribe(port);
    try {
      expect(await events.next()).toEqual(readGraph(root));
      await ok(root, ["mark", "building"], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
      const next = (await events.next()) as ReturnType<typeof readGraph>;
      expect(next).toEqual(readGraph(root));
      expect(next.nodes[0]).toMatchObject({ id: "a", status: "building", session_id: S1 });
    } finally {
      events.close();
    }
  });

  test("/events waits for a graph that does not exist yet", async () => {
    const root = tempRepo();
    const port = await serve(root);
    const events = await subscribe(port);
    try {
      await ok(root, ["init", "Later"]);
      expect(await events.next()).toEqual(readGraph(root));
    } finally {
      events.close();
    }
  });

  test("serves the built viewer at / and for unknown page paths", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    for (const path of ["/", "/some/page"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      expect(await res.text()).toMatch(/<div id="root">/);
    }
    expect((await fetch(`http://127.0.0.1:${port}/missing.js`)).status).toBe(404);
  });

  test("never serves files outside the viewer folder", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    const res = await fetch(`http://127.0.0.1:${port}/..%2f..%2fpackage.json`);
    expect(res.status).toBe(404);
  });

  test("never writes graph.json", async () => {
    const root = await repoWithGraph();
    const before = { text: readFileSync(graphPath(root), "utf8"), mtime: statSync(graphPath(root)).mtimeMs };
    const port = await serve(root);
    const events = await subscribe(port);
    await events.next();
    await fetch(`http://127.0.0.1:${port}/graph`);
    events.close();
    expect({ text: readFileSync(graphPath(root), "utf8"), mtime: statSync(graphPath(root)).mtimeMs }).toEqual(before);
  });

  test("exits 1 with a clear message when the port is taken", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    const r = await cli(root, ["serve"], "", { AGENT_TREE_PORT: String(port) });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`port ${port}`));
  });
});

/** A stand-in browser: `open` runs $BROWSER <url>, and this records the url instead of opening a window. */
function stubBrowser(): { env: Record<string, string>; opened: () => string | null } {
  const dir = tempDir();
  const log = join(dir, "opened.txt");
  const script = join(dir, "browser.sh");
  writeFileSync(script, `#!/bin/sh\nprintf '%s' "$1" > '${log}'\n`);
  chmodSync(script, 0o755);
  return { env: { BROWSER: script }, opened: () => (existsSync(log) ? readFileSync(log, "utf8") : null) };
}

async function waitFor<T>(fn: () => T | null, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== null) return v;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("open", () => {
  test("starts a detached server when /health does not answer, then opens the browser", async () => {
    const root = await repoWithGraph();
    const port = await freePort();
    const browser = stubBrowser();
    const r = await cli(root, ["open"], "", { AGENT_TREE_PORT: String(port), ...browser.env });
    const h = await health(port);
    if (h) detachedPids.push(h.pid);
    expect(r.code).toBe(0);
    // The server outlives the `open` process that started it.
    expect(h).toMatchObject({ ok: true, root });
    expect(await waitFor(browser.opened)).toBe(`http://127.0.0.1:${port}/`);
  });

  test("reuses a server that already serves this repo", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    const browser = stubBrowser();
    const r = await cli(root, ["open"], "", { AGENT_TREE_PORT: String(port), ...browser.env });
    expect(r.code).toBe(0);
    expect((await waitForHealth(port)).pid).toBe(servers[0]!.pid);
    expect(await waitFor(browser.opened)).toBe(`http://127.0.0.1:${port}/`);
  });

  test("exits 1 and opens nothing when the port serves another repo", async () => {
    const other = await repoWithGraph();
    const port = await serve(other);
    const root = await repoWithGraph();
    const browser = stubBrowser();
    const r = await cli(root, ["open"], "", { AGENT_TREE_PORT: String(port), ...browser.env });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(other);
    expect(r.stderr).toMatch(/AGENT_TREE_PORT/);
    await new Promise((res) => setTimeout(res, 200));
    expect(browser.opened()).toBeNull();
  });
});
