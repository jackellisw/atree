import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import openBrowser from "open";
import { z } from "zod";
import { findSession, goto, planCommands } from "../goto.js";
import { launch } from "../launch.js";
import { queueBuilds, unqueueBuild } from "../queue.js";
import { touch } from "../registry.js";
import { GraphError, OpenIn, parseNodeId } from "../schema.js";
import { DEFAULT_PORT, serverPort, serverUrl, startServer } from "../server.js";
import * as store from "../store.js";
import { command, printPump, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("launch")
    .argument("<id>", "a ready thread")
    .description("start the OpenCode session for a ready thread in its own worktree: build in the background, discuss also in a tmux window")
    .action(command(async (id: string) => console.log(await launch(repo(), parseNodeId(id), process.env))));

  program
    .command("goto")
    .argument("<id>", "a thread whose session is running")
    .option("--print", "print the commands that bring the session up in a terminal instead of running them")
    .option("--in <where>", "terminal (the OpenCode TUI) or desktop (OpenCode Desktop)", "terminal")
    .description("bring up a thread's session: in a terminal running the OpenCode TUI, or as a tab in OpenCode Desktop")
    .action(
      command(async (id: string, opts: { print?: boolean; in: string }) => {
        const root = repo();
        const nodeId = parseNodeId(id);
        const where = OpenIn.safeParse(opts.in);
        if (!where.success) throw new GraphError(`--in must be terminal or desktop, not "${opts.in}"`);
        if (where.data === "desktop") {
          if (opts.print) throw new GraphError("--print shows terminal commands; it does not go with --in desktop");
          const r = await goto(root, nodeId, process.env, "desktop");
          if ("note" in r) console.log(`atree: ${r.note}`);
          return;
        }
        if (opts.print) {
          const plan = await findSession(root, nodeId, process.env);
          for (const line of planCommands(plan)) console.log(line);
          if ("outcome" in plan) console.error(`atree: ${plan.outcome.note}`);
          return;
        }
        const r = await goto(root, nodeId, process.env);
        if (r.result === "focused" || r.result === "found") return console.log(`atree: ${r.note}`);
        if (r.result === "opened") return console.log(`atree: opened a terminal on ${id}: ${r.command}`);
        console.log(r.command);
        console.error('atree: no terminal to open it in. Run the command above, or set ATREE_TERMINAL to a prefix such as "ghostty -e"');
        process.exitCode = 2;
      }),
    );

  program
    .command("build")
    .argument("[ids...]", "queued threads, in the order they should start")
    .option("--all", "every queued thread, in graph order")
    .option("--max <n>", "how many build pieces may run at once (default 1); discuss pieces never wait for a slot")
    .description("queue threads to start as soon as their blockers are done and a build slot is free")
    .action(
      command(async (ids: string[], opts: { all?: boolean; max?: string }) => {
        if (ids.length > 0 && opts.all) throw new GraphError("give ids or --all, not both");
        if (ids.length === 0 && !opts.all && opts.max === undefined) throw new GraphError("name the threads to build, or pass --all");
        const max = opts.max === undefined ? undefined : Number(opts.max);
        if (max !== undefined && !(Number.isInteger(max) && max >= 1)) throw new GraphError(`--max needs a whole number of 1 or more, not "${opts.max}"`);
        const nodeIds = ids.map(parseNodeId);
        const root = repo();
        store.update(root, (g) => {
          const next = queueBuilds(g, opts.all ? "all" : nodeIds);
          return max === undefined ? next : { ...next, max_builds: max };
        });
        if (!(await printPump(root))) process.exitCode = 1;
      }),
    );

  program
    .command("unbuild")
    .argument("<id>")
    .description("take a thread out of the build queue")
    .action(
      command(async (id: string) => {
        const nodeId = parseNodeId(id);
        const root = repo();
        store.update(root, (g) => unqueueBuild(g, nodeId));
        if (!(await printPump(root))) process.exitCode = 1;
      }),
    );

  program
    .command("pump")
    .description("start what the build queue can start now; build, unbuild and done already do this")
    .action(
      command(async () => {
        if (!(await printPump(repo()))) process.exitCode = 1;
      }),
    );

  program
    .command("serve")
    .description("serve the viewer for this repo's graph and push changes as they happen")
    .action(
      command(async () => {
        const root = repo();
        const url = await startServer({ root, port: serverPort(), webDir: fileURLToPath(new URL("./web/", import.meta.url)) });
        await touch(root, { port: serverPort() });
        console.log(`atree: serving ${root} at ${url}`);
      }),
    );

  program
    .command("open")
    .description("open the viewer, starting serve in the background if it is not running")
    .action(command(openViewer));
}

