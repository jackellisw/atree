<p align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="">
</p>

<h1 align="center">atree</h1>

<p align="center">Plan a feature as a graph of pieces, run each piece in its own OpenCode session, and watch what blocks what.</p>

![The atree viewer showing a plan with pieces that are building, waiting for you, ready to start and done](docs/screenshots/graph.png)

atree is an [OpenCode](https://opencode.ai) plugin and CLI for running a feature across many agent sessions at once. Your planning session splits the feature into pieces, each with a short brief and the files it owns. atree stores the plan in `.atree/graph.json` and starts one session per piece, each in its own git worktree. A local viewer shows every piece live: which are building, which need you, and which one unblocks the most work.

## Features

- **Plans from your own planning skills.** atree adds a final step to `architect` and `grilling`, so an agreed design becomes atree pieces without a separate command.
- **You decide what runs.** Nothing starts until you press **Start** on a card or queue pieces. A queue starts each piece once the pieces it depends on are done.
- **One worktree per piece.** Each session works on its own branch, `atree/<id>`, in `.atree/worktrees/<id>`.
- **Live status.** The plugin follows each session's events: working, asking permission, waiting for you, finished. Running pieces' lines are animated towards the work they unblock.
- **Results flow downstream.** When a piece finishes, its summary goes to the sessions that depend on it.
- **Open any session in one click,** in a terminal with the OpenCode TUI, or as a tab in OpenCode Desktop.

![The details panel for a running piece, with its formatted brief, dependencies and recent conversation](docs/screenshots/details.png)

## Requirements

- [OpenCode](https://opencode.ai) 2.x
- Node.js 22 or later
- git
- tmux, for discuss pieces (optional)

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
```

You can also plan with `/atree-plan <feature>`.

Pieces come in two modes. A **build** piece is work a session can do alone and runs in the background. A **discuss** piece needs your decisions, so it also opens in a tmux window. Related pieces can sit under a **head**, which groups them and has no session of its own.

### Run

Run `/atree` in OpenCode to open the viewer. Then either:

- press **Start** on a ready card, one piece at a time, or
- ask the agent to queue pieces (`atree build --all`). One build piece runs at a time unless you raise the limit with `--max`.

Click a running card to open its session. **Open sessions in** in the top bar chooses between the terminal and OpenCode Desktop.

### Finish

A session runs `atree done <id> --summary "..."` when its piece is finished. The summary is sent to the running sessions that depend on that piece, and the next queued pieces start.

> [!NOTE]
> Each piece branches from the repo's `HEAD` when it starts. A piece sees the code of the pieces it depends on only after their branches are merged, so merge before you start dependent pieces.

## Configuration

Plugin options go in the plugin's entry in `opencode.json`:

```json
{
  "plugins": [
    {
      "package": "/path/to/atree/plugin",
      "options": {
        "model": "anthropic/claude-sonnet-5-5",
        "extend": ["architect", "grilling", "domain-modeling"]
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `model` | OpenCode's default model | Model for the sessions atree starts, as `provider/model` or `provider/model#variant` |
| `extend` | `["architect", "grilling"]` | Skills that end with the atree planning step. `false` turns it off |

Environment variables:

| Variable | Description |
| --- | --- |
| `ATREE_MODEL` | Model for sessions started by an `atree` you run yourself |
| `ATREE_PORT` | Fixed port for the viewer. Without it, each repo gets its own port from 4317 up |
| `ATREE_TERMINAL` | Command prefix for opening a terminal, such as `ghostty -e`. Defaults to `xdg-terminal-exec` |

## CLI

| Command | Description |
| --- | --- |
| `atree init "<feature>"` | Create `.atree/graph.json` |
| `atree add <id> --title <title> --mode build\|discuss` | Add a piece. `--parent <id>` puts it under a head or a piece; `--kind head` adds a head; `--brief <text>` sets its brief, and `--brief -` reads it from stdin |
| `atree depends <id> <on-id>` | Make `<id>` wait for `<on-id>` |
| `atree brief <id> [--set]` | Print a brief, or replace it from stdin before the piece starts |
| `atree status` | Print the plan |
| `atree launch <id>` | Start a ready piece |
| `atree build <id>... \| --all [--max <n>]` | Queue pieces to start as soon as they are ready |
| `atree unbuild <id>` | Remove a piece from the queue |
| `atree pump` | Start whatever the queue can start now |
| `atree goto <id> [--in terminal\|desktop]` | Open a piece's session. `--print` prints the terminal commands instead |
| `atree done <id> [--summary <text>]` | Mark a piece done and pass its summary on |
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

`npm run demo -- --static` keeps the sample plan still; `--every <ms>`, `--port <n>` and `--no-open` are also accepted. The demo runs no real sessions.

The plugin bundle in `plugin/` is committed, so the plugin works straight from a clone. Run `npm run build` after changing `src/` or `web/`; a test fails if the bundle is out of date. Design decisions are recorded in [DECISIONS.md](DECISIONS.md).

## License

MIT
