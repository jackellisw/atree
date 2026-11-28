<img src="assets/icon.svg" width="64" height="64" alt="">

# atree

atree shows a feature's planned work as a live graph. You see which OpenCode session owns each piece, what is blocked on what, and which piece that needs you unblocks the most work.

The plan lives in one file, `.atree/graph.json`. The atree plugin for OpenCode keeps each piece's status current as its session works, waits for you or finishes. A local viewer draws the graph and updates as the file changes.

## Install

atree needs OpenCode 2, Node.js 22 or later, and git. Discuss pieces open in tmux.

Add the plugin to the `plugins` list in your global `~/.config/opencode/opencode.json`. From a clone of this repo, point it at the clone's `plugin` folder:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/atree/plugin"]
}
```

OpenCode reloads its config on save, so new sessions have the plugin straight away. OpenCode Desktop also loads the plugin's Desktop part from that folder, which lets atree open a session there. The plugin carries the CLI and puts `atree` on the agent's shell `PATH`, and adds the `atree` and `atree-plan` skills and the `/atree` and `/atree-plan` commands. To run the CLI outside OpenCode, use npm:

```sh
npx atree-cli open
```

## Use it

In an OpenCode session in your repo:

- Plan as you already do, with your `architect` or `grilling` skill (or `grill-me` and `grill-with-docs`, which load it). The plugin ends those skills with an atree step: once you agree the design, and it splits into pieces that each need their own session, the agent records them in atree. It never edits the skill files, so updating them keeps the step. `/atree-plan <the feature>` does the same planning on its own. The plugin's `extend` option picks the skills, for example `"extend": ["architect", "domain-modeling"]`, and `false` turns the step off. Either way the agent splits the feature into pieces and writes the graph, with a short brief for each piece: what it gives the project in plain words, then what to build, the files it owns and when it is done. Once you confirm the plan, it asks how to start the pieces: from the viewer one at a time, or all queued. Queued pieces each start their own session as soon as the pieces they wait on are done, one build at a time.
- Run `/atree` to open the viewer. Each ready card has a **Start** button that starts its session, so you choose which pieces spend your usage. A running piece's lines flow towards the pieces that wait on it. Clicking a running card brings up its session, and its details panel shows its brief, formatted.
- Pick where sessions open with **Open sessions in** in the viewer's top bar: **Terminal** runs the OpenCode TUI in a terminal, **Desktop** opens the session as a tab in OpenCode Desktop. A card click follows the choice, and the details panel has a button for each. The viewer remembers the choice.

Each piece runs in its own git worktree at `.atree/worktrees/<id>`, on the branch `atree/<id>`, branched from the repo's current `HEAD`. A piece that depends on another sees its code only once that piece's branch is merged. Its prompt carries the earlier pieces' summaries either way.

Build pieces run in the background in the OpenCode service. Discuss pieces also open in a tmux window, because they need you. Sessions use OpenCode's default model. To pick another, give the plugin a `model` option, which reaches every `atree` the agent runs and the viewer that `/atree` starts:

```json
{ "plugins": [{ "package": "/path/to/atree/plugin", "options": { "model": "anthropic/claude-sonnet-5-5" } }] }
```

`ATREE_MODEL` does the same for an `atree` you run yourself.

## Commands

| Command | What it does |
| --- | --- |
| `atree init "<feature>"` | Creates `.atree/graph.json` |
| `atree add <id> --title <title> --mode discuss\|build [--parent <id>] [--brief <text>]` | Adds a piece. `--kind head` adds a grouping instead. `--parent` names a head or a thread; a thread with children waits on them. `--brief -` reads a markdown brief from stdin |
| `atree brief <id> [--set]` | Prints a piece's brief. `--set` replaces it with the markdown on stdin, while the piece has not started |
| `atree depends <id> <on-id>` | Makes `<id>` wait on `<on-id>` |
| `atree launch <id>` | Starts the session for a ready piece, as the viewer's Start button does. Build pieces run in the background. Discuss pieces also open in a tmux window |
| `atree build <id>... \| --all [--max <n>]` | Queues pieces. Each starts as soon as the pieces it waits on are done and a build slot is free. `--max` sets how many build pieces run at once (default 1). Discuss pieces never wait for a slot |
| `atree unbuild <id>` | Takes a piece out of the build queue |
| `atree pump` | Starts what the build queue can start now. `build`, `unbuild` and `done` already do this |
| `atree goto <id> [--in terminal\|desktop] [--print]` | Brings up a piece's session. In a terminal (the default): focuses the window it is open in, or opens `opencode -s <session>` in a new terminal (`$ATREE_TERMINAL`, else `xdg-terminal-exec`). In Desktop: opens it as a tab in OpenCode Desktop, starting Desktop if it is not running. Clicking a card in the viewer does the same |
| `atree done <id> [--summary <text>]` | Marks a piece done. The summary goes as a message to the running sessions that wait on it, and the next queued pieces start |
| `atree status` | Prints the graph |
| `atree open` | Opens this repo's viewer, and starts its server if it is not running. Each repo gets its own port: the first from 4317 up that serves the repo, else the first free one. `ATREE_PORT` pins one port instead |
| `atree serve` | Runs the viewer's server on port 4317, or on `ATREE_PORT` |

## Try it without a project

From a clone of this repo, run:

```sh
npm install
npm run demo
```

The demo creates a throwaway git repo with a sample plan, serves the viewer and opens it in your browser. Pretend sessions then move one piece every 2.5 seconds: pieces start building, ask for permission, wait for you and finish. Each change goes through `atree record` and `atree done`, the same as the OpenCode plugin's records. No OpenCode session runs: the demo answers the viewer from a stub `opencode` of its own. Press Ctrl-C to stop the demo and delete the repo.

Options go after `--`: `npm run demo -- --static` keeps the plan still, `--every 1000` sets the pace in milliseconds, `--port 4400` picks the port and `--no-open` skips the browser.

## Graph format

[SCHEMA.md](SCHEMA.md) documents `graph.json`, including its JSON Schema, so other tools can read and write it.
