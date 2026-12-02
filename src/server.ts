import { createReadStream, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { watch } from "chokidar";
import { GotoRefused, type Refusal, goto } from "./goto.js";
import { setAutopilot } from "./autopilot.js";
import { launch } from "./launch.js";
import { pump } from "./queue.js";
import { type HomePlan, homePlans } from "./registry.js";
import {
  type Activity,
  type ActivityMessage,
  GraphError,
  type LogEntry,
  NodeId,
  type Notes,
  OpenIn,
  type SentActivity,
  SessionId,
  type Subagents,
  type Transcript,
  type UsageReport,
} from "./schema.js";
import * as store from "./store.js";
import { worktreePath } from "./hooks.js";
import { messages } from "./opencode.js";
import { visibleMessages } from "./transcript.js";

export const DEFAULT_PORT = 4317;

/** How many of a session's newest messages to read for the viewer. Most tool-only turns show one line each. */
const MESSAGES_READ = 100;

export function serverPort(): number {
  const raw = process.env.ATREE_PORT;
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`ATREE_PORT is not a port: ${raw}`);
  return port;
}

export const serverUrl = (port: number) => `http://127.0.0.1:${port}/`;

type Snapshot = { ok: true; json: string } | { ok: false; status: 404 | 500; message: string };

function snapshot(root: string): Snapshot {
  try {
    return { ok: true, json: JSON.stringify(store.load(root)) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: err instanceof store.NoGraph ? 404 : 500, message };
  }
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function keepLastGraphOnScreen(): void {}

const REFUSAL_STATUS: Record<Refusal, 400 | 404> = { unknown: 404, head: 400, "no-session": 404 };

/**
 * Stops DNS rebinding, where another site's name is pointed at 127.0.0.1 so its page can read this server as its own.
 * The page's requests then carry that name as Host.
 */
function ownHost(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/**
 * The requests that act. A page on another site cannot send them: it has no way to set X-Atree without a CORS
 * preflight, which this server never answers, and its Origin differs.
 */
function sameServer(req: IncomingMessage, port: number, action: "goto" | "launch" | "autopilot"): boolean {
  return ownHost(req, port) && req.headers.origin === `http://${req.headers.host}` && req.headers["x-atree"] === action;
}

function servedFile(webDir: string, target: string): string | null {
  if (target !== webDir && !target.startsWith(webDir + sep)) return null;
  if (statSync(target, { throwIfNoEntry: false })?.isFile()) return target;
  const isPagePath = extname(target) === "";
  return isPagePath ? join(webDir, "index.html") : null;
}

export async function startServer(opts: { root: string; port: number; webDir: string }): Promise<string> {
  const { root, port } = opts;
  const webDir = resolve(opts.webDir);
  const clients = new Set<ServerResponse>();
  let lastSent: string | null = null;
  const lastActivity = new Map<NodeId, string>();

  const send = (res: ServerResponse, json: string) => res.write(`data: ${json}\n\n`);
  const sendActivity = (res: ServerResponse, json: string) => res.write(`event: activity\ndata: ${json}\n\n`);
  const sent = (id: NodeId, activity: Activity): SentActivity => ({ id, ...activity });
  const activityJson = (id: NodeId, activity: Activity) => JSON.stringify(sent(id, activity) satisfies ActivityMessage);

  const sendLog = (res: ServerResponse, entry: LogEntry) => res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
  // Only entries appended after the server starts are streamed; GET /log has the rest.
  let logOffset = store.logSize(root);

  const graphFile = join(root, ".atree", "graph.json");
  const logFile = join(root, ".atree", "log.jsonl");
  // At depth 0 chokidar 6 never reports graph.json inside a .atree/ created after the watch starts, so watch at depth 1.
  // Depth 1 also reaches .atree/activity/<id>.json.
  const watcher = watch(join(root, ".atree"), { ignoreInitial: true, depth: 1 });
  watcher.on("all", (event, path) => {
    const id = store.activityId(root, resolve(path));
    if (id !== null) return activityChanged(id, event === "unlink");
    if (resolve(path) === logFile) return logGrew();
    if (resolve(path) !== graphFile) return;
    const next = snapshot(root);
    if (!next.ok || next.json === lastSent) return;
    lastSent = next.json;
    for (const res of clients) send(res, next.json);
  });
  watcher.on("error", keepLastGraphOnScreen);

  function logGrew(): void {
    const read = store.readLogFrom(root, logOffset);
    logOffset = read.offset;
    for (const entry of read.entries) for (const res of clients) sendLog(res, entry);
  }

  function activityChanged(id: NodeId, unlinked: boolean): void {
    let json = JSON.stringify({ id, gone: true } satisfies ActivityMessage);
    if (!unlinked) {
      const activity = store.loadActivity(root, id);
      if (activity === null) return;
      json = activityJson(id, activity);
    }
    if (lastActivity.get(id) === json) return;
    lastActivity.set(id, json);
    for (const res of clients) sendActivity(res, json);
  }

  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(": ping\n\n");
  }, 15_000);
  heartbeat.unref();

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const events = (req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    const now = snapshot(root);
    if (now.ok) send(res, now.json);
    for (const { id, activity } of store.listActivity(root)) sendActivity(res, activityJson(id, activity));
    clients.add(res);
    req.on("close", () => clients.delete(res));
  };

  const file = (pathname: string, res: ServerResponse) => {
    let target: string;
    try {
      target = resolve(webDir, `.${decodeURIComponent(pathname)}`);
    } catch {
      return json(res, 404, { error: `not found: ${pathname}` });
    }
    const path = servedFile(webDir, target);
    if (path === null) return json(res, 404, { error: `not found: ${pathname}` });
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
      return json(res, 500, { error: `viewer not built: no ${path}; run npm run build` });
    }
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream", "cache-control": "no-cache" });
    createReadStream(path).pipe(res);
  };

  /** `session` names one of the piece's recorded subagents to bring up instead of the piece's own session. */
  const gotoRoute = async (req: IncomingMessage, res: ServerResponse, rawId: string, rawIn: string | null, rawSession: string | null) => {
    if (!sameServer(req, port, "goto")) return json(res, 403, { error: "goto needs the X-Atree header from the viewer's own page" });
    const id = NodeId.safeParse(rawId);
    if (!id.success) return json(res, 400, { error: `invalid id "${rawId}"` });
    const where = OpenIn.safeParse(rawIn ?? "terminal");
    if (!where.success) return json(res, 400, { error: `in must be terminal or desktop, not "${rawIn}"` });
    const session = rawSession === null ? undefined : SessionId.safeParse(rawSession).data;
    if (rawSession !== null && session === undefined) return json(res, 400, { error: `invalid session "${rawSession}"` });
    try {
      return json(res, 200, await goto(root, id.data, process.env, where.data, session));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof GotoRefused) return json(res, REFUSAL_STATUS[err.reason], { error: message });
      return json(res, err instanceof store.NoGraph ? 404 : 500, { error: message });
    }
  };

  /** Starts a session, so it spends the user's usage: only a Start button on the viewer's own page sends it. */
  const launchRoute = async (req: IncomingMessage, res: ServerResponse, rawId: string) => {
    if (!sameServer(req, port, "launch")) return json(res, 403, { error: "launch needs the X-Atree header from the viewer's own page" });
    const id = NodeId.safeParse(rawId);
    if (!id.success) return json(res, 400, { error: `invalid id "${rawId}"` });
    try {
      return json(res, 200, { note: await launch(root, id.data, process.env) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof GraphError) return json(res, 409, { error: message });
      return json(res, err instanceof store.NoGraph ? 404 : 500, { error: message });
    }
  };

  /** Turns autopilot on or off and runs the pump, so it can start sessions: only the viewer's own toggle sends it. */
  const autopilotRoute = async (req: IncomingMessage, res: ServerResponse, rawOn: string | null) => {
    if (!sameServer(req, port, "autopilot")) return json(res, 403, { error: "autopilot needs the X-Atree header from the viewer's own page" });
    if (rawOn !== "true" && rawOn !== "false") return json(res, 400, { error: `on must be true or false, not "${rawOn}"` });
    try {
      store.update(root, (g) => setAutopilot(g, { on: rawOn === "true" }));
      const { lines, errors } = await pump(root, process.env);
      return json(res, 200, { lines, errors });
    } catch (err) {
      return json(res, err instanceof store.NoGraph ? 404 : 500, { error: err instanceof Error ? err.message : String(err) });
    }
  };

  /** A piece's own files: its notes, and its session's conversation. Conversations can hold secrets. */
  const pieceRoute = (req: IncomingMessage, res: ServerResponse, rawId: string, answer: (id: NodeId) => void) => {
    if (!ownHost(req, port)) return json(res, 403, { error: "only the viewer's own page, at 127.0.0.1 or localhost, can read this" });
    const id = NodeId.safeParse(rawId);
    if (!id.success) return json(res, 400, { error: `invalid id "${rawId}"` });
    answer(id.data);
  };

  const usage = (res: ServerResponse) =>
    json(res, 200, { limits: store.readLimits(root), pieces: store.listPieceUsage(root) } satisfies UsageReport);

  const subagents = (res: ServerResponse, id: NodeId) => json(res, 200, store.readSubagents(root, id) satisfies Subagents);

  /** The event log, oldest first; `since` keeps only entries after that ISO time. It holds questions and answers, so it is read like a piece's own files. */
  const log = (req: IncomingMessage, res: ServerResponse, since: string | null) => {
    if (!ownHost(req, port)) return json(res, 403, { error: "only the viewer's own page, at 127.0.0.1 or localhost, can read this" });
    if (since !== null && Number.isNaN(Date.parse(since))) return json(res, 400, { error: `since must be an ISO time, not "${since}"` });
    return json(res, 200, store.readLog(root, since === null ? {} : { since }) satisfies LogEntry[]);
  };

  /** Every plan on the machine, for the home view. It names other repos and what their sessions said, so it is read like a piece's own files. */
  const plans = (req: IncomingMessage, res: ServerResponse) => {
    if (!ownHost(req, port)) return json(res, 403, { error: "only the viewer's own page, at 127.0.0.1 or localhost, can read this" });
    void homePlans(process.env).then((body: HomePlan[]) => json(res, 200, body));
  };

  const notes = (res: ServerResponse, id: NodeId) =>
    json(res, 200, { brief: store.readBrief(root, id), summary: store.readSummary(root, id) } satisfies Notes);

  /** Asks the OpenCode service for the session the graph records on the piece, never one named by the request. */
  const transcript = async (res: ServerResponse, id: NodeId) => {
    let sessionId: string | null = null;
    try {
      const n = store.load(root).nodes.find((x) => x.id === id);
      sessionId = n?.kind === "thread" ? n.session_id : null;
    } catch (err) {
      return json(res, err instanceof store.NoGraph ? 404 : 500, { error: err instanceof Error ? err.message : String(err) });
    }
    if (sessionId === null) return json(res, 404, { error: `no conversation recorded for ${id} yet` });
    let body: Transcript;
    try {
      body = { messages: visibleMessages(await messages(sessionId, MESSAGES_READ, root, process.env), worktreePath(root, id)) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(message)) return json(res, 404, { error: `the session for ${id} is gone` });
      return json(res, 502, { error: message });
    }
    return json(res, 200, body);
  };

  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "POST" && pathname.startsWith("/goto/")) return void gotoRoute(req, res, pathname.slice("/goto/".length), searchParams.get("in"), searchParams.get("session"));
    if (req.method === "POST" && pathname.startsWith("/launch/")) return void launchRoute(req, res, pathname.slice("/launch/".length));
    if (req.method === "POST" && pathname === "/autopilot") return void autopilotRoute(req, res, searchParams.get("on"));
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "the only writes are POST /goto/<id>, POST /launch/<id> and POST /autopilot" });
    if (pathname === "/health") return json(res, 200, { ok: true, root, pid: process.pid });
    if (pathname === "/graph") {
      const now = snapshot(root);
      if (now.ok) {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(now.json);
      }
      return json(res, now.status, { error: now.message });
    }
    if (pathname === "/activity") return json(res, 200, store.listActivity(root).map(({ id, activity }) => sent(id, activity)));
    if (pathname === "/events") return events(req, res);
    if (pathname === "/log") return log(req, res, searchParams.get("since"));
    if (pathname === "/usage") return usage(res);
    if (pathname === "/plans") return plans(req, res);
    if (pathname.startsWith("/subagents/")) return pieceRoute(req, res, pathname.slice("/subagents/".length), (id) => subagents(res, id));
    if (pathname.startsWith("/notes/")) return pieceRoute(req, res, pathname.slice("/notes/".length), (id) => notes(res, id));
    if (pathname.startsWith("/transcript/")) return pieceRoute(req, res, pathname.slice("/transcript/".length), (id) => void transcript(res, id));
    return file(pathname, res);
  });

  // Changes made before chokidar's first scan finishes are never reported, so listen only after it.
  await new Promise<void>((ready) => watcher.once("ready", () => ready()));
  try {
    await new Promise<void>((ready, fail) => {
      server.once("error", fail);
      server.listen(port, "127.0.0.1", () => ready());
    });
  } catch (err) {
    clearInterval(heartbeat);
    await watcher.close();
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new Error(`port ${port} is in use; set ATREE_PORT to serve on another port`);
    }
    throw err;
  }
  return serverUrl(port);
}
