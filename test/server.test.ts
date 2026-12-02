import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  type OpenCodeConfig,
  activityPath,
  cli,
  freePort,
  graphPath,
  health,
  ok,
  readActivity,
  readGraph,
  recordIn,
  sessionStubs,
  startServe,
  stopServe,
  tempDir,
  tempRepo,
  waitForHealth,
  worktreeDir,
} from "./helpers.js";

const S1 = "ses_server1";
const S2 = "ses_server2";

const servers: ChildProcess[] = [];
const detachedPids: number[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(stopServe));
  for (const pid of detachedPids.splice(0)) {
    try {
      process.kill(pid);
    } catch {}
  }
});

async function serve(root: string, env: Record<string, string> = {}): Promise<number> {
  const port = await freePort();
  servers.push(await startServe(root, port, env));
  return port;
}

async function repoWithGraph(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
  return root;
}

type Message = { event: string; data: unknown };

async function subscribe(port: number) {
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/events`, { signal: controller.signal });
  expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function read(deadline: number): Promise<Message> {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const lines = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        const field = (name: string) => lines.filter((l) => l.startsWith(`${name}: `)).map((l) => l.slice(name.length + 2));
        const data = field("data").join("\n");
        if (data) return { event: field("event")[0] ?? "message", data: JSON.parse(data) };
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
  }
  /** The data of the next message of this event type, skipping messages of other types. */
  async function next(event = "message", timeoutMs = 5000): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = await read(deadline);
      if (m.event === event) return m.data;
    }
  }
  return { next, activity: (timeoutMs?: number) => next("activity", timeoutMs), close: () => controller.abort() };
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
    expect(await res.text()).toMatch(/atree init/);
  });

  test("/events sends the graph on connect and again after a CLI write", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    const events = await subscribe(port);
    try {
      expect(await events.next()).toEqual(readGraph(root));
      await recordIn(root, "a", S1, { kind: "working" });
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

  test("/events sends every current activity on connect, then each change", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "b", "--title", "B", "--mode", "build"]);
    await recordIn(root, "a", S1, { kind: "working" });
    await recordIn(root, "b", S2, { kind: "said", text: "Done." });
    const port = await serve(root);
    const events = await subscribe(port);
    try {
      const first = [await events.activity(), await events.activity()];
      expect(first).toEqual(
        expect.arrayContaining([
          { id: "a", ...readActivity(root, "a") },
          { id: "b", ...readActivity(root, "b") },
        ]),
      );
      await recordIn(root, "a", S1, { kind: "tool", tool: "read", input: { filePath: join(worktreeDir(root, "a"), "README.md") } });
      expect(await events.activity()).toEqual({ id: "a", ...readActivity(root, "a"), kind: "tool", text: "Reading README.md" });
    } finally {
      events.close();
    }
  });

  test("/events sends the first activity of a repo that had none", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    const events = await subscribe(port);
    try {
      await events.next();
      await recordIn(root, "a", S1, { kind: "permission", tool: "shell", input: { command: "ls" }, action: "bash", resources: ["ls"] });
      expect(await events.activity()).toMatchObject({ id: "a", kind: "permission", session_id: S1 });
    } finally {
      events.close();
    }
  });

  test("/events says an activity is gone when its file is deleted", async () => {
    const root = await repoWithGraph();
    await recordIn(root, "a", S1, { kind: "working" });
    const port = await serve(root);
    const events = await subscribe(port);
    try {
      await events.activity();
      rmSync(activityPath(root, "a"));
      expect(await events.activity()).toEqual({ id: "a", gone: true });
    } finally {
      events.close();
    }
  });

  test("/activity returns every current activity, and [] when there is none", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    expect(await (await fetch(`http://127.0.0.1:${port}/activity`)).json()).toEqual([]);
    await recordIn(root, "a", S1, { kind: "tool", tool: "shell", input: { command: "ls" } });
    const res = await fetch(`http://127.0.0.1:${port}/activity`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: "a", ...readActivity(root, "a") }]);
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
    const r = await cli(root, ["serve"], "", { ATREE_PORT: String(port) });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`port ${port}`));
  });
});

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: unknown };

