import type { ChildProcess } from "node:child_process";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ViteDevServer, createServer } from "vite";
import { afterEach, expect, test } from "vitest";
import { freePort, ok, payload, startServe, stopServe, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const CONFIG = fileURLToPath(new URL("../web/vite.config.ts", import.meta.url));
const FIXTURE = new URL("./fixtures/transcripts/bg-touch-spike.jsonl", import.meta.url);
const S1 = "44444444-4444-4444-8444-444444444444";

let server: ChildProcess | undefined;
let vite: ViteDevServer | undefined;
const port = process.env.ATREE_PORT;
afterEach(async () => {
  await vite?.close();
  if (server) await stopServe(server);
  [vite, server] = [undefined, undefined];
  if (port === undefined) delete process.env.ATREE_PORT;
  else process.env.ATREE_PORT = port;
});

test("`vite web` passes every route the viewer calls on to atree serve, past its Host and Origin checks", async () => {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  await ok(root, ["add", "a", "--title", "A", "--mode", "build", "--brief", "The brief."]);
  const transcript = join(tempDir(), "session.jsonl");
  copyFileSync(FIXTURE, transcript);
  await ok(root, ["activity"], payload("UserPromptSubmit", S1, worktreeDir(root, "a"), { transcript_path: transcript }));
  const servePort = await freePort();
  server = await startServe(root, servePort);
  process.env.ATREE_PORT = String(servePort);
  vite = await createServer({ configFile: CONFIG, logLevel: "silent", server: { host: "127.0.0.1", port: 0 } });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (typeof address !== "object" || address === null) throw new Error("vite is not listening on a port");
  const dev = `http://localhost:${address.port}`;

  const read = async (path: string) => {
    const res = await fetch(`${dev}${path}`);
    expect(res.headers.get("content-type"), path).toBe("application/json");
    return { status: res.status, body: await res.json() };
  };
  expect(await read("/health")).toMatchObject({ status: 200, body: { ok: true } });
  expect(await read("/graph")).toMatchObject({ status: 200, body: { feature: "Feature" } });
  expect(await read("/activity")).toMatchObject({ status: 200, body: [{ id: "a" }] });
  expect(await read("/notes/a")).toEqual({ status: 200, body: { brief: "The brief.", summary: null } });
  expect(await read("/transcript/a")).toMatchObject({ status: 200, body: { messages: [{ role: "user" }, { role: "tool" }] } });

  // An unknown id is refused by goto itself, so this answer shows the request got past the checks in front of it.
  const res = await fetch(`${dev}/goto/nope`, { method: "POST", headers: { origin: dev, "x-atree": "goto" } });
  expect({ status: res.status, body: await res.json() }).toEqual({ status: 404, body: { error: 'unknown id "nope"' } });
});
