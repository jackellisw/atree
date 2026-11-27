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

In a Claude Code session, run `/plugin install atree --marketplace jackellisw/atree`. On Claude Code before 2.1.292, add the marketplace first with `claude plugin marketplace add jackellisw/atree`, then run `claude plugin install atree@atree`.

The plugin includes the CLI, so its skills and hooks need nothing else. To run the CLI outside Claude Code, use npm:

```sh
npx atree-cli open
```

## Use it

In a Claude Code session in your repo:

- Ask Claude to plan a feature, or say "atree plan". The plan-feature skill splits the feature into pieces, writes the graph and starts one session for each piece that is ready.
- Run `/atree` to open the viewer.

## Commands

| Command | What it does |
| --- | --- |
| `atree init "<feature>"` | Creates `.atree/graph.json` |
| `atree add <id> --title <title> --mode discuss\|build [--parent <id>] [--brief <text>]` | Adds a piece. `--kind head` adds a grouping instead |
| `atree depends <id> <on-id>` | Makes `<id>` wait on `<on-id>` |
| `atree launch <id>` | Starts the session for a ready piece. Discuss pieces open in a tmux window. Build pieces run with `claude --bg` |
| `atree done <id>` | Marks a piece done |
| `atree status` | Prints the graph |
| `atree open` | Opens the viewer, and starts its server if it is not running |
| `atree serve` | Runs the viewer's server on port 4317, or on `ATREE_PORT` |
| `atree mark building\|needs_you` | Updates a piece from a hook payload on stdin. The plugin's hooks call it |

## Graph format

[SCHEMA.md](SCHEMA.md) documents `graph.json`, including its JSON Schema, so other tools can read and write it.

Created in [T3 Code](https://t3.codes).
