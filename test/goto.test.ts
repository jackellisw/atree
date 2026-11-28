import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync } from "node:fs";
import { type Facts, type Piece, type Proc, desktopRunning, opensSession, planGoto, shellCommand, terminalFor } from "../src/goto.js";
import { cleanEnv } from "../src/opencode.js";
import type { NodeId } from "../src/schema.js";
import { cli, freePort, hyprReply, ok, post, psReply, sessionStubs, startServe, startedIn, stopServe, tempDir, tempRepo, tmuxReply, worktreeDir } from "./helpers.js";

const id = (s: string) => s as NodeId;

const piece = (over: Partial<Piece> = {}): Piece => ({ id: id("schema"), title: "Event schema", session_id: null, dir: "/repo", ...over });
const facts = (over: Partial<Facts> = {}): Facts => ({ root: "/repo", windows: [], clients: [], processes: [], hypr: null, ...over });
const SID = "ses_schema1";

/** A Ghostty window (pid 9693) running a shell that runs a tmux client (pid 300) and an OpenCode client (pid 400). */
const TERMINAL_TREE: Proc[] = [
  { pid: 1, ppid: 0, tty: "?", args: "/sbin/init" },
  { pid: 9693, ppid: 1, tty: "?", args: "/usr/bin/ghostty --gtk-single-instance=true" },
  { pid: 200, ppid: 9693, tty: "pts/2", args: "/usr/bin/zsh" },
  { pid: 300, ppid: 200, tty: "pts/2", args: "tmux attach -t atree" },
  { pid: 400, ppid: 200, tty: "pts/2", args: "opencode -s ses_schema1" },
];
/** Ghostty runs every window as one process, so its pid owns two windows. */
const GHOSTTY = [9693, 9693];

