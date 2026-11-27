import type { ChildProcess } from "node:child_process";
import { request } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { type Facts, type Piece, type Proc, planGoto, shellCommand, terminalEnv, terminalFor } from "../src/goto.js";
import type { NodeId } from "../src/schema.js";
import {
  agentsReply,
  backgroundAgent,
  cli,
  freePort,
  hyprReply,
  interactiveAgent,
  ok,
  payload,
  psReply,
  sessionStubs,
  startServe,
  stopServe,
  tempDir,
  tempRepo,
  tmuxReply,
  worktreeDir,
} from "./helpers.js";

const id = (s: string) => s as NodeId;
const JOB = "1a2b3c4d";

const piece = (over: Partial<Piece> = {}): Piece => ({ id: id("schema"), title: "Event schema", session_id: null, ...over });
const facts = (over: Partial<Facts> = {}): Facts => ({ root: "/repo", windows: [], clients: [], agents: [], processes: [], hypr: null, ...over });
const SID = "55555555-5555-4555-8555-555555555555";

/** A Ghostty window (pid 9693) running a shell that runs a tmux client (pid 300) and a claude (pid 400). */
const TERMINAL_TREE: Proc[] = [
  { pid: 1, ppid: 0, tty: "?", args: "/sbin/init" },
  { pid: 9693, ppid: 1, tty: "?", args: "/usr/bin/ghostty --gtk-single-instance=true" },
  { pid: 200, ppid: 9693, tty: "pts/2", args: "/usr/bin/zsh" },
  { pid: 300, ppid: 200, tty: "pts/2", args: "tmux attach -t atree" },
  { pid: 400, ppid: 200, tty: "pts/2", args: "claude" },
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

  const t3Tree: Proc[] = [
    { pid: 1179, ppid: 1, tty: "?", args: "/usr/lib/systemd/systemd --user" },
    { pid: 6909, ppid: 1179, tty: "?", args: "/usr/lib/t3code-nightly/t3code --ozone-platform=wayland" },
    { pid: 7097, ppid: 6909, tty: "?", args: "/usr/lib/t3code-nightly/t3code --require app.asar" },
    { pid: 500, ppid: 7097, tty: "?", args: "claude --output-format stream-json" },
  ];
  const adopted = piece({ session_id: SID as Piece["session_id"] });
  const interactive = [interactiveAgent(SID, 500)];

  test("a session under T3 Code focuses the T3 Code window and says which thread to open", () => {
    expect(planGoto(adopted, facts({ agents: interactive, processes: t3Tree, hypr: [6909] }))).toEqual({
      run: [["hyprctl", "dispatch", "focuswindow", "class:com.t3tools.T3Code"]],
      outcome: { result: "focused", window: "t3code", note: "Focused T3 Code. Open the Event schema thread there." },
    });
    expect(planGoto(adopted, facts({ agents: interactive, processes: t3Tree }))).toEqual({
      run: [],
      outcome: { result: "found", note: "It runs in T3 Code. Open the Event schema thread there." },
    });
  });

  test("a session in a terminal focuses the window of its nearest ancestor that has one, and names the tty", () => {
    const agents = [interactiveAgent(SID, 400)];
    expect(planGoto(adopted, facts({ agents, processes: TERMINAL_TREE, hypr: GHOSTTY }))).toEqual({
      run: [["hyprctl", "dispatch", "focuswindow", "pid:9693"]],
      outcome: { result: "focused", window: "terminal", note: "Focused ghostty. The session runs on pts/2." },
    });
  });

  test("a session with no window above it, as in herdr, reports its tty and the processes above it", () => {
    const herdr: Proc[] = [
      { pid: 1000, ppid: 1, tty: "?", args: "/usr/bin/Hyprland" },
      { pid: 1100, ppid: 1000, tty: "pts/5", args: "/usr/bin/herdr" },
      { pid: 1200, ppid: 1100, tty: "pts/6", args: "-zsh" },
      { pid: 400, ppid: 1200, tty: "pts/6", args: "claude" },
    ];
    expect(planGoto(adopted, facts({ agents: [interactiveAgent(SID, 400)], processes: herdr, hypr: GHOSTTY }))).toEqual({
      run: [],
      outcome: { result: "found", note: "It runs on pts/6 under -zsh ← herdr ← Hyprland. atree can't bring that window up." },
    });
  });

  test("an interactive session must match the piece's recorded session id", () => {
    const agents = [interactiveAgent(SID, 400)];
    expect(planGoto(piece(), facts({ agents, processes: TERMINAL_TREE, hypr: GHOSTTY }))).toBeNull();
    expect(planGoto(piece({ session_id: "66666666-6666-4666-8666-666666666666" as Piece["session_id"] }), facts({ agents }))).toBeNull();
  });

  test("a background session named after the piece opens claude attach with its job id in a new terminal", () => {
    const agents = [backgroundAgent("other", "99999999"), backgroundAgent("api", JOB)];
    expect(planGoto(piece({ id: id("api") }), facts({ agents }))).toEqual({ attach: ["claude", "attach", JOB] });
  });

  test("a live background session wins over a finished one, then the newest", () => {
    const api = piece({ id: id("api") });
    const agents = [
      backgroundAgent("api", "00000001", "done", 3),
      backgroundAgent("api", "00000002", "working", 1),
      backgroundAgent("api", "00000003", "blocked", 2),
    ];
    expect(planGoto(api, facts({ agents }))).toEqual({ attach: ["claude", "attach", "00000003"] });
    expect(planGoto(api, facts({ agents: [backgroundAgent("api", "00000004", "done", 1), backgroundAgent("api", "00000005", "stopped", 2)] })))
      .toEqual({ attach: ["claude", "attach", "00000005"] });
  });

  test("an interactive entry, an unnamed entry, a partial name or a malformed entry is no background session", () => {
    const agents = [
      { pid: 1, cwd: "/r", kind: "interactive", startedAt: 1, sessionId: "s", name: "api", status: "idle" },
      { ...backgroundAgent("api", JOB), name: undefined },
      backgroundAgent("delivery-api", JOB),
      { kind: "background", name: "api", id: "not a job id", startedAt: 1 },
      "garbage",
    ];
    expect(planGoto(piece({ id: id("api") }), facts({ agents }))).toBeNull();
  });

  test("a tmux window beats an adopted session, which beats a background one", () => {
    const all = facts({
      windows,
      agents: [interactiveAgent(SID, 400), backgroundAgent("schema", JOB)],
      processes: TERMINAL_TREE,
      hypr: GHOSTTY,
    });
    expect(planGoto(adopted, all)).toEqual({ attach: ["tmux", "attach", "-t", "=atree:1"] });
    expect(planGoto(adopted, { ...all, windows: [] })).toMatchObject({ outcome: { window: "terminal" } });
    expect(planGoto(piece(), { ...all, windows: [] })).toEqual({ attach: ["claude", "attach", JOB] });
  });

  test("a window or background session with the piece's name in another repo is not this piece's session", () => {
    const elsewhere = [{ target: "=atree:1", session: "atree", name: "schema", path: "/other-repo" }];
    expect(planGoto(piece(), facts({ windows: elsewhere }))).toBeNull();
    const inWorktree = [{ target: "=atree:1", session: "atree", name: "schema", path: "/repo/.claude/worktrees/schema" }];
    expect(planGoto(piece(), facts({ windows: inWorktree }))).toEqual({ attach: ["tmux", "attach", "-t", "=atree:1"] });
    expect(planGoto(piece({ id: id("api") }), facts({ agents: [backgroundAgent("api", JOB, "working", 1, "/repository")] }))).toBeNull();
    const ownWorktree = backgroundAgent("api", JOB, "working", 1, "/repo/.claude/worktrees/api");
    expect(planGoto(piece({ id: id("api") }), facts({ agents: [ownWorktree] }))).toEqual({ attach: ["claude", "attach", JOB] });
  });

  test("t3code in a session's own arguments does not make it a T3 Code session", () => {
    const tree: Proc[] = [...TERMINAL_TREE.slice(0, 3), { pid: 400, ppid: 200, tty: "pts/2", args: "claude fix the t3code handler" }];
    expect(planGoto(adopted, facts({ agents: [interactiveAgent(SID, 400)], processes: tree, hypr: GHOSTTY }))).toMatchObject({
      outcome: { window: "terminal" },
    });
  });

  test("a new terminal does not inherit tmux's or Claude Code's session variables", () => {
    const env = { PATH: "/bin", TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%1", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", HOME: "/h" };
    expect(terminalEnv(env)).toEqual({ PATH: "/bin", HOME: "/h" });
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

/** A repo with a head, a build thread that needs you, and a draft. */
async function repo(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  await ok(root, ["add", "webhooks", "--kind", "head", "--title", "Webhooks"]);
  await ok(root, ["add", "api", "--title", "Delivery API", "--mode", "build", "--parent", "webhooks"]);
  await ok(root, ["add", "schema", "--title", "Event schema", "--mode", "discuss", "--parent", "webhooks"]);
  await ok(root, ["mark", "needs_you"], payload("Stop", SID, worktreeDir(root, "api")));
  return root;
}

async function waitForCalls(get: () => unknown[], timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (get().length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
}

const HYPR_ON = { HYPRLAND_INSTANCE_SIGNATURE: "test-signature" };
const PS_TERMINAL = psReply(TERMINAL_TREE.map((p) => [p.pid, p.ppid, p.tty, p.args]));
const background = (root: string) => ({ tmux: tmuxReply([]), claude: agentsReply([backgroundAgent("api", JOB, "working", 1, root)]) });

describe("atree goto", () => {
  test("opens claude attach for a background session in xdg-terminal-exec, from the repo root", async () => {
    const root = await repo();
    const s = sessionStubs({ ...background(root), "xdg-terminal-exec": {} });
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec")).toEqual([{ argv: ["claude", "attach", JOB], cwd: root }]);
    expect(s.calls("claude").map((c) => c.argv)).toEqual([["agents", "--json", "--all"]]);
    expect(s.calls("tmux").map((c) => c.argv[0]).sort()).toEqual(["list-clients", "list-windows"]);
  });

  test("a tmux window with no client opens tmux attach in the ATREE_TERMINAL prefix", async () => {
    const root = await repo();
    const s = sessionStubs({ tmux: tmuxReply([["=atree:3", "atree", "api", root]]), claude: agentsReply([]), term: {} }, { ATREE_TERMINAL: "term -e" });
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
        claude: agentsReply([]),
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

  test("a session under T3 Code focuses T3 Code and names the thread", async () => {
    const root = await repo();
    const s = sessionStubs(
      {
        tmux: tmuxReply([]),
        claude: agentsReply([interactiveAgent(SID, 500)]),
        ps: psReply([
          [6909, 1, "?", "/usr/lib/t3code-nightly/t3code --ozone-platform=wayland"],
          [500, 6909, "?", "claude --output-format stream-json"],
        ]),
        hyprctl: hyprReply([[6909, "com.t3tools.T3Code"]]),
      },
      HYPR_ON,
    );
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("atree: Focused T3 Code. Open the Delivery API thread there.\n");
    expect(s.calls("hyprctl").map((c) => c.argv).at(-1)).toEqual(["dispatch", "focuswindow", "class:com.t3tools.T3Code"]);
  });

  test("Hyprland is never asked without HYPRLAND_INSTANCE_SIGNATURE", async () => {
    const root = await repo();
    const s = sessionStubs({
      tmux: tmuxReply([["=atree:3", "atree", "api", root]], [[300, "/dev/pts/2", "atree", 7]]),
      claude: agentsReply([]),
      ps: PS_TERMINAL,
      hyprctl: hyprReply([[9693, "com.mitchellh.ghostty"]]),
    });
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r).toMatchObject({ code: 0, stdout: "atree: Showing Delivery API in tmux on /dev/pts/2.\n" });
    expect(s.calls("hyprctl")).toEqual([]);
  });

  test("--print prints the commands and runs nothing", async () => {
    const root = await repo();
    const s = sessionStubs({ ...background(root), "xdg-terminal-exec": {} });
    const r = await cli(root, ["goto", "api", "--print"], undefined, s.env);
    expect(r).toMatchObject({ code: 0, stdout: `claude attach ${JOB}\n` });
    expect(s.calls("xdg-terminal-exec")).toEqual([]);

    const t = sessionStubs({ tmux: tmuxReply([["=atree:3", "atree", "api", root]], [[300, "/dev/pts/2", "atree", 7]]), claude: agentsReply([]) });
    const printed = await cli(root, ["goto", "api", "--print"], undefined, t.env);
    expect(printed).toMatchObject({ code: 0, stdout: "tmux select-window -t =atree:3\n" });
    expect(t.calls("tmux").map((c) => c.argv[0])).not.toContain("select-window");
  });

  test("with no terminal to open it in, it prints the command and exits 2", async () => {
    const root = await repo();
    const s = sessionStubs(background(root));
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe(`claude attach ${JOB}\n`);
    expect(r.stderr).toMatch(/ATREE_TERMINAL/);
  });

  test("a terminal that fails at once counts as no terminal", async () => {
    const root = await repo();
    const s = sessionStubs({ ...background(root), "xdg-terminal-exec": { "*": { exit: 1 } } });
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe(`claude attach ${JOB}\n`);
    expect(s.calls("xdg-terminal-exec")).toHaveLength(1);
  });

  test("no live session exits 1; so do a head, an unknown id and a bad id, and nothing opens", async () => {
    const root = await repo();
    const s = sessionStubs({ tmux: tmuxReply([]), claude: agentsReply([backgroundAgent("other", JOB)]), "xdg-terminal-exec": {} });
    const cases: [string, RegExp][] = [
      ["api", /No live session for api/],
      ["schema", /No live session for schema/],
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

  test("a claude agents that fails still lets a tmux window open", async () => {
    const root = await repo();
    const s = sessionStubs({ tmux: tmuxReply([["=atree:3", "atree", "api", root]]), claude: { agents: { exit: 3 } }, "xdg-terminal-exec": {} });
    const r = await cli(root, ["goto", "api"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec").map((c) => c.argv)).toEqual([["tmux", "attach", "-t", "=atree:3"]]);
  });
});

type Reply = { status: number; body: unknown };

/** A raw request, so the test controls Host and Origin as an attacker's page or a rebound DNS name would. */
function post(port: number, path: string, headers: Record<string, string>, method = "POST"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers, setHost: false }, (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("POST /goto/<id>", () => {
  const servers: ChildProcess[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServe));
  });

  /** Tools are a function of the repo root, because a session only counts when it lives in that repo. */
  async function serve(tools: (root: string) => Parameters<typeof sessionStubs>[0], env?: Parameters<typeof sessionStubs>[1]) {
    const root = await repo();
    const s = sessionStubs(tools(root), env);
    const port = await freePort();
    servers.push(await startServe(root, port, s.env));
    const good = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "x-atree": "goto" };
    return { root, s, port, good };
  }

  test("a good request opens the session in a new terminal and says so", async () => {
    const { root, s, port, good } = await serve((root) => ({ ...background(root), "xdg-terminal-exec": {} }));
    expect(await post(port, "/goto/api", good)).toEqual({ status: 200, body: { result: "opened", command: `claude attach ${JOB}` } });
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec")).toEqual([{ argv: ["claude", "attach", JOB], cwd: root }]);
  });

  test("localhost is the same server", async () => {
    const { port, s } = await serve((root) => ({ ...background(root), "xdg-terminal-exec": {} }));
    const r = await post(port, "/goto/api", { host: `localhost:${port}`, origin: `http://localhost:${port}`, "x-atree": "goto" });
    expect(r.status).toBe(200);
    await waitForCalls(() => s.calls("xdg-terminal-exec"));
    expect(s.calls("xdg-terminal-exec")).toHaveLength(1);
  });

  test("with no terminal it answers the command to copy", async () => {
    const { port, good } = await serve(background);
    expect(await post(port, "/goto/api", good)).toEqual({ status: 200, body: { result: "copy", command: `claude attach ${JOB}` } });
  });

  test("a focused window answers its note", async () => {
    const { s, port, good } = await serve(
      () => ({
        tmux: tmuxReply([]),
        claude: agentsReply([interactiveAgent(SID, 400)]),
        ps: PS_TERMINAL,
        hyprctl: hyprReply([[9693, "com.mitchellh.ghostty"]]),
      }),
      HYPR_ON,
    );
    expect(await post(port, "/goto/api", good)).toEqual({
      status: 200,
      body: { result: "focused", window: "terminal", note: "Focused ghostty. The session runs on pts/2." },
    });
    expect(s.calls("hyprctl").map((c) => c.argv).at(-1)).toEqual(["dispatch", "focuswindow", "pid:9693"]);
  });

  test("refuses a request without the header, from another origin or for another host, and runs nothing", async () => {
    const { s, port, good } = await serve((root) => ({ ...background(root), "xdg-terminal-exec": {} }));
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
    expect(s.calls("claude")).toEqual([]);
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });

  test("answers 400 for a bad id or a head, 404 for an unknown id or no live session", async () => {
    const { s, port, good } = await serve((root) => ({ ...background(root), "xdg-terminal-exec": {} }));
    expect(await post(port, "/goto/Bad_Id", good)).toMatchObject({ status: 400 });
    expect(await post(port, "/goto/%zz", good)).toMatchObject({ status: 400 });
    expect(await post(port, "/goto/webhooks", good)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/is a head/) } });
    expect(await post(port, "/goto/missing", good)).toMatchObject({ status: 404, body: { error: expect.stringMatching(/unknown id/) } });
    expect(await post(port, "/goto/schema", good)).toEqual({ status: 404, body: { error: "No live session for schema" } });
    expect(await post(port, "/goto/api/extra", good)).toMatchObject({ status: 400 });
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
  });

  test("every other write stays 405, and GET /goto runs nothing", async () => {
    const { s, port, good } = await serve((root) => ({ ...background(root), "xdg-terminal-exec": {} }));
    for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS"]) expect((await post(port, "/goto/api", good, method)).status, method).toBe(405);
    expect((await post(port, "/graph", good)).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${port}/goto/api`)).headers.get("content-type")).toMatch(/^text\/html/);
    expect(s.calls("xdg-terminal-exec")).toEqual([]);
    expect(s.calls("claude")).toEqual([]);
  });
});
