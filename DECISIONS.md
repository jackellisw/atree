# Decisions

Changes to the spec (`docs/agent-tree-spec.md`) and open items. Each entry says whether it is proposed, approved, or open.

## Phase 0 findings

Evidence: the raw payloads in `test/fixtures/hooks/`, captured by `test/spike/run-spike.sh` on Claude Code 2.1.332. `node test/spike/summarize.mjs` prints one line per fixture.

| Finding | Evidence |
| --- | --- |
| `UserPromptSubmit` and `Stop` fire once per turn in `-p`, interactive and `--bg` sessions. | every scenario |
| `-p` and interactive sessions use the `--session-id` they are given, and `--resume` keeps it. | `p-basic`, `p-resume`, `p-worktree`, `tmux` |
| `--bg` ignores `--session-id`. It prints `warning: --bg manages the session id; ignoring --session-id` and picks its own UUID. | `bg` |
| `--bg` refuses a folder that is not trusted yet: `Workspace not trusted. Run claude in <dir> once and accept the trust prompt`. | `bg` run before the trust prompt was accepted |
| `Notification` never fires in `-p` mode. A tool call that needs permission is denied with no event. | `p-permission` |
| In interactive and `--bg` sessions, `Notification` fires with `notification_type: "permission_prompt"` when a tool call waits for approval. | `tmux`, `bg` |
| `Notification` also fires with `notification_type: "idle_prompt"` 60 seconds after a turn ends, in interactive and `--bg` sessions. | `tmux`, `bg` |
| Interrupting a turn with Escape (denying the prompt) fires no `Stop`. | `tmux` with `--permission-mode manual` |
| With `-w <id>`, the payload's `cwd` is `<repo>/.claude/worktrees/<id>`. | `p-worktree`, `bg` |
| `-n <id>` shows as `session_title` on `UserPromptSubmit` only. | `p-worktree`, `bg` |

## Spec changes

### 1. Find a `--bg` session's node without `--session-id`

The spec has `launch` generate a UUID and pass `--session-id` for every node. Build nodes launch with `--bg`, which ignores it, so `mark` would never find them.

Proposal: `mark` looks up the node by `session_id` first. If none matches and the payload's `cwd` sits in `.claude/worktrees/<id>` of this repo, it uses node `<id>` and stores the payload's `session_id` on it. `launch` still passes `--session-id` for discuss nodes and passes none with `--bg`.

Status: approved 2026-11-27.

### 2. Hooks never move a node out of `done`

The spec exempts `done` nodes from `Stop` only. `idle_prompt` fires 60 seconds after the last turn, so a session that calls `atree done` and then goes idle would flip back to `needs_you`.

Proposal: `mark` leaves a `done` node unchanged for every hook event.

Status: approved 2026-11-27.

### 3. The tool is called atree, and its npm package is atree-cli

The npm names `agent-tree` and `atree` both belong to unrelated packages, so `npx agent-tree` would run someone else's code. The command, the plugin, the `/atree` skill, the `.atree/` folder and `ATREE_PORT` all use `atree`. The npm package is `atree-cli`, so users run `npx atree-cli open`. The spec keeps its file name, `docs/agent-tree-spec.md`.

Status: approved 2026-11-27.

### 4. The plugin carries its own copy of the CLI

The spec ships the CLI and viewer on npm only, and the hooks and skills call `atree` from `PATH`. A user who installs only the plugin would then have hooks that fail and skills that cannot run.

Change: the plugin carries a self-contained build of the CLI at `plugin/bin/atree`, with every dependency inlined, and the viewer at `plugin/bin/web/`. Both are committed, because Claude Code installs a plugin from the git repo with no build step. npm still ships `atree-cli` for `npx atree-cli open`.

Status: approved 2026-11-27 in the phase 4 sketch.

### 5. `atree goto` and the server's one action endpoint

The spec's server only reads. The operator asked to click a piece and land in its session: "I would love to be able to click on each one and it bring me to the session."

Change: `atree goto <id>` brings up a thread's live session, and `serve` gains one write, `POST /goto/<id>`, which runs the same code in the server process. It runs nothing but goto, for an id that parses as a `NodeId` and names a thread. It answers 403 unless the request carries `X-Atree: goto`, its `Host` is `127.0.0.1:<port>` or `localhost:<port>`, and its `Origin` is `http://` plus that `Host`. A page on another site cannot set `X-Atree` without a CORS preflight, which the server never answers, and the `Host` check stops DNS rebinding. Every other non-GET request stays 405.

