<img src="assets/icon.svg" width="64" height="64" alt="">

# atree

atree shows a feature's planned work as a live graph. You see which Claude Code session owns each piece, what is blocked on what, and which piece that needs you unblocks the most work.

The plan lives in one file, `.atree/graph.json`. Claude Code hooks keep each piece's status current as its session works, waits for you or finishes. A local viewer draws the graph and updates as the file changes.

## Install

atree needs Node.js 22 or later. Discuss pieces open in tmux.

Install the Claude Code plugin from your shell:

```sh
claude plugin install atree --marketplace jackellisw/atree
```

If your Claude Code has no `--marketplace` option, add the marketplace first with `claude plugin marketplace add jackellisw/atree`, then run `claude plugin install atree@atree`.

The plugin includes the CLI, so its skills and hooks need nothing else. To run the CLI outside Claude Code, use npm:

```sh
npx atree-cli open
```

## Use it

In a Claude Code session in your repo:

- Ask Claude to plan a feature, or say "atree plan". The plan-feature skill splits the feature into pieces and writes the graph. Once you confirm the plan, it asks how to start the pieces: from the viewer one at a time, or all queued. Queued pieces each start their own session as soon as the pieces they wait on are done, one build at a time.
- Run `/atree` to open the viewer. Each ready card has a **Start** button that starts its session, so you choose which pieces spend your usage. Clicking a running card brings up its session.

## Commands

| Command | What it does |
| --- | --- |
| `atree init "<feature>"` | Creates `.atree/graph.json` |
| `atree add <id> --title <title> --mode discuss\|build [--parent <id>] [--brief <text>]` | Adds a piece. `--kind head` adds a grouping instead. `--parent` names a head or a thread; a thread with children waits on them |
| `atree depends <id> <on-id>` | Makes `<id>` wait on `<on-id>` |
| `atree launch <id>` | Starts the session for a ready piece, as the viewer's Start button does. Discuss pieces open in a tmux window. Build pieces run with `claude --bg` |
| `atree build <id>... \| --all [--max <n>]` | Queues pieces. Each starts as soon as the pieces it waits on are done and a build slot is free. `--max` sets how many build pieces run at once (default 1). Discuss pieces never wait for a slot |
| `atree unbuild <id>` | Takes a piece out of the build queue |
| `atree pump` | Starts what the build queue can start now. `build`, `unbuild` and `done` already do this |
| `atree goto <id> [--print]` | Brings up a piece's live session: focuses the window it runs in, or opens it in a new terminal (`$ATREE_TERMINAL`, else `xdg-terminal-exec`). Clicking a card in the viewer does the same |
| `atree done <id> [--summary <text>]` | Marks a piece done. The summary reaches the pieces that wait on it, and the next queued pieces start |
| `atree status` | Prints the graph |
| `atree open` | Opens the viewer, and starts its server if it is not running |
| `atree serve` | Runs the viewer's server on port 4317, or on `ATREE_PORT` |
| `atree mark building\|needs_you` | Updates a piece from a hook payload on stdin. The plugin's hooks call it |
| `atree context` | Prints, for a running session, what the pieces it waits on decided since its last message. The plugin's `UserPromptSubmit` hook calls it |
| `atree await-rollup` | Waits until a piece a session waits on finishes, then wakes the session with what it decided, even when the session is idle. The plugin's `Stop` hook calls it |

## Try it without a project

From a clone of this repo, run:

```sh
npm install
npm run demo
```

The demo creates a throwaway git repo with a sample plan, serves the viewer and opens it in your browser. Pretend sessions then move one piece every 2.5 seconds: pieces start building, ask for permission, wait for you and finish. Each change goes through `atree mark` and `atree done`, the same as real hooks. No Claude Code session runs. Press Ctrl-C to stop the demo and delete the repo.

Options go after `--`: `npm run demo -- --static` keeps the plan still, `--every 1000` sets the pace in milliseconds, `--port 4400` picks the port and `--no-open` skips the browser.

## Graph format

[SCHEMA.md](SCHEMA.md) documents `graph.json`, including its JSON Schema, so other tools can read and write it.

Created in [T3 Code](https://t3.codes).
