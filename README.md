<p align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="">
</p>

<h1 align="center">atree</h1>

<p align="center">Plan a feature as a graph of pieces, run each piece in its own OpenCode session, and watch what blocks what.</p>

![The atree viewer showing a plan with pieces that are building, waiting for you, ready to start and done, with model usage and cost in the top bar, subagent chips under running pieces, and the timeline below](docs/screenshots/graph.png)

atree is an [OpenCode](https://opencode.ai) plugin and CLI for running a feature across many agent sessions at once. Your planning session splits the feature into pieces, each with a short brief and the files it owns. atree stores the plan in `.atree/graph.json` and starts one session per piece, each in its own git worktree. Each finished piece is checked and merged into one feature branch, so later pieces build on it. A local viewer shows every piece live: which are building, which need you, and which one unblocks the most work.

## Features

- **Plans from your own planning skills.** atree adds a final step to `architect` and `grilling`, so an agreed design becomes atree pieces without a separate command.
- **You decide what runs.** Nothing starts until you press **Start** on a card, queue pieces, or turn on autopilot. A queue starts each piece once the pieces it depends on are done.
- **One worktree per piece.** Each session works on its own branch, `atree/<id>`, in `.atree/worktrees/<id>`.
- **One feature branch, checked as it grows.** A finished piece merges into `atree-feature/<slug>` only when the plan's check passes on the combined code. You merge the feature branch once, at the end.
- **A lead before you.** An optional lead session answers the pieces' questions and handles failed checks, and brings you only the decisions that are yours.
- **Live status.** The plugin follows each session's events: working, asking permission, waiting for you, finished. The viewer also shows model usage and cost, each piece's subagents, and messages between sessions as they happen.
- **Results flow downstream.** When a piece finishes, its summary goes to the sessions that depend on it.
- **Open any session in one click,** in a terminal with the OpenCode TUI, or as a tab in OpenCode Desktop.

![The details panel for a running piece, with its formatted brief, dependencies and recent conversation](docs/screenshots/details.png)

## Requirements

- [OpenCode](https://opencode.ai) 2.x
- Node.js 22 or later
- git
- tmux, for discuss pieces (optional)
- `notify-send`, for desktop notifications (optional)

## Installation

Clone the repo and add its `plugin` folder to the `plugins` list in `~/.config/opencode/opencode.json`:

```sh
git clone https://github.com/jackellisw/atree.git
```

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/atree/plugin"]
}
```

OpenCode reloads its config on save. The plugin includes a self-contained build of the CLI and puts `atree` on the agent's `PATH`, so nothing else needs installing.

To use the CLI outside OpenCode, run the bundled copy, or put `plugin/bin` on your `PATH`:

```sh
node /path/to/atree/plugin/bin/atree open
```

## Usage

### Plan

Design the feature as you normally would, with `architect` or `grilling` (`grill-me` and `grill-with-docs` load `grilling`). Once you agree the design, and if it is too big for one session, the agent records it in atree. It writes each piece with a brief:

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

You can also plan with `/atree-plan <feature>`.

Pieces come in two modes. A **build** piece is work a session can do alone and runs in the background. A **discuss** piece needs your decisions, so it also opens in a tmux window. Related pieces can sit under a **head**, which groups them and has no session of its own.

### The feature branch and the check

`atree init "<feature>"` cuts a feature branch, `atree-feature/<slug>`, from your current `HEAD`. Every piece's branch starts from the feature branch's tip, so a piece sees the code of every piece merged before it started.

Set the command that checks the combined code, usually the project's tests:

```sh
atree config --check "npm ci && npm test"
```

The check runs with `sh -c` in the feature branch's own worktree, `.atree/worktrees/_integration`. That worktree has no installed dependencies, so a check that needs them installs its own, as above. `atree config --check ''` removes the check, and `atree config` with no options prints the branch and the check. To build on a branch you already have, run `atree config --integration <branch>`; a branch that does not exist yet is cut from `HEAD`.

A piece is done only when the check passes on the combined code. When its session runs `atree done <id>`, atree:

1. refuses if the piece's worktree has uncommitted changes,
2. sets the piece to **Checking** and merges `atree/<id>` into the feature branch,
3. runs the check on the result,
4. on success, moves the feature branch forward and marks the piece done,
5. on a merge conflict or a failed check, leaves the feature branch where it was, sets the piece back to **Building**, and exits 1 with the reason and the end of the check's output. The session sees it at once and fixes it.

One piece is checked at a time. When every piece is done, the feature branch holds the feature; review it and merge it into your main branch.

> [!NOTE]
> In a repo with no commits, `atree init` cuts no feature branch. After the first commit, cut one with `atree config --integration atree-feature/<slug>`. Without a feature branch, pieces start from `HEAD`, and `done` runs the check in the piece's own worktree and merges nothing.

### Run

Run `/atree` in OpenCode to open the viewer. Then do one of these:

- press **Start** on a ready card, one piece at a time,
- ask the agent to queue pieces (`atree build --all`). One build piece runs at a time unless you raise the limit with `--max`, or
- turn on autopilot.

Click a running card to open its session. **Open sessions in** in the top bar chooses between the terminal and OpenCode Desktop.

#### Autopilot

```sh
atree autopilot on --max 3 --budget 0.8
```

With autopilot on, atree starts every ready build piece on its own, up to `--max` at once, as well as the pieces in the build queue. Discuss pieces never start on their own: they need you, so you start them. `--budget` is the share of your 5-hour model limit, from 0 to 1, at which atree stops starting pieces; it defaults to 0.8. Running pieces carry on. The plugin checks again every minute, so work resumes once the limit resets. `atree autopilot off` turns it off, and `atree autopilot` prints the current state. The **Autopilot** switch in the viewer's top bar does the same.

### Finish

A session runs `atree done <id> --summary "..."` when its piece is finished. Once the piece passes the check, the summary is sent to the running sessions that depend on that piece, and the next queued pieces start.

When every piece is done and you have merged the feature branch, `atree archive` moves the plan to `.atree/history/<date>-<slug>/`, and `atree init` starts the next one. It refuses while any piece is not done. Worktrees and branches stay where they are.

### The lead

```sh
atree lead start
```

starts one lead session for the plan, in the repo root. It gets the pieces' questions, failed checks and merge conflicts before you do. While it runs, the viewer shows it as a card above the map, with its latest message. `atree lead stop` ends it, and everything goes to you again.

The lead never edits code. It answers what the design docs, briefs, code and finished pieces already settle, sends a failing piece the context it needs, and may split pieces or add small missing ones within the plan's scope. It brings you each decision that is yours as soon as it comes up, with the options and its recommendation: design and scope changes, merging to main, pushing, new dependencies, budget, and a piece that has failed its check three times. Its rules are in [docs/lead.md](docs/lead.md), which is its prompt.

### Questions between sessions

A session asks another with `atree ask`:

```sh
atree ask lead "Which piece owns src/db/deliveries.ts?"
atree ask delivery-store "Will the queries return attempts newest first?"
atree ask user "Per-tenant retry caps, or one global cap?"
```

The question goes to the lead or the piece's session as a message. A question to `user`, or one with no lead or no running session to take it, goes to you: the asking piece turns **Needs you**, with the question on its card. Each question gets an id. `atree answer <ask-id> "<text>"` sends the answer back to the session that asked. You can also just reply in that session.

### Notifications

When a piece turns **Needs you**, atree sends a desktop notification with `notify-send`, at most one per piece every 30 seconds. Nothing is sent when `notify-send` is not installed. The plugin option `notify: false` turns them off.

### Watch

The viewer at the top of this page shows all of these:

- **Usage.** The top bar shows how much of your 5-hour and weekly model limits is used, when each resets, and what the plan's pieces have cost so far. Each card shows its piece's cost and tokens, and its details break the tokens down.
- **Subagents.** A running piece's subagents hang under its card as small chips. Click one to open that subagent's session.
- **Messages.** A dot runs along the lines between two pieces when one tells, asks or answers the other, and from a piece to its head when it is merged.
- **Timeline.** The strip at the bottom lists every event of the plan. Open it, filter it by piece, and click an event or drag the scrubber to see the plan as it stood then. **Back to live** returns.

![The timeline open under the plan, listing each status change](docs/screenshots/timeline.png)

### Home

Open `/home` on any running viewer, such as `http://127.0.0.1:4317/home`, to see every plan on this machine: how far each has got, which pieces need you and what they last said, and a link to its viewer when one is running. Archived plans are listed under their repo.

![The home view listing a plan with two pieces that need you](docs/screenshots/home.png)

## Configuration

Plugin options go in the plugin's entry in `opencode.json`:

```json
{
  "plugins": [
    {
      "package": "/path/to/atree/plugin",
      "options": {
        "model": "anthropic/claude-sonnet-5-5",
        "extend": ["architect", "grilling", "domain-modeling"],
        "notify": false
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `model` | OpenCode's default model | Model for the sessions atree starts, as `provider/model` or `provider/model#variant` |
| `extend` | `["architect", "grilling"]` | Skills that end with the atree planning step. `false` turns it off |
| `notify` | `true` | Desktop notifications when a piece needs you. `false` turns them off |

Environment variables:

| Variable | Description |
| --- | --- |
| `ATREE_MODEL` | Model for sessions started by an `atree` you run yourself |
| `ATREE_PORT` | Fixed port for the viewer. Without it, each repo gets its own port from 4317 up |
| `ATREE_NOTIFY` | `0`, `false`, `off` or `no` turns off desktop notifications from an `atree` you run yourself |
| `ATREE_TERMINAL` | Command prefix for opening a terminal, such as `ghostty -e`. Defaults to `xdg-terminal-exec` |

## CLI

| Command | Description |
| --- | --- |
| `atree init "<feature>"` | Create `.atree/graph.json` and cut the feature branch, `atree-feature/<slug>`, from `HEAD` |
| `atree config [--check <cmd>] [--integration <branch>]` | Set the plan's check and feature branch. `--check ''` removes the check; with no options, prints both |
| `atree add <id> --title <title> --mode build\|discuss` | Add a piece. `--parent <id>` puts it under a head or a piece; `--kind head` adds a head; `--brief <text>` sets its brief, and `--brief -` reads it from stdin |
| `atree depends <id> <on-id>` | Make `<id>` wait for `<on-id>` |
| `atree brief <id> [--set]` | Print a brief, or replace it from stdin before the piece starts |
| `atree status` | Print the plan |
| `atree launch <id>` | Start a ready piece |
| `atree build <id>... \| --all [--max <n>]` | Queue pieces to start as soon as they are ready |
| `atree unbuild <id>` | Remove a piece from the queue |
| `atree pump` | Start whatever the queue can start now |
| `atree goto <id> [--in terminal\|desktop]` | Open a piece's session. `--print` prints the terminal commands instead |
| `atree done <id> [--summary <text>]` | Merge a piece into the feature branch, run the check, and on success mark it done and pass its summary on |
| `atree autopilot [on\|off] [--max <n>] [--budget <0..1>]` | Start every ready build piece on its own, within the budget. With no argument, prints the state |
| `atree lead start\|stop` | Start or end the plan's lead session |
| `atree ask <piece\|lead\|user> "<question>"` | Ask a piece, the lead or you. `--about <piece>` names the piece a lead's question is about |
| `atree answer <ask-id> "<text>"` | Answer a question; the answer goes to the session that asked |
| `atree archive` | Move a finished plan to `.atree/history/` so `atree init` can start the next one |
| `atree open` | Open the viewer, starting its server if needed |
| `atree serve` | Run the viewer's server in the foreground |

The plan format, including its JSON Schema, is documented in [SCHEMA.md](SCHEMA.md).

## Development

```sh
npm install
npm run demo        # the viewer on a sample plan, with pretend sessions
npm test            # unit tests
npm run test:e2e    # browser tests (Playwright)
npm run typecheck
npm run build       # dist/ and the plugin bundle in plugin/
```

`npm run demo -- --static` keeps the sample plan still; `--every <ms>`, `--port <n>`, `--plan <name>` and `--no-open` are also accepted. The demo runs no real sessions. The screenshots in `docs/screenshots/` are of `npm run demo -- --static --no-open`, with model usage and subagents reported to it through `atree record`.

The plugin bundle in `plugin/` is committed, so the plugin works straight from a clone. Run `npm run build` after changing `src/` or `web/`; a test fails if the bundle is out of date. Design decisions are recorded in [DECISIONS.md](DECISIONS.md).

## License

MIT