/** A raw GET, so the test sets Host as a rebound DNS name would. */
function get(port: number, path: string, host: string | null = `127.0.0.1:${port}`): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers = host === null ? {} : { host };
    const req = request({ host: "127.0.0.1", port, path, headers, setHost: false }, (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d.toString()));
      res.on("end", () => {
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode!, headers: res.headers, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const T0 = Date.parse("2026-11-28T10:00:00.000Z");
/** Two messages of a session, newest first, as GET /api/session/<id>/message lists them. */
const LISTED = [
  { id: "msg_2", type: "assistant", content: [{ type: "tool", name: "shell", state: { input: { command: "touch spike.txt", description: "Create spike.txt" } } }], time: { created: T0 + 2000 } },
  { id: "msg_1", type: "user", text: "Use the shell tool to run: touch spike.txt. Then reply done.", time: { created: T0 } },
];
const SPIKE = [
  { role: "user", text: "Use the shell tool to run: touch spike.txt. Then reply done.", at: "2026-11-28T10:00:00.000Z" },
  { role: "tool", text: "Create spike.txt", at: "2026-11-28T10:00:02.000Z" },
];

/** A repo whose thread a runs in session S1, served with a stub opencode that lists S1's messages. */
async function repoWithSession(config: OpenCodeConfig = { messages: { [S1]: LISTED } }) {
  const root = await repoWithGraph();
  await recordIn(root, "a", S1, { kind: "working" });
  const s = sessionStubs({ opencode: config });
  const port = await serve(root, s.env);
  const asked = () => s.api().map((c) => `${c.method} ${c.path}`);
  return { root, s, port, asked };
}

describe("GET /transcript/<id>", () => {
  test("answers the latest messages of the session the graph records on the piece, with no CORS header", async () => {
    const { root, s, port, asked } = await repoWithSession();
    const r = await get(port, "/transcript/a");
    expect(r).toMatchObject({ status: 200, body: { messages: SPIKE } });
    expect(r.headers["content-type"]).toBe("application/json");
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    expect(asked()).toEqual([`get /api/session/${S1}/message?limit=100&order=desc`]);
    expect(s.api()[0]!.cwd).toBe(root);
  });

  test("asks the service on each request, so a new message shows up", async () => {
    const { s, port } = await repoWithSession();
    expect((await get(port, "/transcript/a")).body).toEqual({ messages: SPIKE });
    const reply = { id: "msg_3", type: "assistant", content: [{ type: "text", text: "done" }], time: { created: T0 + 3000 } };
    s.set({ messages: { [S1]: [reply, ...LISTED] } });
    expect((await get(port, "/transcript/a")).body).toEqual({
      messages: [...SPIKE, { role: "assistant", text: "done", at: "2026-11-28T10:00:03.000Z" }],
    });
  });

  test("is 404 when the piece has no session yet, and for a head or an unknown id, without asking the service", async () => {
    const { root, port, asked } = await repoWithSession();
    await ok(root, ["add", "b", "--title", "B", "--mode", "build"]);
    await ok(root, ["add", "h", "--kind", "head", "--title", "H"]);
    expect(await get(port, "/transcript/b")).toMatchObject({ status: 404, body: { error: "no conversation recorded for b yet" } });
    for (const id of ["h", "missing"]) expect(await get(port, `/transcript/${id}`), id).toMatchObject({ status: 404, body: { error: expect.any(String) } });
    expect(asked()).toEqual([]);
  });

  test("is 404 when the service no longer has the session", async () => {
    const { port } = await repoWithSession({ messages: {} });
    expect(await get(port, "/transcript/a")).toEqual(expect.objectContaining({ status: 404, body: { error: "the session for a is gone" } }));
  });

  test("is 502 with the service's message when it fails otherwise, or when there is no opencode to ask", async () => {
    const { port } = await repoWithSession({ messagesError: "database is locked" });
    expect(await get(port, "/transcript/a")).toMatchObject({
      status: 502,
      body: { error: `opencode api get /api/session/${S1}/message?limit=100&order=desc failed: database is locked` },
    });

    const root = await repoWithGraph();
    await recordIn(root, "a", S1, { kind: "working" });
    const bare = await serve(root, sessionStubs({}).env);
    expect(await get(bare, "/transcript/a")).toMatchObject({ status: 502, body: { error: expect.stringMatching(/could not run opencode/) } });
  });

  test("is 404 when there is no graph", async () => {
    const root = tempRepo();
    const port = await serve(root, sessionStubs({ opencode: {} }).env);
    expect(await get(port, "/transcript/a")).toMatchObject({ status: 404, body: { error: expect.stringMatching(/atree init/) } });
  });

  test("answers localhost too, and refuses any other Host, as goto does, without asking the service", async () => {
    const { port, asked } = await repoWithSession();
    expect((await get(port, "/transcript/a", `localhost:${port}`)).status).toBe(200);
    for (const host of [`evil.example:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1"]) {
      const r = await get(port, "/transcript/a", host);
      expect(r.status, host).toBe(403);
      expect(JSON.stringify(r.body)).not.toContain("spike");
    }
    // Node's HTTP server itself refuses an HTTP/1.1 request with no Host.
    const noHost = await get(port, "/transcript/a", null);
    expect(noHost.status).toBe(400);
    expect(JSON.stringify(noHost.body)).not.toContain("spike");
    expect(asked()).toHaveLength(1);
  });

  test("never asks for a session the request names", async () => {
    const secret = [{ id: "msg_9", type: "user", text: "the other session's secret", time: { created: T0 } }];
    const { port, asked } = await repoWithSession({ messages: { [S1]: LISTED, [S2]: secret } });
    for (const path of [`/transcript/a?session=${S2}`, `/transcript/a?sessionID=${S2}`, `/transcript/a?limit=1000`]) {
      expect((await get(port, path)).body, path).toEqual({ messages: SPIKE });
    }
    for (const path of [`/transcript/${S2}`, "/transcript/..%2F..%2Fetc%2Fpasswd", "/transcript/a/extra", "/transcript/", `/transcript/a%2F..%2F${S2}`]) {
      expect((await get(port, path)).status, path).toBe(400);
    }
    expect(new Set(asked())).toEqual(new Set([`get /api/session/${S1}/message?limit=100&order=desc`]));
  });
});

describe("GET /notes/<id>", () => {
  test("answers the piece's brief and summary, and null for each it has none of", async () => {
    const root = await repoWithGraph();
    await ok(root, ["add", "b", "--title", "B", "--mode", "build", "--brief", "Owns src/b.ts.\n\nKeep the API."]);
    await ok(root, ["done", "b", "--summary", "Built b."]);
    const port = await serve(root);
    expect(await get(port, "/notes/b")).toMatchObject({ status: 200, body: { brief: "Owns src/b.ts.\n\nKeep the API.", summary: "Built b." } });
    expect(await get(port, "/notes/a")).toMatchObject({ status: 200, body: { brief: null, summary: null } });
    expect((await get(port, "/notes/Bad_Id")).status).toBe(400);
    expect((await get(port, "/notes/b", `evil.example:${port}`)).status).toBe(403);
  });
});

describe("GET /log, /usage and /subagents/<id>", () => {
  test("/log answers the log, oldest first, and with since only what came after; only to the viewer's own Host", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    expect(await get(port, "/log")).toMatchObject({ status: 200, body: [] });
    await recordIn(root, "a", S1, { kind: "working" }, "2026-12-01T10:00:00.000Z");
    await recordIn(root, "a", S1, { kind: "said", text: "Done." }, "2026-12-01T10:01:00.000Z");
    expect((await get(port, "/log")).body).toMatchObject([{ data: { to: "building" } }, { data: { to: "needs_you" } }]);
    expect((await get(port, "/log?since=2026-12-01T10:00:00.000Z")).body).toMatchObject([{ data: { to: "needs_you" } }]);
    expect((await get(port, "/log?since=soon")).status).toBe(400);
    expect((await get(port, "/log", `evil.example:${port}`)).status).toBe(403);
  });

  test("/usage answers the limits and each piece's cost; /subagents/<id> a piece's subagents", async () => {
    const root = await repoWithGraph();
    const at = "2026-12-01T10:00:00.000Z";
    const usage = { session_id: S1, at, cost: 2, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } };
    mkdirSync(join(root, ".atree", "usage"), { recursive: true });
    writeFileSync(join(root, ".atree", "usage", "a.json"), JSON.stringify(usage));
    writeFileSync(join(root, ".atree", "usage.json"), JSON.stringify({ at, five_hour: { utilization: 0.5, resets_at: null } }));
    const sub = { session_id: S2, title: "Explore", state: "finished", started_at: at, at };
    mkdirSync(join(root, ".atree", "subagents"), { recursive: true });
    writeFileSync(join(root, ".atree", "subagents", "a.json"), JSON.stringify([sub]));
    const port = await serve(root);
    expect(await get(port, "/usage")).toMatchObject({ status: 200, body: { limits: { five_hour: { utilization: 0.5 } }, pieces: [{ id: "a", usage }] } });
    expect(await get(port, "/subagents/a")).toMatchObject({ status: 200, body: [sub] });
    expect(await get(port, "/subagents/b")).toMatchObject({ status: 200, body: [] });
    expect((await get(port, "/subagents/Bad_Id")).status).toBe(400);
  });

  test("/events streams each new log entry as event: log", async () => {
    const root = await repoWithGraph();
    await recordIn(root, "a", S1, { kind: "working" });
    const port = await serve(root);
    const events = await subscribe(port);
    try {
      await recordIn(root, "a", S1, { kind: "said", text: "Done." }, "2026-12-01T10:01:00.000Z");
      expect(await events.next("log")).toMatchObject({ kind: "status", id: "a", at: "2026-12-01T10:01:00.000Z", data: { to: "needs_you" } });
    } finally {
      events.close();
    }
  });
});

function stubBrowser(): { env: Record<string, string>; opened: () => string | null } {
  const dir = tempDir();
  const log = join(dir, "opened.txt");
  const script = join(dir, "browser.sh");
  writeFileSync(script, `#!/bin/sh\nprintf '%s' "$1" > '${log}'\n`);
  chmodSync(script, 0o755);
  return { env: { BROWSER: script }, opened: () => (existsSync(log) ? readFileSync(log, "utf8") : null) };
}

/** The first of `n` ports in a row that are all free. */
async function freeRun(n: number): Promise<number> {
  for (let tries = 0; tries < 50; tries++) {
    const start = await freePort();
    if (start + n - 1 > 65_535) continue;
    const free = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        new Promise<boolean>((resolve) => {
          const probe = createServer();
          probe.once("error", () => resolve(false));
          probe.listen(start + i, "127.0.0.1", () => probe.close(() => resolve(true)));
        }),
      ),
    );
    if (free.every(Boolean)) return start;
  }
  throw new Error(`found no ${n} free ports in a row`);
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
    const r = await cli(root, ["open"], "", { ATREE_PORT: String(port), ...browser.env });
    const h = await health(port);
    if (h) detachedPids.push(h.pid);
    expect(r.code).toBe(0);
    expect(h).toMatchObject({ ok: true, root });
    expect(await waitFor(browser.opened)).toBe(`http://127.0.0.1:${port}/`);
  });

  test("reuses a server that already serves this repo", async () => {
    const root = await repoWithGraph();
    const port = await serve(root);
    const browser = stubBrowser();
    const r = await cli(root, ["open"], "", { ATREE_PORT: String(port), ...browser.env });
    expect(r.code).toBe(0);
    expect((await waitForHealth(port)).pid).toBe(servers[0]!.pid);
    expect(await waitFor(browser.opened)).toBe(`http://127.0.0.1:${port}/`);
  });

  test("without ATREE_PORT each repo gets its own port: the first that serves it, else the first free one", async () => {
    const base = await freeRun(3);
    const other = await repoWithGraph();
    servers.push(await startServe(other, base));
    const root = await repoWithGraph();
    const env = { ATREE_PORT: "", ATREE_PORT_BASE: String(base) };

    const first = stubBrowser();
    const r = await cli(root, ["open"], "", { ...env, ...first.env });
    expect(r).toMatchObject({ code: 0, stdout: `http://127.0.0.1:${base + 1}/\n` });
    const h = await health(base + 1);
    if (h) detachedPids.push(h.pid);
    expect(h).toMatchObject({ root });
    expect(await waitFor(first.opened)).toBe(`http://127.0.0.1:${base + 1}/`);

    const again = stubBrowser();
    expect((await cli(root, ["open"], "", { ...env, ...again.env })).stdout).toBe(`http://127.0.0.1:${base + 1}/\n`);
    expect((await health(base + 1))?.pid, "the same server").toBe(h?.pid);
    const back = stubBrowser();
    expect((await cli(other, ["open"], "", { ...env, ...back.env })).stdout).toBe(`http://127.0.0.1:${base}/\n`);
    expect(await health(base + 2), "nothing more started").toBeNull();
  });

  test("without ATREE_PORT a port something else holds is passed over", async () => {
    const base = await freeRun(2);
    const foreign = createServer((_, res) => res.end("<html>not atree</html>"));
    await new Promise<void>((ready) => foreign.listen(base, "127.0.0.1", () => ready()));
    try {
      const root = await repoWithGraph();
      const browser = stubBrowser();
      const r = await cli(root, ["open"], "", { ATREE_PORT: "", ATREE_PORT_BASE: String(base), ...browser.env });
      const h = await health(base + 1);
      if (h) detachedPids.push(h.pid);
      expect(r).toMatchObject({ code: 0, stdout: `http://127.0.0.1:${base + 1}/\n` });
      expect(h).toMatchObject({ root });
    } finally {
      foreign.close();
    }
  });

  test("exits 1 and opens nothing when the port serves another repo", async () => {
    const other = await repoWithGraph();
    const port = await serve(other);
    const root = await repoWithGraph();
    const browser = stubBrowser();
    const r = await cli(root, ["open"], "", { ATREE_PORT: String(port), ...browser.env });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(other);
    expect(r.stderr).toMatch(/ATREE_PORT/);
    await new Promise((res) => setTimeout(res, 200));
    expect(browser.opened()).toBeNull();
  });
});
