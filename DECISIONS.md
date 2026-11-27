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

## Implementation notes

These follow from the spec and the approved changes. None of them changes the spec.

- `plugin/hooks/hooks.json` is the one table from hook event to status. The fixture tests run every phase 0 payload through the `mark` arguments it wires. Its `Notification` matcher takes `permission_prompt`, `idle_prompt` and `elicitation_dialog`.
- When a session with a new id fires in a node's worktree, it takes over the node and its `session_id` is replaced. The newest session in a worktree is the one doing the work.
- Two threads cannot share a `session_id`, and a parent must be a head.
- A head with nothing under it shows `Waiting 0/0`, not `Done`.
- The server listens on 127.0.0.1 only. `ATREE_PORT` overrides port 4317, so tests never touch a real server.
- `/health` returns `{ ok, root, pid }`. `open` uses `root` to refuse a server that belongs to another repo; tests use `pid` to stop the server that `open` started detached.
- `open` honours `$BROWSER` and passes it to the `open` package as the app. Tests point it at a stub script, so no window opens.
- The viewer draws one top-down tree per root (a node with no parent), side by side in plan order. A node sits one row below its parent, and a thread also sits below everything it depends on. Heads place by their parent only, so a head that depends on something under its own children cannot end up below itself. A link that spans rows runs through a lane reserved in each row it crosses, so it never passes behind a card. Solid lines are parent links and dashed lines are `depends_on`.
- The viewer marks what is blocked on you. Needs-you cards get an amber outline, and every link from a Needs-you piece to what it unblocks turns amber. The filter row lists Needs-you pieces ranked by unblocks, so the first one is the answer that frees the most work.
- The viewer's typeface is B612 (Airbus and Intactile's cockpit-display face, SIL Open Font License), self-hosted through `@fontsource/b612`. Vite bundles the woff2 files into `dist/web`, so the viewer needs no network, and `serve` sends them as `font/woff2`.
- The Playwright check runs with `npm run test:e2e`, not `npm test`, because it needs a downloaded browser (`npx playwright install chromium`).
- `add --brief <text>` writes the piece's brief to `.atree/briefs/<id>.md` through `store.ts`. `graph.json` keeps its schema. The brief is written after the node is added, so a refused `add` leaves no brief. An empty brief is refused.
- `launch` checks that the node is a ready thread and saves a discuss piece's session id in one `store.update`, under the lock. It spawns only after that write. A build launch writes nothing.
- `launch` leaves the status `queued`. The first `UserPromptSubmit` hook sets `building`. A second `launch` before that hook fires starts a second session. A spawn that fails exits 1 and keeps the saved id. A retry saves a new one.
- Claude runs from the repo root, even when `launch` runs in a subfolder or worktree.
- Discuss pieces open with `tmux new-window -d`. Inside tmux (`$TMUX` set) the window goes in the current session. Outside tmux it goes in a session named `atree`. `launch` checks with `has-session -t =atree` and creates the session when it is missing, then prints the attach command. `-d` keeps the user's view where it is when several pieces launch.
- The claude arguments follow `--` as separate arguments, so tmux runs claude without a shell and the prompt needs no quoting. This was checked against tmux 3.8 on a private socket.
- The prompt text lives in `src/launch.ts`. A piece with no brief is told to ask the user which files it owns.
- There is no `launch --ready`. The planning skill launches each piece that `atree status` marks `ready`.
- The phase 3 check runs the one ```sh block in `plan-feature/SKILL.md`. It reads the dependencies from the block's `depends` lines and the ready pieces from `status`, so the check follows the example if the example changes.
- `plugin.json` holds only name, version and description. Claude Code finds `skills/` and `hooks/hooks.json` at their default paths.

## Open items

- `Notification` cannot be captured headlessly. The spike drives an interactive session in tmux to capture it, so the fixtures are real but the capture step is not a pure `claude -p` script.
- The hook commands call `atree` from `PATH`. Phase 4 decides how the plugin finds the CLI.
- A repo must be trusted in Claude Code before `launch` can start a `--bg` session. `launch` reports Claude's error as it is. It does not accept the trust prompt for the user. The plan-feature skill tells the user how to accept it.
