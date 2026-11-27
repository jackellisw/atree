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

## Proposed spec changes (need approval)

### 1. Find a `--bg` session's node without `--session-id`

The spec has `launch` generate a UUID and pass `--session-id` for every node. Build nodes launch with `--bg`, which ignores it, so `mark` would never find them.

Proposal: `mark` looks up the node by `session_id` first. If none matches and the payload's `cwd` sits in `.claude/worktrees/<id>` of this repo, it uses node `<id>` and stores the payload's `session_id` on it. `launch` still passes `--session-id` for discuss nodes and passes none with `--bg`.

Status: proposed.

### 2. Hooks never move a node out of `done`

The spec exempts `done` nodes from `Stop` only. `idle_prompt` fires 60 seconds after the last turn, so a session that calls `agent-tree done` and then goes idle would flip back to `needs_you`.

Proposal: `mark` leaves a `done` node unchanged for every hook event.

Status: proposed.

## Open items

- `Notification` cannot be captured headlessly. The spike drives an interactive session in tmux to capture it, so the fixtures are real but the capture step is not a pure `claude -p` script.
- A repo must be trusted in Claude Code before `launch` can start a `--bg` session. `launch` reports Claude's error as it is. It does not accept the trust prompt for the user.