describe("where a piece's session lives", () => {
  const windows = [
    { target: "=work:2", session: "work", name: "other", path: "/repo" },
    { target: "=atree:1", session: "atree", name: "schema", path: "/repo" },
  ];

  test("tmux, a client on the window's session: select the window, then focus the terminal that hosts the client", () => {
    const clients = [{ pid: 300, tty: "/dev/pts/2", session: "atree", activity: 5 }];
    expect(planGoto(piece(), facts({ windows, clients, processes: TERMINAL_TREE, hypr: GHOSTTY }))).toEqual({
      run: [
        ["tmux", "select-window", "-t", "=atree:1"],
        ["hyprctl", "dispatch", "focuswindow", "pid:9693"],
      ],
      outcome: { result: "focused", window: "terminal", note: "Focused ghostty. Showing Event schema in tmux on /dev/pts/2." },
    });
  });

  test("tmux, a client only on another session: switch that client, preferring a client of the window's session, then the latest", () => {
    const other = [
      { pid: 300, tty: "/dev/pts/2", session: "work", activity: 5 },
      { pid: 301, tty: "/dev/pts/7", session: "work", activity: 9 },
    ];
    expect(planGoto(piece(), facts({ windows, clients: other }))).toEqual({
      run: [
        ["tmux", "select-window", "-t", "=atree:1"],
        ["tmux", "switch-client", "-c", "/dev/pts/7", "-t", "=atree"],
      ],
      outcome: { result: "found", note: "Showing Event schema in tmux on /dev/pts/7." },
    });
    const mixed = [...other, { pid: 302, tty: "/dev/pts/4", session: "atree", activity: 1 }];
    expect(planGoto(piece(), facts({ windows, clients: mixed }))).toMatchObject({ run: [["tmux", "select-window", "-t", "=atree:1"]] });
  });

  test("tmux without Hyprland, or with no window above the client, selects the window and focuses nothing", () => {
    const clients = [{ pid: 300, tty: "/dev/pts/2", session: "atree", activity: 5 }];
    for (const hypr of [null, [12229]]) {
      expect(planGoto(piece(), facts({ windows, clients, processes: TERMINAL_TREE, hypr }))).toEqual({
        run: [["tmux", "select-window", "-t", "=atree:1"]],
        outcome: { result: "found", note: "Showing Event schema in tmux on /dev/pts/2." },
      });
    }
  });

  test("tmux with no client attached opens tmux attach in a new terminal", () => {
    expect(planGoto(piece(), facts({ windows }))).toEqual({ attach: ["tmux", "attach", "-t", "=atree:1"] });
  });

  test("a window name has to match the whole id", () => {
    expect(planGoto(piece({ id: id("schem") }), facts({ windows }))).toBeNull();
  });

  const WT = "/repo/.atree/worktrees/schema";
  const adopted = piece({ session_id: SID as Piece["session_id"], dir: WT });
  /** TERMINAL_TREE with an OpenCode client on the piece's session in place of the tmux client. */
  const openTree = (args: string, tty = "pts/2"): Proc[] => [...TERMINAL_TREE.slice(0, 3), { pid: 400, ppid: 200, tty, args }];

  test("a session with no window opens opencode -s in its folder, in a new terminal", () => {
    expect(planGoto(adopted, facts())).toEqual({ attach: ["opencode", "-s", SID, WT] });
    expect(planGoto(piece({ session_id: SID as Piece["session_id"] }), facts())).toEqual({ attach: ["opencode", "-s", SID, "/repo"] });
  });

  test("a piece with no session and no tmux window has nowhere to go", () => {
    expect(planGoto(piece(), facts({ processes: TERMINAL_TREE, hypr: GHOSTTY }))).toBeNull();
  });

  test("an OpenCode client already open on the session focuses the window of its nearest ancestor that has one", () => {
    expect(planGoto(adopted, facts({ processes: openTree(`opencode -s ${SID}`), hypr: GHOSTTY }))).toEqual({
      run: [["hyprctl", "dispatch", "focuswindow", "pid:9693"]],
      outcome: { result: "focused", window: "terminal", note: "Focused ghostty. The session is open on pts/2." },
    });
    expect(planGoto(adopted, facts({ processes: openTree(`opencode -s ${SID}`, "?"), hypr: GHOSTTY }))).toMatchObject({
      outcome: { note: "Focused ghostty. The session is open as process 400." },
    });
  });

  test("an open client with no window atree can focus, or without Hyprland, opens a new one instead", () => {
    const herdr: Proc[] = [
      { pid: 1000, ppid: 1, tty: "?", args: "/usr/bin/Hyprland" },
      { pid: 1100, ppid: 1000, tty: "pts/5", args: "/usr/bin/herdr" },
      { pid: 400, ppid: 1100, tty: "pts/6", args: `opencode -s ${SID}` },
    ];
    expect(planGoto(adopted, facts({ processes: herdr, hypr: GHOSTTY }))).toEqual({ attach: ["opencode", "-s", SID, WT] });
    expect(planGoto(adopted, facts({ processes: openTree(`opencode -s ${SID}`), hypr: null }))).toEqual({ attach: ["opencode", "-s", SID, WT] });
  });

  test("an open client must be on the piece's own session", () => {
    const other = openTree("opencode -s ses_someoneelse");
    expect(planGoto(adopted, facts({ processes: other, hypr: GHOSTTY }))).toEqual({ attach: ["opencode", "-s", SID, WT] });
  });

  test("opensSession knows the ways to open a session, and nothing else", () => {
    for (const args of [
      `opencode -s ${SID}`,
      `opencode --session ${SID}`,
      `opencode --session=${SID}`,
      `/home/u/.local/bin/opencode -s ${SID} /repo`,
      `node /home/u/.npm/bin/opencode --session ${SID}`,
      `opencode.exe -s ${SID}`,
    ]) {
      expect(opensSession(args, SID), args).toBe(true);
    }
    for (const args of [
      `opencode -s ${SID}x`,
      `opencode ${SID}`,
      `opencode -c -s`,
      `claude -s ${SID}`,
      `myopencode -s ${SID}`,
      `opencode-helper -s ${SID}`,
      `opencode --session=${SID}0`,
    ]) {
      expect(opensSession(args, SID), args).toBe(false);
    }
  });

  test("a tmux window beats an open client, which beats a new terminal", () => {
    const all = facts({ windows, processes: openTree(`opencode -s ${SID}`), hypr: GHOSTTY });
    expect(planGoto(adopted, all)).toEqual({ attach: ["tmux", "attach", "-t", "=atree:1"] });
    expect(planGoto(adopted, { ...all, windows: [] })).toMatchObject({ outcome: { window: "terminal" } });
    expect(planGoto(adopted, { ...all, windows: [], processes: [] })).toEqual({ attach: ["opencode", "-s", SID, WT] });
  });

  test("a window with the piece's name in another repo is not this piece's session", () => {
    const elsewhere = [{ target: "=atree:1", session: "atree", name: "schema", path: "/other-repo" }];
    expect(planGoto(piece(), facts({ windows: elsewhere }))).toBeNull();
    expect(planGoto(piece(), facts({ windows: [{ ...elsewhere[0]!, path: "/repository" }] }))).toBeNull();
    const inWorktree = [{ target: "=atree:1", session: "atree", name: "schema", path: WT }];
    expect(planGoto(piece(), facts({ windows: inWorktree }))).toEqual({ attach: ["tmux", "attach", "-t", "=atree:1"] });
  });

  test("a new terminal does not inherit tmux's, OpenCode's or Claude Code's session variables", () => {
    const env = {
      PATH: "/bin",
      TMUX: "/tmp/tmux-1000/default,1,0",
      TMUX_PANE: "%1",
      OPENCODE_SESSION_ID: "ses_caller",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      HOME: "/h",
    };
    expect(cleanEnv(env)).toEqual({ PATH: "/bin", HOME: "/h" });
  });

  test("ATREE_TERMINAL is a command prefix, else xdg-terminal-exec on Linux when it is on PATH, else none", () => {
    const withXdg = sessionStubs({ "xdg-terminal-exec": {} }).env.PATH;
    const without = tempDir();
    expect(terminalFor({ ATREE_TERMINAL: "ghostty  -e ", PATH: withXdg }, "linux")).toEqual(["ghostty", "-e"]);
    expect(terminalFor({ ATREE_TERMINAL: "", PATH: withXdg }, "linux")).toEqual(["xdg-terminal-exec"]);
    expect(terminalFor({ PATH: without }, "linux")).toBeNull();
    expect(terminalFor({ PATH: withXdg }, "darwin")).toBeNull();
  });

  test("the printed command quotes only what a shell would split", () => {
    expect(shellCommand(["tmux", "attach", "-t", "=atree:1"])).toBe("tmux attach -t =atree:1");
    expect(shellCommand(["tmux", "attach", "-t", "=my work:1"])).toBe("tmux attach -t '=my work:1'");
    expect(shellCommand(["x", "it's"])).toBe("x 'it'\\''s'");
  });
});