Status: approved 2026-11-27 (the operator's request).

### 6. A thread can have children

The spec's schema notes, and `SCHEMA.md`, let only a head be a parent. A session that finds its piece too big for one session had no way to split it into smaller pieces.

Change: a thread can be a parent, as a head can. A parent still waits on all its children, as the spec says for every parent, so a queued thread with children is ready only when its dependencies and its children are all done. `atree status` and the viewer show a thread's children under it. A thread that a session has started shows how many of its children are done, as in `Building · 1/2 pieces done`. Cycles through a thread parent are refused like any other cycle. `done` refuses a thread whose children are not all done, and `add` refuses a new child under a thread that is done, so a split piece cannot finish ahead of its pieces. Heads stay groupings with no session of their own.

Status: approved 2026-11-27 with the roll-up sketch, which asks that a session can split its own piece.

### 7. A build queue starts pieces as their blockers finish

The spec has the user or the planning skill run `launch` for each ready piece, then come back after each piece finishes to launch what became ready. The request: the user marks pieces to build and walks away, and atree starts each piece as soon as its blockers are done and a build slot is free, one build at a time unless told otherwise, so the sessions do not thrash.

Change: `graph.json` gains two optional fields. `build_queue` lists the threads waiting to start, in order; the schema refuses an unknown id, a head and a duplicate. `max_builds`, a whole number of 1 or more, says how many build pieces may run at once, and is 1 when absent. A build piece holds a slot while it is `building` or `needs_you`. Discuss pieces need the user, so they never hold a slot and never wait for one. `atree build <id>...` or `atree build --all` appends queued threads to the queue, `--max <n>` sets `max_builds`, and `atree unbuild <id>` takes a thread out. The pump walks the queue in order: it drops an entry that is no longer a queued thread, and under the graph lock claims each ready one that has a slot (or is a discuss piece), then starts their sessions outside the lock. `build`, `unbuild` and `done` run it, and `atree pump` runs it by hand, so finishing one piece starts the next. A session that fails to start returns its piece to `queued` and to the front of the queue. `launch` now claims the piece too: it sets `building` in the same locked update that checks the piece is ready. The planning skill runs `atree build --all` after the user confirms. The viewer shows a queued draft as "In build queue · #n", or "Waiting on X · in queue".

Status: approved 2026-11-27 in the build queue sketch.

## Implementation notes

These follow from the spec and the approved changes. None of them changes the spec.

- `plugin/hooks/hooks.json` is the one table from hook event to status and activity. The fixture tests run every captured payload through every command it wires. Its `Notification` matcher takes `permission_prompt`, `idle_prompt` and `elicitation_dialog`.
- When a session with a new id fires in a node's worktree, it takes over the node and its `session_id` is replaced. The newest session in a worktree is the one doing the work.
- Two threads cannot share a `session_id`.
- A head with nothing under it shows `Waiting 0/0`, not `Done`.
- The server listens on 127.0.0.1 only. `ATREE_PORT` overrides port 4317, so tests never touch a real server.
- `/health` returns `{ ok, root, pid }`. `open` uses `root` to refuse a server that belongs to another repo; tests use `pid` to stop the server that `open` started detached.
- `open` honours `$BROWSER` and passes it to the `open` package as the app. Tests point it at a stub script, so no window opens.
- The viewer shows three kinds of card. A head is a goal. A draft is a thread no session has started (`queued` with no `session_id`): it is dimmed, with a dashed outline, and its status names what it waits on or says "Ready to launch". A thread is one a session has started. A queued thread that has a session reads "Starting". Since `launch` claims the piece, a launched piece reads "Building" at once.
- The viewer draws one tidy tree per root (a node with no parent), side by side in plan order. A card's place comes only from its parent and from a sibling thread it waits on. Such a piece stacks one row under that sibling, in its column, and the parent's line goes to the first step only. Children sit one row under their parent, centred under it, and subtrees never overlap, so tree lines never cross. Sibling order is plan order: ordering siblings by their dashed links would move cards when someone adds a link.
- Every other `depends_on` link is a dashed line that never moves a card. It curves to a card in the next row down. To any other card it hooks under its source, through the gap beside its target and into the target's top, so it never runs behind a card. A wait that a column already shows is not drawn. `node scripts/layout-proof.ts --before <old layout.ts>` measures crossings, lines through cards and line lengths for the sample plans in `scripts/plans.ts`.
- The plan fits the window with its top row a fixed margin below the top edge, centred across when it fits across.
- The viewer marks what is blocked on you. Needs-you cards are filled bordeaux with a white-smoke outline, and the route from each to what it unblocks turns taupe: the tree lines up to its heads and the dashed lines to the pieces waiting on it. The other dashed lines fade. Hovering or focusing a card shows that card's route and what it waits on instead. The filter row lists Needs-you pieces ranked by unblocks, so the first one is the answer that frees the most work.
- The viewer's one typeface is IBM Plex Sans (SIL Open Font License), the operator's choice, in weights 400, 500 and 600, self-hosted through `@fontsource/ibm-plex-sans` (latin subset). Ids and counts use it too, with `font-variant-numeric: tabular-nums`, and no monospace face. Vite bundles the woff2 files into `dist/web`, so the viewer needs no network, and `serve` sends them as `font/woff2`.
- The Playwright check runs with `npm run test:e2e`, not `npm test`, because it needs a downloaded browser (`npx playwright install chromium`).
- `add --brief <text>` writes the piece's brief to `.atree/briefs/<id>.md` through `store.ts`. `graph.json` keeps its schema. The brief is written after the node is added, so a refused `add` leaves no brief. An empty brief is refused.
- `done --summary <text>` writes what the piece decided or built to `.atree/summaries/<id>.md` through `store.ts`. `graph.json` keeps its schema. `done` writes the summary inside the same locked update that marks the node done, after `markDone` accepts it, so a refused `done` leaves none and whoever sees it done can read it. A summary comes with the first `done` only: a session already told the piece is done would never hear a later one, so `done --summary` on a done piece is refused. An empty summary is refused. `done` without a summary still works.
- The launch prompt lists, under "What earlier pieces decided", the summary of each done piece whose result reaches this one: each thread it waits on through `depends_on` or as a parent, and what each head it waits on waits on, through nested heads. A thread it waits on is not opened up, because that thread's own summary covers what came before it. A piece with no summary is left out. The prompt tells the session to finish with `atree done <id> --summary "..."` and how to split its piece into children.
- `atree context` brings what finished into a session that is still running. `plugin/hooks/hooks.json` runs it on `UserPromptSubmit`, beside `mark building`. It finds the thread the way `mark` does (`findThread`) and prints, as plain text, each piece upstream of it (the same set the launch prompt uses) that is done and that the session has not been told about, with its summary or a line saying it left none. It then records those ids in `.atree/told/<id>.json`, through `store.ts`, so the next prompt brings only newer ones. `launch` writes that file with every upstream piece, which are all done when a thread is ready, so the launch prompt's own `UserPromptSubmit` adds nothing. Like `mark`, it always exits 0, prints nothing on any error, and reads `graph.json` without writing it. The record is per thread, not per session, so a new session that takes over a thread hears only what finishes after that.
- This relies on Claude Code adding a blocking `UserPromptSubmit` hook's plain stdout to the conversation. The hooks reference says, under Exit code 0: "`UserPromptSubmit`, `UserPromptExpansion`, `SessionStart`, and `PostModelSwitch`: Claude Code adds plain-text stdout as context that Claude can see and act on." Under UserPromptSubmit decision control: "Plain text stdout: Claude Code adds stdout it treats as plain text to Claude's context" and "Plain stdout and the `additionalContext` value are each injected as a system reminder that starts with the hook's name; Claude reads both" ([hooks reference](https://code.claude.com/docs/en/hooks), read 2026-11-27). The `context` hook is not async: for an async hook, the same page says Claude Code delivers only "the `additionalContext` and `systemMessage` fields from the hook's JSON response" on the next turn (How async hooks execute). Plain stdout is capped at 10,000 characters; longer output is saved to a file and Claude sees its path and the first 2,000 characters (JSON output). Summaries are a few lines each, so a turn's roll-up stays far under that.
- `launch` checks that the node is a ready thread, sets it `building` and saves a discuss piece's session id in one `store.update`, under the lock. It spawns only after that write, so a second `launch`, or a pump, before the first hook fires sees the piece as started and starts nothing. A build piece keeps `session_id: null` until its first hook records the id `--bg` picked. Both write `.atree/told/<id>.json` before they spawn.
- A spawn that fails exits 1 and returns the piece to `queued` with the session id it was given cleared, so a retry is a fresh launch. The pump also puts it back at the front of the build queue, and `done` still exits 0, because the piece it finished is done whatever happens next.
- Sessions start with the environment `goto` gives a new terminal (`terminalEnv`): no `CLAUDECODE`, no `CLAUDE_CODE_*`, no `TMUX` or `TMUX_PANE`. `done`, and so the pump, runs inside a Claude Code session, and a child that inherits those would act as a nested session. tmux keeps `TMUX` and `TMUX_PANE`, which it needs to find the user's server and session. It sets its own for the window it opens.
- A session that splits its piece starts the children with `atree launch`, as the launch prompt says, not through the build queue. The parent holds its build slot while it waits on them, so with `max_builds` 1 a queued child would never start.
- `build <id>` refuses a head, an unknown id and a thread that is not `queued`, and changes nothing then. An id already in the queue keeps its place. `build --all` takes every queued thread in graph order, skipping those already in the queue. `build --max <n>` with no ids changes only the limit, then runs the pump. `status` prints `build queue: <ids>; <running> of <max> builds running` under the feature and `in build queue #n` on each queued thread in it.
- Claude runs from the repo root, even when `launch` runs in a subfolder or worktree.
- Discuss pieces open with `tmux new-window -d`. Inside tmux (`$TMUX` set) the window goes in the current session. Outside tmux it goes in a session named `atree`. `launch` checks with `has-session -t =atree` and creates the session when it is missing, then prints the attach command. `-d` keeps the user's view where it is when several pieces launch.
- The claude arguments follow `--` as separate arguments, so tmux runs claude without a shell and the prompt needs no quoting. This was checked against tmux 3.8 on a private socket.
- The prompt text lives in `src/launch.ts`. A piece with no brief is told to ask the user which files it owns.
- There is no `launch --ready`. The planning skill runs `atree build --all`, which starts the ready pieces and queues the rest.
- The phase 3 check runs the one ```sh block in `plan-feature/SKILL.md`. It reads the dependencies from the block's `depends` lines and the ready pieces from `status`, so the check follows the example if the example changes.
- `plugin.json` holds only name, version and description. Claude Code finds `skills/` and `hooks/hooks.json` at their default paths.
- The hooks run `node "${CLAUDE_PLUGIN_ROOT}/bin/atree" mark <status>`. Claude Code substitutes `${CLAUDE_PLUGIN_ROOT}` in hook commands and also exports it to hook processes ([plugin manifest reference, Environment variables](https://code.claude.com/docs/en/plugins/manifest-reference#environment-variables)). The hooks use shell form, which runs through `sh -c` ([hooks reference, Exec form and shell form](https://code.claude.com/docs/en/hooks)). The quotes keep a path with spaces as one word. The hooks reference recommends exec form with `args` for path placeholders. The plugin manifest reference's own hook examples use quoted shell form, and shell form does not depend on `args` support. The hooks call `node` explicitly, so they still run if a copy loses the executable bit.
- The skills run bare `atree`. Files in a plugin's `bin/` folder are on the Bash tool's `PATH` while the plugin is enabled ([plugin manifest reference, Standard layout](https://code.claude.com/docs/en/plugins/manifest-reference#standard-layout)). `${CLAUDE_PLUGIN_ROOT}` is not set in the Bash tool's environment (same page, Environment variables). It is substituted in skill text, but bare `atree` also covers the launch prompt's `atree done <id>`, which is not skill text. The same page says claude.ai and Cowork do not install a plugin that has a top-level `bin/`. atree needs a local `claude` and tmux, so those apps could not run it anyway.
- `npm run build` builds `dist/` (for npm) and then `plugin/bin/` (for the plugin). `scripts/build-plugin.mjs` writes the plugin bundle: tsup with `noExternal`, plus a `createRequire` banner, because commander and proper-lockfile call `require()`. The tests build only `dist/` and compare the committed `plugin/bin/` with a fresh build in a temp dir, so a stale bundle fails `npm test`.
- The bundle has `open` but not its private `xdg-open` script, so on Linux `open` uses the system `xdg-open`.
- `.claude-plugin/marketplace.json` at the repo root lists the plugin at `./plugin`. The install id is `atree@atree`.
- `plugin.json` pins `version`, so an installed copy stays on it until the version changes ([plugin loading reference, Versions and updates](https://code.claude.com/docs/en/plugins/loading#versions-and-updates)). A test keeps it equal to `package.json`'s version. Each release bumps both.
- `npm run schema` writes `SCHEMA.md` from `scripts/schema.ts`. The JSON Schema part comes from `z.toJSONSchema(Graph)`. The rules zod cannot express (unique ids, parents are heads, no cycles) are written out by hand in the same script, next to the field table and the status rules. A test fails when `SCHEMA.md` differs from the script's output. The script runs on Node's built-in type stripping (Node 22.18 or later).
- The phase 4 check never starts a Claude session. It runs only `claude plugin validate`, `claude plugin marketplace add` and `claude plugin install`, with a temp `HOME` and `CLAUDE_CONFIG_DIR`, no credentials, and every proxy pointed at a closed port, so only 127.0.0.1 is reachable. The marketplace is a copy of this checkout's `.claude-plugin/` and `plugin/`, served over git's smart HTTP protocol on 127.0.0.1. A local-directory marketplace would load the plugin in place, but a git marketplace is copied into `cache/atree/atree/<version>/` as it is from GitHub ([plugin loading reference, In-place and copied plugins](https://code.claude.com/docs/en/plugins/loading#in-place-and-copied-plugins)). The copy keeps `bin/atree` executable.
- The npx check packs the package with `npm pack`, then runs `npx --package <tarball> atree` with an empty npm cache. It needs the npm registry.

- `atree activity` records what each thread's session is doing right now, from hooks alone. `plugin/hooks/hooks.json` runs it on `UserPromptSubmit`, `PreToolUse`, `PermissionRequest` and `Stop`, beside the `mark` hooks, which are unchanged. Each activity hook sets `"async": true`, so it runs in the background and no tool call waits on atree ([hooks reference, Run hooks in the background](https://code.claude.com/docs/en/hooks#run-hooks-in-the-background)). `PermissionRequest` fires the moment Claude Code is about to ask for permission and carries `tool_name` and `tool_input` but no `tool_use_id`. The `Notification` with `permission_prompt` fires only after the prompt has waited about six seconds ([hooks reference, PermissionRequest](https://code.claude.com/docs/en/hooks#permissionrequest)). The fixtures show the same six-second gap.
- Activity is one record per thread, `{ session_id, at, kind, text }`, in `.atree/activity/<id>.json`, written only by `store.ts`. `kind` is `tool`, `permission`, `said` or `working`. The text table lives in `src/hooks.ts`. Paths show relative to the thread's worktree, every text is one line of at most 140 characters cut at a word, and a prompt's text is never stored. `activity` finds the thread the way `mark` does (`findThread`), reads `graph.json` but never writes it, and never records a `session_id` on the graph.
- Claude Code starts each async hook as its own process, and the hooks reference says matching hooks run in parallel. `PermissionRequest` starts about 44 ms after `PreToolUse` for the same call. With a plain rename, the tool text won 4 runs in 40 at that gap, so the viewer would hide a waiting permission. Each write now takes a lock on its thread's file (`.atree/activity/<id>.lock`) and keeps the event whose hook process started later (`at` is `performance.timeOrigin`). After the fix, 40 of 40 runs kept the permission at gaps of 44, 20 and 5 ms, and at 44 ms with 32 busy processes.
- `Stop` with no `last_assistant_message` shows `Finished its turn`, so a stale tool line does not stay up. `PostToolUse` is captured in the fixtures but not wired. It fires after the tool has run, and the next `PreToolUse` or `Stop` follows it, so it would cost a process per tool call to say little.
- `serve` sends activity on `/events` as `event: activity` messages with `{ id, ...activity }`: every current one on connect, then one per change, and `{ id, gone: true }` when a file is deleted. Graph messages stay unnamed, so a client that listens only for `message` sees no change. `GET /activity` returns the current list.
- In `-p` mode Claude Code kills async hooks still running at teardown (hooks reference, Run hooks in the background), so a `-p` session's last `Stop` activity can be lost. atree launches discuss pieces interactively and build pieces with `--bg`, so this does not affect launched pieces.
- The viewer shows activity only on a thread that is building or needs you. Draft, head and done cards show none, even when an old activity file remains. The activity line sits under the title. A permission ask or a session's last words take a second line when the title fits on one line. Tool lines stay on one line, because they change on every tool call. Each Needs-you chip shows its reason under its title, with the full text in the chip's tooltip. The card grew from 92 to 112 px tall to make room. On every connect and reconnect, the viewer clears its activity map, because the server resends every current activity on connect.
- The viewer is dark only, whatever the system theme, as the operator's style reference is. The light palette was removed.
- The viewer draws every colour from the operator's five-colour palette: black `#0a0908`, night bordeaux `#49111c`, white smoke `#f2f4f3`, dusty taupe `#a9927d` and stone brown `#5e503f`. Steps such as the card surface, dots and faded links are `color-mix()` blends of two palette colours. A card that needs you has a bordeaux fill and a white-smoke outline, and the routes into what it blocks are taupe. Queued and done marks use a 50/50 taupe and stone blend, because stone alone is 2.55:1 on black, under the 3:1 a status mark needs. `test/palette.test.ts` fails on any other colour literal in `web/src`, `web/index.html` or `assets/`.

- `atree goto <id>` gathers its facts at once and decides in `planGoto`, a pure function over them: tmux windows and clients, `claude agents --json --all`, `ps -e` and, when Hyprland runs, `hyprctl clients -j`. It takes the first match in this order. A tmux window named `<id>` with a tmux client: `tmux select-window`, `switch-client` when that client shows another session, then focus the window that hosts the client. The same window with no client: `tmux attach` in a new terminal. An interactive session whose `sessionId` is the piece's `session_id` (a session started outside atree that the hooks adopted): focus the window above it. A background session named `<id>`: `claude attach <job id>` in a new terminal. Otherwise it exits 1 with "No live session for `<id>`".
- To find a window, goto walks a process's parents in the `ps` table to the first pid that owns a Hyprland window, then runs `hyprctl dispatch focuswindow pid:<pid>`. Hyprland is asked only when `hyprctl` is on `PATH` and `HYPRLAND_INSTANCE_SIGNATURE` is set; otherwise goto focuses nothing and says where the session runs. Ghostty runs all its windows as one process, so focusing by pid can raise another Ghostty window. The note names the tty so the user can find the right one. A session under herdr has no window of its own (herdr's parent is Hyprland), so goto reports its tty and the processes above it.
- T3 Code has no link that opens a given thread: its `t3code://` handler does pairing and OAuth only. A session under T3 Code (an ancestor's command line contains `t3code`) brings up the T3 Code window with `focuswindow class:com.t3tools.T3Code` and names the thread to open. atree cannot pick the thread.
- goto attaches a background session by its job id, not its name. `claude attach` (Claude Code 2.1.332) matches names by parts and reads a name that looks like hex, such as `cafe`, as the start of an id, so `claude attach api` could pick `delivery-api`. It attaches finished sessions too, so a done build piece still opens. A live session (`working` or `blocked`) wins over a finished one, then the newest.
- A new terminal is `$ATREE_TERMINAL`, a command prefix such as `ghostty -e`, else `xdg-terminal-exec` on Linux when it is on `PATH`. A terminal that exits non-zero within 500 ms counts as none. With none, `goto` prints the command and exits 2, and the viewer copies it to the clipboard. `--print` prints the commands and runs nothing.
- The viewer's thread cards (Starting, Building, Needs you, Done) are buttons: a click, Enter or Space runs goto, and a toast says what happened. Drafts and heads have no session and stay as they were. A Needs-you chip opens its session, and the square button beside it centres the card on the map. The tests run goto against stub programs on a `PATH` that holds only the stubs and git, so no real tmux, claude, ps, Hyprland or terminal can run.
- Each node carries the fixed card size as `initialWidth` and `initialHeight`. Without it React Flow hides a node it is given anew until it measures it again, so the click that follows the hover re-render landed on the pane.

## Open items

- A build piece holds its slot while it is `needs_you`, as the build queue sketch asks. A `--bg` session that ends its turn without running `atree done`, to ask a question or after an error, keeps the queue waiting until someone answers it or runs `done`.

- A roll-up reaches a session only with the user's next message, because it rides on `UserPromptSubmit`. A `--bg` build piece that split itself and finished its turn hears nothing until someone sends it a message.
- `Notification` cannot be captured headlessly. The spike drives an interactive session in tmux to capture it, so the fixtures are real but the capture step is not a pure `claude -p` script.
- A repo must be trusted in Claude Code before `launch` can start a `--bg` session. `launch` reports Claude's error as it is. It does not accept the trust prompt for the user. The plan-feature skill tells the user how to accept it.