const Health = z.object({ ok: z.literal(true), root: z.string() });

async function probe(url: string): Promise<{ state: "down" } | { state: "up"; root: string } | { state: "foreign" }> {
  let body: unknown;
  try {
    const res = await fetch(new URL("health", url), { signal: AbortSignal.timeout(500) });
    body = await res.json();
  } catch (err) {
    return err instanceof SyntaxError ? { state: "foreign" } : { state: "down" };
  }
  const health = Health.safeParse(body);
  return health.success ? { state: "up", root: health.data.root } : { state: "foreign" };
}

/** How many ports past the first `open` tries before it gives up, when ATREE_PORT does not pin one. */
const PORT_TRIES = 20;

/** The first port `open` tries: ATREE_PORT_BASE, else 4317. */
function portBase(): number {
  const raw = process.env.ATREE_PORT_BASE;
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port + PORT_TRIES - 1 > 65_535) throw new Error(`ATREE_PORT_BASE is not a port: ${raw}`);
  return port;
}

/**
 * Finds this repo's viewer, or starts one. With ATREE_PORT set, only that port is used. Otherwise each repo gets its
 * own: the first port from 4317 up that already serves this repo, else the first free one.
 */
async function openViewer(): Promise<void> {
  const root = repo();
  const pinned = process.env.ATREE_PORT !== undefined && process.env.ATREE_PORT !== "";
  const base = portBase();
  const candidates = pinned ? [serverPort()] : Array.from({ length: PORT_TRIES }, (_, i) => base + i);
  const looks = await Promise.all(candidates.map(async (port) => ({ port, found: await probe(serverUrl(port)) })));
  const mine = looks.find((l) => l.found.state === "up" && l.found.root === root);
  let port = mine?.port;
  if (port === undefined) {
    const free = looks.find((l) => l.found.state === "down");
    if (free === undefined) {
      const only = looks[0]!;
      if (pinned && only.found.state === "foreign") throw new Error(`port ${only.port} is in use by something else; set ATREE_PORT to use another port`);
      if (pinned && only.found.state === "up") {
        throw new Error(`port ${only.port} is serving ${only.found.root}, not ${root}; stop that server or set ATREE_PORT`);
      }
      throw new Error(`ports ${base}-${base + PORT_TRIES - 1} are all in use; set ATREE_PORT to a free port`);
    }
    port = free.port;
    // The CLI is bundled into one file, so import.meta.url here is the CLI itself.
    spawn(process.execPath, [fileURLToPath(import.meta.url), "serve"], {
      cwd: root,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ATREE_PORT: String(port) },
    }).unref();
    let found = await probe(serverUrl(port));
    const deadline = Date.now() + 5000;
    while (found.state === "down" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      found = await probe(serverUrl(port));
    }
    if (found.state === "down") throw new Error(`atree serve did not start on port ${port}`);
    if (found.state === "foreign" || found.root !== root) throw new Error(`port ${port} was taken while atree serve started; run atree open again`);
  }
  const url = serverUrl(port);
  const browser = process.env.BROWSER;
  await openBrowser(url, browser ? { app: { name: browser } } : {});
  console.log(url);
}