/** A repo with a head, a build thread that needs you, and a draft. api's session is API_SID; it has no worktree folder. */
async function repo(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  await ok(root, ["add", "webhooks", "--kind", "head", "--title", "Webhooks"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build", "--parent", "webhooks"]);
  await ok(root, ["add", "schema", "--title", "Event schema", "--mode", "discuss", "--parent", "webhooks"]);
  await startedIn(root, "api", API_SID, "needs_you");
  return root;
}

const API_SID = "ses_api1";

async function waitForCalls(get: () => unknown[], timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (get().length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
}

const HYPR_ON = { HYPRLAND_INSTANCE_SIGNATURE: "test-signature" };
const PS_TERMINAL = psReply(TERMINAL_TREE.map((p) => [p.pid, p.ppid, p.tty, p.args]));
/** api's session is open in an OpenCode client in Ghostty, outside tmux. */
const PS_OPEN = psReply([...TERMINAL_TREE.slice(0, 3), { pid: 400, ppid: 200, tty: "pts/2", args: `opencode -s ${API_SID}` }].map((p) => [p.pid, p.ppid, p.tty, p.args]));
/** No tmux server and no OpenCode client: api's session opens in a new terminal. */
const NO_WINDOW = { tmux: tmuxReply([]), ps: psReply([]) };

describe("atree goto", () => {
  test("opens opencode -s for the piece's session in xdg-terminal-exec, from the repo root, and runs no opencode itself", async () => {
    const root = await repo();
    const s = sessionStubs({ ...NO_WINDOW, opencode: {}, "xdg-terminal-exec": {} });
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r).toEqual({ code: 0, stdout: `atree: opened a terminal on api: opencode -s ${API_SID} ${root}\n`, stderr: "" });
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec")).toEqual([{ argv: ["opencode", "-s", API_SID, root], cwd: root }]);
    expect(s.calls("opencode")).toEqual([]);
    expect(s.calls("tmux").map((c) => c.argv[0]).sort()).toEqual(["list-clients", "list-windows"]);
  });

  test("opens the session in the piece's worktree when it has one", async () => {
    const root = await repo();
    mkdirSync(worktreeDir(root, "api"), { recursive: true });
    const s = sessionStubs({ ...NO_WINDOW, "xdg-terminal-exec": {} });
    expect((await cli(root, ["goto", "api"], undefined, s.env)).code).toBe(0);
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec").map((c) => c.argv)).toEqual([["opencode", "-s", API_SID, worktreeDir(root, "api")]]);
  });

  test("a tmux window with no client opens tmux attach in the ATREE_TERMINAL prefix", async () => {
    const root = await repo();
    const s = sessionStubs({ tmux: tmuxReply([["=atree:3", "atree", "api", root]]), term: {} }, { ATREE_TERMINAL: "term -e" });
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    await waitForCalls(() => s.calls("term"));
    expect(s.calls("term").map((c) => c.argv)).toEqual([["-e", "tmux", "attach", "-t", "=atree:3"]]);
  });

  test("a tmux window with a client selects it and focuses the client's terminal, and opens no terminal", async () => {
    const root = await repo();
    const s = sessionStubs(
      {
        tmux: tmuxReply([["=atree:3", "atree", "api", root]], [[300, "/dev/pts/2", "atree", 7]]),
        ps: PS_TERMINAL,
        hyprctl: hyprReply([[9693, "com.mitchellh.ghostty"]]),
        "xdg-terminal-exec": {},
      },
      HYPR_ON,
    );
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("atree: Focused ghostty. Showing Delivery API in tmux on /dev/pts/2.\n");
    expect(s.calls("tmux").map((c) => c.argv).at(-1)).toEqual(["select-window", "-t", "=atree:3"]);
    expect(s.calls("hyprctl").map((c) => c.argv)).toEqual([["clients", "-j"], ["dispatch", "focuswindow", "pid:9693"]]);
    expect(s.calls("ps").map((c) => c.argv)).toEqual([["-e", "-o", "pid=", "-o", "ppid=", "-o", "tty=", "-o", "args="]]);
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });

  test("an OpenCode window already open on the session is focused, and no terminal opens", async () => {
    const root = await repo();
    const s = sessionStubs({ tmux: tmuxReply([]), ps: PS_OPEN, hyprctl: hyprReply([[9693, "com.mitchellh.ghostty"]]), "xdg-terminal-exec": {} }, HYPR_ON);
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r).toEqual({ code: 0, stdout: "atree: Focused ghostty. The session is open on pts/2.\n", stderr: "" });
    expect(s.calls("hyprctl").map((c) => c.argv).at(-1)).toEqual(["dispatch", "focuswindow", "pid:9693"]);
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });

  test("Hyprland is never asked without HYPRLAND_INSTANCE_SIGNATURE", async () => {
    const root = await repo();
    const s = sessionStubs({
      tmux: tmuxReply([["=atree:3", "atree", "api", root]], [[300, "/dev/pts/2", "atree", 7]]),
      ps: PS_TERMINAL,
      hyprctl: hyprReply([[9693, "com.mitchellh.ghostty"]]),
    });
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r).toMatchObject({ code: 0, stdout: "atree: Showing Delivery API in tmux on /dev/pts/2.\n" });
    expect(s.calls("hyprctl")).toEqual([]);
  });

  test("--print prints the commands and runs nothing", async () => {
    const root = await repo();
    const s = sessionStubs({ ...NO_WINDOW, "xdg-terminal-exec": {} });
    const r = await cli(root, ["goto", "api", "--print"], undefined, s.env);
    expect(r).toMatchObject({ code: 0, stdout: `opencode -s ${API_SID} ${root}\n` });
    expect(s.calls("xdg-terminal-exec")).toEqual([]);

    const t = sessionStubs({ tmux: tmuxReply([["=atree:3", "atree", "api", root]], [[300, "/dev/pts/2", "atree", 7]]) });
    const printed = await cli(root, ["goto", "api", "--print"], undefined, t.env);
    expect(printed).toMatchObject({ code: 0, stdout: "tmux select-window -t =atree:3\n", stderr: "atree: Showing Delivery API in tmux on /dev/pts/2.\n" });
    expect(t.calls("tmux").map((c) => c.argv[0])).not.toContain("select-window");
  });

  test("with no terminal to open it in, it prints the command and exits 2", async () => {
    const root = await repo();
    const s = sessionStubs(NO_WINDOW);
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe(`opencode -s ${API_SID} ${root}\n`);
    expect(r.stderr).toMatch(/ATREE_TERMINAL/);
  });

  test("a terminal that fails at once counts as no terminal", async () => {
    const root = await repo();
    const s = sessionStubs({ ...NO_WINDOW, "xdg-terminal-exec": { "*": { exit: 1 } } });
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe(`opencode -s ${API_SID} ${root}\n`);
    expect(s.calls("xdg-terminal-exec")).toHaveLength(1);
  });

  test("no session exits 1; so do a head, an unknown id and a bad id, and nothing opens", async () => {
    const root = await repo();
    const s = sessionStubs({ ...NO_WINDOW, "xdg-terminal-exec": {} });
    const cases: [string, RegExp][] = [
      ["schema", /No session for schema yet/],
      ["webhooks", /is a head/],
      ["missing", /unknown id "missing"/],
      ["Bad_Id", /invalid id/],
    ];
    for (const [arg, message] of cases) {
      const r = await cli(root, ["goto", arg], undefined, s.env);
      expect(r.code, arg).toBe(1);
      expect(r.stderr, arg).toMatch(message);
    }
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });

  test("a discuss piece with no session yet still opens its tmux window", async () => {
    const root = await repo();
    const s = sessionStubs({ tmux: tmuxReply([["=atree:4", "atree", "schema", root]]), "xdg-terminal-exec": {} });
    const r = await cli(root, ["goto", "schema"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec").map((c) => c.argv)).toEqual([["tmux", "attach", "-t", "=atree:4"]]);
  });
});

/** OpenCode Desktop running: its Electron main process and one of its helpers. */
const DESKTOP_PROCS: [number, number, string, string][] = [
  [500, 1, "?", "/usr/lib/opencode-desktop/ai.opencode"],
  [501, 500, "?", "/usr/lib/opencode-desktop/ai.opencode --type=renderer --enable-crash-reporter"],
];

describe("atree goto --in desktop", () => {
  const rpcCalls = (s: ReturnType<typeof sessionStubs>) => s.api().filter((c) => c.path.startsWith("/api/rpc/"));

  test("desktopRunning finds Desktop's main process, not its helpers or other apps", () => {
    const proc = (args: string): Proc => ({ pid: 2, ppid: 1, tty: "?", args });
    expect(desktopRunning([proc("/usr/lib/opencode-desktop/ai.opencode")])).toBe(true);
    expect(desktopRunning([proc("opencode-desktop %U")])).toBe(true);
    expect(desktopRunning([proc("/usr/lib/opencode-desktop/ai.opencode --type=gpu-process")])).toBe(false);
    expect(desktopRunning([proc("opencode -s ses_x"), proc("/usr/bin/opencode-desktop-helper")])).toBe(false);
  });

  test("asks the atree plugin to open the session, then focuses Desktop under Hyprland, opening no terminal", async () => {
    const root = await repo();
    const s = sessionStubs({ ...NO_WINDOW, ps: psReply(DESKTOP_PROCS), hyprctl: hyprReply([[500, "ai.opencode.desktop"]]), opencode: {}, "xdg-terminal-exec": {} }, HYPR_ON);
    const r = await cli(root, ["goto", "api", "--in", "desktop"], undefined, s.env);
    expect(r).toEqual({ code: 0, stdout: "atree: Opened Delivery API in OpenCode Desktop.\n", stderr: "" });
    expect(rpcCalls(s)).toEqual([expect.objectContaining({ method: "post", path: "/api/rpc/atree/open", data: { input: { sessionID: API_SID } } })]);
    expect(s.calls("hyprctl").map((c) => c.argv)).toContainEqual(["dispatch", "focuswindow", "class:ai.opencode.desktop"]);
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
    expect(s.calls("tmux")).toEqual([]);
  });

  test("without Hyprland it only asks the plugin", async () => {
    const root = await repo();
    const s = sessionStubs({ ...NO_WINDOW, ps: psReply(DESKTOP_PROCS), hyprctl: {}, opencode: {} });
    expect((await cli(root, ["goto", "api", "--in", "desktop"], undefined, s.env)).code).toBe(0);
    expect(rpcCalls(s)).toHaveLength(1);
    expect(s.calls("hyprctl")).toEqual([]);
  });

  test("starts Desktop when it is not running, after asking, so it opens the session once it loads", async () => {
    const root = await repo();
    const s = sessionStubs({ ...NO_WINDOW, opencode: {}, "opencode-desktop": {} });
    const r = await cli(root, ["goto", "api", "--in", "desktop"], undefined, s.env);
    expect(r.stdout).toBe("atree: Starting OpenCode Desktop on Delivery API. It opens the session once it loads.\n");
    expect(rpcCalls(s)).toHaveLength(1);
    await waitForCalls(() => s.calls("opencode-desktop"));
    expect(s.calls("opencode-desktop")).toEqual([{ argv: [], cwd: root }]);
  });

  test("says so when Desktop is not installed, or the plugin cannot take the request", async () => {
    const root = await repo();
    const none = sessionStubs({ ...NO_WINDOW, opencode: {} });
    const r = await cli(root, ["goto", "api", "--in", "desktop"], undefined, none.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/OpenCode Desktop is not installed/);

    const refused = sessionStubs({ ...NO_WINDOW, ps: psReply(DESKTOP_PROCS), opencode: { failRpc: true, failMessage: "RPC atree is not registered" } });
    const f = await cli(root, ["goto", "api", "--in", "desktop"], undefined, refused.env);
    expect(f.code).toBe(1);
    expect(f.stderr).toMatch(/RPC atree is not registered/);
  });

  test("needs a session, refuses --print, and takes only terminal or desktop", async () => {
    const root = await repo();
    const s = sessionStubs({ ...NO_WINDOW, ps: psReply(DESKTOP_PROCS), opencode: {} });
    expect((await cli(root, ["goto", "schema", "--in", "desktop"], undefined, s.env)).stderr).toMatch(/No session for schema yet/);
    expect((await cli(root, ["goto", "webhooks", "--in", "desktop"], undefined, s.env)).stderr).toMatch(/is a head/);
    expect((await cli(root, ["goto", "api", "--in", "desktop", "--print"], undefined, s.env)).stderr).toMatch(/--print shows terminal commands/);
    expect((await cli(root, ["goto", "api", "--in", "window"], undefined, s.env)).stderr).toMatch(/--in must be terminal or desktop, not "window"/);
    expect(rpcCalls(s)).toEqual([]);
  });
});

describe("POST /goto/<id>", () => {
  const servers: ChildProcess[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServe));
  });

  async function serve(tools: Parameters<typeof sessionStubs>[0], env?: Parameters<typeof sessionStubs>[1]) {
    const root = await repo();
    const s = sessionStubs(tools, env);
    const port = await freePort();
    servers.push(await startServe(root, port, s.env));
    const good = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "x-atree": "goto" };
    return { root, s, port, good };
  }

  test("a good request opens the session in a new terminal and says so", async () => {
    const { root, s, port, good } = await serve({ ...NO_WINDOW, "xdg-terminal-exec": {} });
    expect(await post(port, "/goto/api", good)).toEqual({ status: 200, body: { result: "opened", command: `opencode -s ${API_SID} ${root}` } });
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec")).toEqual([{ argv: ["opencode", "-s", API_SID, root], cwd: root }]);
  });

  test("localhost is the same server", async () => {
    const { port, s } = await serve({ ...NO_WINDOW, "xdg-terminal-exec": {} });
    const r = await post(port, "/goto/api", { host: `localhost:${port}`, origin: `http://localhost:${port}`, "x-atree": "goto" });
    expect(r.status).toBe(200);
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec")).toHaveLength(1);
  });

  test("with no terminal it answers the command to copy", async () => {
    const { root, port, good } = await serve(NO_WINDOW);
    expect(await post(port, "/goto/api", good)).toEqual({ status: 200, body: { result: "copy", command: `opencode -s ${API_SID} ${root}` } });
  });

  test("a focused window answers its note", async () => {
    const { s, port, good } = await serve({ tmux: tmuxReply([]), ps: PS_OPEN, hyprctl: hyprReply([[9693, "com.mitchellh.ghostty"]]) }, HYPR_ON);
    expect(await post(port, "/goto/api", good)).toEqual({
      status: 200,
      body: { result: "focused", window: "terminal", note: "Focused ghostty. The session is open on pts/2." },
    });
    expect(s.calls("hyprctl").map((c) => c.argv).at(-1)).toEqual(["dispatch", "focuswindow", "pid:9693"]);
  });

  test("refuses a request without the header, from another origin or for another host, and runs nothing", async () => {
    const { s, port, good } = await serve({ ...NO_WINDOW, "xdg-terminal-exec": {} });
    const { "x-atree": _, ...noHeader } = good;
    const { origin: __, ...noOrigin } = good;
    const refused: [string, Record<string, string>][] = [
      ["no X-Atree header", noHeader],
      ["a wrong X-Atree value", { ...good, "x-atree": "launch" }],
      ["no Origin", noOrigin],
      ["another site's Origin", { ...good, origin: "https://evil.example" }],
      ["an Origin on another port", { ...good, origin: `http://127.0.0.1:${port + 1}` }],
      ["the null Origin", { ...good, origin: "null" }],
      ["a rebound DNS name as Host", { ...good, host: `evil.example:${port}`, origin: `http://evil.example:${port}` }],
      ["a Host on another port", { ...good, host: `127.0.0.1:${port + 1}`, origin: `http://127.0.0.1:${port + 1}` }],
      ["an Origin for the other loopback name", { ...good, origin: `http://localhost:${port}` }],
    ];
    for (const [why, headers] of refused) expect((await post(port, "/goto/api", headers)).status, why).toBe(403);
    expect(s.calls("tmux")).toEqual([]);
    expect(s.calls("ps")).toEqual([]);
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });

  test("answers 400 for a bad id or a head, 404 for an unknown id or no session", async () => {
    const { s, port, good } = await serve({ ...NO_WINDOW, "xdg-terminal-exec": {} });
    expect(await post(port, "/goto/Bad_Id", good)).toMatchObject({ status: 400 });
    expect(await post(port, "/goto/%zz", good)).toMatchObject({ status: 400 });
    expect(await post(port, "/goto/webhooks", good)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/is a head/) } });
    expect(await post(port, "/goto/missing", good)).toMatchObject({ status: 404, body: { error: expect.stringMatching(/unknown id/) } });
    expect(await post(port, "/goto/schema", good)).toEqual({ status: 404, body: { error: "No session for schema yet" } });
    expect(await post(port, "/goto/api/extra", good)).toMatchObject({ status: 400 });
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });

  test("?in=desktop opens the session in Desktop; ?in= takes only terminal or desktop", async () => {
    const { s, port, good } = await serve({ ...NO_WINDOW, ps: psReply(DESKTOP_PROCS), opencode: {}, "xdg-terminal-exec": {} });
    expect(await post(port, "/goto/api?in=desktop", good)).toEqual({
      status: 200,
      body: { result: "focused", window: "desktop", note: "Opened Delivery API in OpenCode Desktop." },
    });
    expect(s.api().filter((c) => c.path === "/api/rpc/atree/open")).toHaveLength(1);
    expect(await post(port, "/goto/api?in=tab", good)).toEqual({ status: 400, body: { error: 'in must be terminal or desktop, not "tab"' } });
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });

  test("every other write stays 405, and GET /goto runs nothing", async () => {
    const { s, port, good } = await serve({ ...NO_WINDOW, "xdg-terminal-exec": {} });
    for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS"]) expect((await post(port, "/goto/api", good, method)).status, method).toBe(405);
    expect((await post(port, "/graph", good)).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${port}/goto/api`)).headers.get("content-type")).toMatch(/^text\/html/);
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
    expect(s.calls("tmux")).toEqual([]);
  });
});
