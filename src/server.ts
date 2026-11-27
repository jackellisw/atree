// Serves the viewer, /graph, /events and /health. Read-only: only store.ts writes graph.json.
import { createReadStream, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { watch } from "chokidar";
import * as store from "./store.js";

export const DEFAULT_PORT = 4317;

/** The port to serve on: 4317, or AGENT_TREE_PORT when set (tests use it to stay off 4317). */
export function serverPort(): number {
  const raw = process.env.AGENT_TREE_PORT;
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`AGENT_TREE_PORT is not a port: ${raw}`);
  return port;
}

export const serverUrl = (port: number) => `http://127.0.0.1:${port}/`;

/** graph.json as the client sees it: the stored graph, or why there is none. */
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

/** Serves `root`'s graph and the built viewer in `webDir` until the process exits. Resolves to the URL. */
export async function startServer(opts: { root: string; port: number; webDir: string }): Promise<string> {
  const { root, port } = opts;
  const webDir = resolve(opts.webDir);
  const clients = new Set<ServerResponse>();
  let lastSent: string | null = null;

  const send = (res: ServerResponse, json: string) => res.write(`data: ${json}\n\n`);

  // Writes rename a temp file over graph.json, so watch the folder, which may not exist yet.
  const graphFile = join(root, ".agent-tree", "graph.json");
  const watcher = watch(join(root, ".agent-tree"), { ignoreInitial: true, depth: 1 });
  watcher.on("all", (_event, path) => {
    if (resolve(path) !== graphFile) return;
    const next = snapshot(root);
    // An unreadable graph keeps the last good one on screen; /graph reports the error.
    if (!next.ok || next.json === lastSent) return;
    lastSent = next.json;
    for (const res of clients) send(res, next.json);
  });
  watcher.on("error", () => {
    // Not fatal: the viewer keeps the last graph it was sent.
  });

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
    const inside = target === webDir || target.startsWith(webDir + sep);
    const isFile = inside && statSync(target, { throwIfNoEntry: false })?.isFile() === true;
    // Page paths (no extension) fall back to the viewer's index.html; missing assets are 404.
    const path = isFile ? target : inside && extname(target) === "" ? join(webDir, "index.html") : null;
    if (path === null) return json(res, 404, { error: `not found: ${pathname}` });
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
      return json(res, 500, { error: `viewer not built: no ${path}; run npm run build` });
    }
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream", "cache-control": "no-cache" });
    createReadStream(path).pipe(res);
  };

  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "read-only server" });
    if (pathname === "/health") return json(res, 200, { ok: true, root, pid: process.pid });
    if (pathname === "/graph") {
      const now = snapshot(root);
      if (now.ok) {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(now.json);
      }
      return json(res, now.status, { error: now.message });
    }
    if (pathname === "/events") return events(req, res);
    return file(pathname, res);
  });

  try {
    await new Promise<void>((ready, fail) => {
      server.once("error", fail);
      server.listen(port, "127.0.0.1", () => ready());
    });
  } catch (err) {
    clearInterval(heartbeat);
    await watcher.close();
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new Error(`port ${port} is in use; set AGENT_TREE_PORT to serve on another port`);
    }
    throw err;
  }
  return serverUrl(port);
}
