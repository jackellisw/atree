<p align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="">
</p>

<h1 align="center">atree</h1>

<p align="center">Plan a feature as a graph of pieces, run each piece in its own OpenCode session, and watch what blocks what.</p>

![The atree viewer showing a plan with pieces that are building, waiting for you, ready to start and done, with model usage and cost in the top bar, subagent chips under running pieces, and the timeline below](docs/screenshots/graph.png)

atree is an [OpenCode](https://opencode.ai) plugin and CLI. Your planning session splits a feature into pieces, each with a brief and the files it owns. atree runs one session per piece, each in its own git worktree, and merges each finished piece into one feature branch once the plan's check passes. A local viewer shows every piece live.

## Install

Requires OpenCode 2.x, Node.js 22+ and git. tmux (for discuss pieces) and `notify-send` (for notifications) are optional.

```sh
git clone https://github.com/jackellisw/atree.git
```

Add the `plugin` folder to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/atree/plugin"]
}
```

The plugin bundles the CLI and puts `atree` on the agent's `PATH`. To use it yourself, put `plugin/bin` on your `PATH`.

## Usage

### Plan

Design the feature with `architect` or `grilling`. Once you agree the design, the agent records it as atree pieces. You can also run `/atree-plan <feature>`. Each piece gets a brief:

```markdown
Stores every webhook delivery and its attempts, so the worker and the log page share one record.

### Build

- A `deliveries` table, with its migration.
- Queries to add a delivery, record an attempt and list deliveries.

### Owns

- `src/db/migrations/`
- `src/db/deliveries.ts`

### Done when

- The migration runs and the queries have tests that pass.
- The plan's check passes on the feature branch.
```

A **build** piece runs in the background. A **discuss** piece needs your decisions, so it also opens in a tmux window. A **head** groups related pieces and has no session.

### The feature branch and the check

`atree init "<feature>"` cuts `atree-feature/<slug>` from `HEAD`. Each piece branches from its tip, so it sees every piece merged before it started. Set the check:

```sh
atree config --check "npm ci && npm test"
```

The check runs in `.atree/worktrees/_integration`, which has no installed dependencies, so install them in the check. When a session runs `atree done <id>`, atree merges `atree/<id>` into the feature branch and runs the check. On success the piece is done; on a conflict or failure the feature branch stays put, the piece goes back to **Building**, and the session gets the error. Pieces are checked one at a time. When all are done, review the feature branch and merge it.

> [!NOTE]
> In a repo with no commits, `init` cuts no feature branch; cut one later with `atree config --integration <branch>`. Without one, `done` runs the check in the piece's own worktree and merges nothing.

### Run

Run `/atree` to open the viewer, then press **Start** on a ready card, queue pieces with `atree build --all`, or turn on autopilot:

```sh
atree autopilot on --max 3 --budget 0.8
```

Autopilot starts ready build pieces, up to `--max` at once, and pauses when your 5-hour model usage passes `--budget` (default 0.8). Discuss pieces always wait for you. Click a running card to open its session in a terminal or OpenCode Desktop.

When a piece passes, its `--summary` goes to the sessions that depend on it. After you merge the feature, `atree archive` moves the plan to `.atree/history/`.

### The lead and questions

`atree lead start` starts a lead session that handles the pieces' questions, failed checks and conflicts before you see them. It never edits code, and brings you the decisions that are yours, with a recommendation. Its prompt is [docs/lead.md](docs/lead.md).

Sessions ask each other with `atree ask`:

```sh
atree ask lead "Which piece owns src/db/deliveries.ts?"
atree ask delivery-store "Will the queries return attempts newest first?"
atree ask user "Per-tenant retry caps, or one global cap?"
```

A question to `user`, or with no one to take it, turns the piece **Needs you** and sends a desktop notification. Reply in the session or with `atree answer <ask-id> "<text>"`.

### Watch

The viewer shows model usage and cost, each piece's subagents, messages between sessions, and a timeline you can scrub to replay the plan. `/home` on any viewer (e.g. `http://127.0.0.1:4317/home`) lists every plan on this machine.

![The timeline open under the plan, listing each status change](docs/screenshots/timeline.png)

## Configuration

Plugin options go in the plugin's entry in `opencode.json`:

```json
{
  "plugins": [
    {
      "package": "/path/to/atree/plugin",
      "options": { "model": "anthropic/claude-sonnet-5-5", "notify": false }
    }
  ]
}
```

| Option   | Default                     | Description                                                  |
| -------- | --------------------------- | ------------------------------------------------------------ |
| `model`  | OpenCode's default          | Model for atree's sessions, `provider/model[#variant]`       |
| `extend` | `["architect", "grilling"]` | Skills that end with the atree planning step; `false` to off |
| `notify` | `true`                      | Desktop notifications when a piece needs you                 |

| Variable         | Description                                                    |
| ---------------- | -------------------------------------------------------------- |
| `ATREE_MODEL`    | Model for sessions started from your own shell                 |
| `ATREE_PORT`     | Fixed viewer port; otherwise each repo gets one from 4317 up   |
| `ATREE_NOTIFY`   | `0`/`false`/`off`/`no` disables notifications from your shell  |
| `ATREE_TERMINAL` | Terminal command prefix, e.g. `ghostty -e`; default `xdg-terminal-exec` |

## CLI

| Command                                                   | Description                                                 |
| --------------------------------------------------------- | ----------------------------------------------------------- |
| `atree init "<feature>"`                                  | Create the plan and cut the feature branch                  |
| `atree config [--check <cmd>] [--integration <branch>]`   | Set or print the check and feature branch                   |
| `atree add <id> --title <t> --mode build\|discuss`        | Add a piece (`--parent`, `--kind head`, `--brief <text\|->`) |
| `atree depends <id> <on-id>`                              | Make `<id>` wait for `<on-id>`                              |
| `atree brief <id> [--set]`                                | Print a brief, or replace it from stdin                     |
| `atree status`                                            | Print the plan                                              |
| `atree launch <id>`                                       | Start a ready piece                                         |
| `atree build <id>... \| --all [--max <n>]`                | Queue pieces; `unbuild <id>` removes one                    |
| `atree pump`                                              | Start whatever the queue can start now                      |
| `atree goto <id> [--in terminal\|desktop] [--print]`      | Open a piece's session                                      |
| `atree done <id> [--summary <text>]`                      | Merge, check, and mark done                                 |
| `atree autopilot [on\|off] [--max <n>] [--budget <0..1>]` | Toggle or print autopilot                                   |
| `atree lead start\|stop`                                  | Start or end the lead                                       |
| `atree ask <piece\|lead\|user> "<q>" [--about <piece>]`   | Ask a question                                              |
| `atree answer <ask-id> "<text>"`                          | Answer a question                                           |
| `atree archive`                                           | Move a finished plan to `.atree/history/`                   |
| `atree open` / `atree serve`                              | Open the viewer / run its server in the foreground          |

The plan format is in [SCHEMA.md](SCHEMA.md); design decisions in [DECISIONS.md](DECISIONS.md).

## Development

```sh
npm install
npm run demo        # the viewer on a sample plan with pretend sessions (--static, --no-open, --port, --plan, --every)
npm test            # unit tests
npm run test:e2e    # browser tests (Playwright)
npm run typecheck
npm run build       # dist/ and the committed plugin bundle
```

The plugin bundle in `plugin/` is committed so the plugin works from a clone. Rebuild after changing `src/` or `web/`; a test fails if it is stale.

## License

MIT
