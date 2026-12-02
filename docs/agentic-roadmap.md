# Agentic atree: the design

This is the contract for the pieces that make atree run a feature with little hand-holding. Read it before you change anything. Where it and the code disagree, the code is right about the present and this is right about the goal.

## Goal

Start a feature, approve a plan, and let atree run it: start pieces as they become ready, check each one, merge it so later pieces build on it, and bring the user in only for decisions. The graph shows all of it live, including subagents and the messages passed between sessions.

## Shape

atree keeps its current owners and gains no new long-running process. The OpenCode service is always on and atree's plugin runs inside it, so the plugin owns everything that happens over time. Each kind of state has one owner:

| State | Owner |
| --- | --- |
| The plan, `.atree/graph.json` | `src/store.ts`, under its lock |
| Notes per piece: briefs, summaries, checks, usage, subagents, asks | `src/store.ts`, one file per piece and kind |
| The event log, `.atree/log.jsonl` | `store.appendLog` only |
| Timing: autopilot ticks, usage readings, recovery after a restart | the plugin, `src/plugin/` |
| Checking and merging a finished piece | `atree done`, through `src/gate.ts` |
| Decisions | the lead session, or the user |

Skills are untouched. A piece's session is an ordinary OpenCode session with the user's skills and plugins; atree picks its folder, branch, first message and start time.

## Plan file additions (`src/schema.ts`)

```ts
Status = "queued" | "building" | "needs_you" | "checking" | "done"

Graph += {
  integration?: { branch: string; base: string }  // the feature branch, atree-feature/<slug>, and the commit it was cut from
  check?: string                                   // the gate's command, run with sh -c in the feature branch's worktree
  autopilot?: { on: boolean; budget: number }      // budget: share of the 5-hour model limit above which nothing new starts
  lead_session_id?: SessionId
}

Thread += { check?: string }                       // overrides Graph.check for this piece; "" means no check
```

All new fields are optional, so graphs written before them still parse. `checking` counts as running: it holds a build slot and is never ready.

## Event log (`.atree/log.jsonl`)

One JSON object per line, appended with `store.appendLog(root, entry)` and read with `store.readLog(root, { since? })`:

```ts
type LogEntry = {
  at: string                      // ISO time
  kind: "started" | "status" | "checked" | "merged" | "told" | "asked" | "answered" | "split" | "budget" | "archived"
  id?: NodeId                     // the piece it is about
  to?: NodeId | "lead" | "user"   // for told, asked, answered: who it went to
  text: string                    // one line for people
  data?: Record<string, unknown>  // kind-specific detail
}
```

The timeline, the animated messages on the graph and the history all read this log. Nothing else is a source of past events.

## Feature branch and gate

- `atree init` cuts `atree-feature/<slug>` from the current `HEAD`, where `<slug>` comes from the feature name, and records it in `Graph.integration`. `atree config --integration <branch>` and `--check <cmd>` set them on an existing plan.
- A piece's worktree branches from the feature branch's tip, not from `HEAD`. Plans without `integration` keep the old behaviour.
- The feature branch has its own worktree at `.atree/worktrees/_integration`. Node ids cannot start with `_`, so it never collides with a piece.
- `atree done <id>`:
  1. Refuses if the piece's worktree has uncommitted changes.
  2. Sets the piece to `checking` and takes the integration lock (`.atree/integration.lock`, waits up to 30 minutes).
  3. Merges `atree/<id>` into the feature branch with `--no-ff` in the `_integration` worktree.
  4. Runs the check there, on the combined code.
  5. On success: the piece is `done`, the summary is passed on, the next pieces start. Logs `merged` and `checked`.
  6. On a conflict or a failed check: resets the feature branch to where it was, sets the piece back to `building`, writes `.atree/checks/<id>.json` and exits 1 with the reason and the end of the output. The agent ran `done` itself, so it sees why at once and fixes it, merging the feature branch into its own branch to resolve conflicts.
- The plugin raises the agent's shell time limit to 30 minutes for commands that start with `atree done`.
- When every piece is done, the feature branch holds the feature, and the user merges it once.

```ts
type GateResult = { ok: true; merged: string } | { ok: false; reason: "dirty" | "conflict" | "check"; detail: string }
function gate(root: string, graph: Graph, id: NodeId, env: NodeJS.ProcessEnv): Promise<GateResult>
```

A piece's prompt now says: commit your work on your branch; do not push or open a PR; before `atree done`, run the project's own verification (its verification skill if it has one, else its tests) and say in the summary what you ran.

## Autopilot and usage

- OpenCode reports model limits on `session.step.ended` events, in `data.native.rateLimit.unifiedWindows.five_hour` and `.seven_day` (`utilization` from 0 to 1, `resetsAt` in epoch seconds). The plugin records the latest to `.atree/usage.json`.
- `session.usage.updated` carries a session's running `cost` and `tokens`. The plugin records them per piece to `.atree/usage/<id>.json`.
- `atree autopilot on|off [--max <n>] [--budget <0..1>]` sets `Graph.autopilot` (budget defaults to 0.8) and `max_builds`.
- With autopilot on, the queue also takes every ready build piece. Discuss pieces never start on their own: they wait in Needs you.
- When the 5-hour utilization is at or above the budget, the queue starts nothing and logs `budget` once.
- The plugin runs `atree pump` every 60 seconds while autopilot is on, so work resumes after a limit resets.
- When a piece turns `needs_you`, atree sends a desktop notification with `notify-send`, if it is installed.

## Lead session and questions

- `atree ask <piece|lead> "<question>"` from a piece's session stores `.atree/asks/<ask-id>.json`, logs `asked`, and sends the question as a queued message to the target session: the lead, the owning piece, or, with no lead running, the user, by setting the asker to `needs_you`.
- `atree answer <ask-id> "<text>"` sends the answer to the asker as a queued message and logs `answered`.
- `atree lead start` starts one session for the plan, recorded in `Graph.lead_session_id`, with a prompt built from `docs/lead.md`. It receives failed checks, merge conflicts and questions, and escalates to the user only for decisions `docs/lead.md` reserves for them.

## Live view

- **Subagents:** the plugin already resolves a subagent's session to its top session. It records each subagent of a piece to `.atree/subagents/<id>.json` (child session id, title, running or finished). The viewer draws them as small live children under the piece's card.
- **Pulses:** the server streams new log entries on `/events` as `event: log`. `told`, `asked`, `answered` and `merged` animate along the line between the two pieces.
- **Timeline:** `GET /log` returns the log. A timeline panel lists events and can scrub back, replaying statuses from `status` entries.

## Daily use

- **Home:** `atree init`, `launch` and `done` update a registry of plans at `~/.local/state/atree/plans.json`: each repo root, its feature, its viewer port if one is running, and when it last changed. A home view lists every plan with what needs the user in each.
- **Reconcile:** when the plugin starts for a location, it checks every `building` or `checking` piece against its OpenCode session. A session that is no longer running becomes `needs_you` with "Stopped by a restart", or with autopilot on is sent a queued "carry on" message.
- **Archive:** `atree archive` moves a finished plan's files to `.atree/history/<date>-<slug>/`, logs `archived`, and lets `atree init` start the next plan.

## Module map

After the first two pieces, the hot files are split so later pieces own separate files:

- `src/cli.ts` only wires `src/commands/*.ts` into commander. Each command group is a module exporting `register(program: Command): void`.
- `src/plugin.ts` becomes `src/plugin/index.ts`, with `translate.ts`, `skills.ts`, `rpc.ts`, `shell.ts`, and stubs `tick.ts` and `reconcile.ts`.
- `web/src/App.tsx` mounts placeholder components, each in its own file: `UsageBar`, `PieceUsage`, `Subagents`, `Pulses`, `Timeline`. `web/src/main.tsx` routes `/home` to `Home`.
- `record` dispatches the new event kinds to `src/usage.ts`, `src/subagents.ts` and `src/notify.ts`, which start as no-op stubs.

## Decisions

1. One PR per feature: pieces merge into the feature branch, and the user merges that once.
2. Autopilot never starts discuss pieces.
3. The default budget is 80% of the 5-hour limit.

## Building this plan

This plan runs on atree before the gate exists. Until the `gate` piece is merged, the integrator merges finished pieces into `master` by hand, so:

- Branch work starts from `master`. Do not rebase or merge other pieces' branches yourself.
- Do not commit the built plugin files: `plugin/bin/`, `plugin/server.js`, `plugin/gui-experimental.cjs`. Build them to run the tests, then leave them uncommitted; the integrator rebuilds them on merge.
- Keep to the files your brief owns. If you must touch another piece's file, say so in your summary.
- Before `atree done`, run `npm run typecheck`, `npm test`, and `npm run test:e2e` if you changed `web/` or `src/server.ts`, and say in the summary what passed.
