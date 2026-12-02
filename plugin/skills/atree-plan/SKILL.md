---
name: atree-plan
description: Split a feature into pieces of work, write them to the atree graph, and queue them so each piece starts its own OpenCode session as soon as it is ready. Use when the user wants to plan a feature for parallel sessions, or says "plan this feature" or "atree plan".
disable-model-invocation: true
---

# Plan a feature

Turn the user's feature into a graph of pieces, then start a session for each piece that can start now.

## 1. Split the feature

- Make each piece one session's work, ending in commits on its own branch. `atree done` merges that branch into the plan's feature branch once the plan's check passes on the combined code. The user merges the feature branch once, when every piece is done, so there is one PR for the whole feature.
- Split along file and module boundaries. Two pieces that can run at the same time must not edit the same files. If they would, merge them or make one depend on the other.
- Use `discuss` for a piece that needs the user's decisions. Use `build` for a piece a session can do alone.
- Put related pieces under a head if that helps. A head is a grouping only and has no session.
- Add a dependency only where one piece needs another piece's result.

## 2. Write the graph

Run these from the repo root:

- `atree init "<feature>"`. It cuts the feature branch, `atree-feature/<slug>`, from `HEAD`. Every piece branches from its tip and merges back into it.
- `atree config --check "<cmd>"`: the plan's check, which `atree done` runs on the feature branch after each merge. Use the project's own verification, usually its test command. It runs in `.atree/worktrees/_integration`, which has no installed dependencies, so include the install step if the tests need one, as in `npm ci && npm test`. If the project has no clear check, ask the user.
- `atree add <id> --title "<title>" --mode discuss|build --parent <head> --brief - <<'EOF'` for each piece, with the brief on the lines after it and `EOF` on a line of its own. Leave out `--parent` for a piece with no head. `atree add <id> --kind head --title "<title>"` adds a head.
- `atree depends <id> <on-id>` for each dependency.

Ids are lowercase slugs. An id also names the piece's session, its worktree at `.atree/worktrees/<id>` and its branch `atree/<id>`.

### Briefs

The user reads each brief in the viewer to decide what to start, and the piece's session gets it as its instructions, so it must be quick to read and complete. Write it in this shape:

```markdown
<One or two plain sentences, no jargon: what this piece gives the project and why.>

### Build
- <one bullet per thing to make; nest fields or sub-items two spaces deeper>

### Owns
- `<file or folder>`

### Done when
- <a checkable end state, such as the tests that must pass>
- The plan's check passes on the feature branch.

### Rules
- <constraints, such as "Never write to an external repo">

### Read first
- <docs the session must read before it starts>
```

- The opening sentences, Build, Owns and Done when are always there. Leave out any other section that would be empty.
- "Done when" names the plan's check, because a piece is done only when the check passes on the combined code. Add the tests the piece itself must add or pass.
- Put paths, commands, flags, identifiers and enum values in backticks.
- Write a list of fields as nested bullets, one per line, never as a `{a, b, c}` run-on.
- Say each thing once, in short sentences. Do not repeat the feature's background; put it in a doc and list it under Read first.

`launch` puts the brief in the session's prompt and tells the session to keep to the files it owns. `atree brief <id>` prints a brief, and `atree brief <id> --set <<'EOF'` replaces it while the piece has not started.

## 3. Confirm, then start

Show the user the output of `atree status`. Pieces marked `ready` can start now. Ask the user to confirm the plan. Change it if they ask.

Each piece's session spends the user's model usage, so starting pieces is their call. When they confirm the plan, ask how to start the pieces:

- **From the viewer, one at a time:** start nothing. Tell them to open the graph with `/atree` and press **Start** on a ready card. Each card gets a Start button once the pieces it waits on are done.
- **Queue them all:** run `atree build --all`.
- **Queue some:** run `atree build <id>...` for the pieces they pick, in the order they should start.
- **Autopilot:** run `atree autopilot on`. Every ready build piece then starts on its own, and the next ones start as pieces finish, while the 5-hour model limit is under the budget (80% unless they set `--budget`). Ask how many may run at once and add `--max <n>`. Discuss pieces never start on their own; the user starts them from the viewer.

With autopilot, offer `atree lead start` too: a lead session takes the pieces' questions and failed checks first and brings the user only the decisions that are theirs.

A queued piece starts as soon as the pieces it waits on are done and a build slot is free, and the next one starts each time a piece finishes, so the user can walk away:

- A discuss piece also opens in a new tmux window, because it needs the user. It never waits for a build slot.
- A build piece runs in the background in the OpenCode service. One build piece runs at a time. Add `--max <n>` to let `n` run at once, for example when the user asks for more parallel builds.

Each session runs `atree done <id> --summary "<text>"` when its piece is finished. `done` merges the piece into the feature branch and runs the check. If the merge conflicts or the check fails, the feature branch stays as it was and the session fixes its piece and runs `done` again. Once it passes, the summary reaches the pieces that wait on it, and `done` starts the next pieces in the build queue. When every piece is done, the user merges the feature branch. `atree status` shows what is still in the queue. `atree unbuild <id>` takes a piece out of it. `atree launch <id>` starts one ready piece now, whatever the queue holds. The user can watch the graph with `/atree`.

A session whose piece is too big splits it with `atree add <child-id> --parent <id>`, then launches the children that are ready. The piece waits on its children, and each child's summary reaches that session as a message once the child finishes.

Sessions use OpenCode's default model unless `ATREE_MODEL` is set, as in `ATREE_MODEL=anthropic/claude-sonnet-5-5`. If a queued piece fails to start, `atree` says why, and the piece goes to the back of the build queue. Once the cause is fixed, run `atree pump` to start it.

## Example

Webhook delivery in 4 pieces. The retry policy needs the user, so it is a discuss piece. The worker needs the policy and the delivery store. The log page reads the store.

```sh
atree init "Webhook delivery v1"
atree config --check "npm ci && npm test"
atree add webhooks --kind head --title "Webhook delivery"
atree add retry-policy --parent webhooks --mode discuss --title "Retry policy" --brief - <<'EOF'
Decides how often a failed webhook is retried and when it is given up, so the worker has rules to follow.

### Build
- Settle with the user:
  - the retry count
  - the backoff between tries
  - when a delivery is dropped
- Write the result to `docs/webhooks/retry-policy.md`.

### Owns
- `docs/webhooks/retry-policy.md`

### Done when
- The user has agreed the policy and it is written down.
- The plan's check, `npm ci && npm test`, passes on the feature branch.
EOF
atree add delivery-store --parent webhooks --mode build --title "Delivery store" --brief - <<'EOF'
Stores every webhook delivery and its attempts, so the worker and the log page share one record.

### Build
- A `deliveries` table, with its migration.
- Queries to add a delivery, record an attempt and list deliveries.

### Owns
- `src/db/migrations/`
- `src/db/deliveries.ts`

### Done when
- The migration runs and the queries have tests.
- The plan's check, `npm ci && npm test`, passes on the feature branch.
EOF
atree add delivery-worker --parent webhooks --mode build --title "Delivery worker" --brief - <<'EOF'
Sends queued webhooks and retries the ones that fail.

### Build
- A worker that sends queued deliveries.
- Retries as `docs/webhooks/retry-policy.md` says.

### Owns
- `src/webhooks/worker.ts`
- `test/webhooks/worker.test.ts`

### Done when
- Its tests cover a success, a retry and a dropped delivery.
- The plan's check, `npm ci && npm test`, passes on the feature branch.
EOF
atree add delivery-log --parent webhooks --mode build --title "Delivery log page" --brief - <<'EOF'
A page that shows each delivery and its attempts, so a user can see what was sent.

### Build
- A list of deliveries, newest first.
- Each delivery's attempts, with their status codes.

### Owns
- `src/web/deliveries/`

### Done when
- The plan's check, `npm ci && npm test`, passes on the feature branch.
EOF
atree depends delivery-worker retry-policy
atree depends delivery-worker delivery-store
atree depends delivery-log delivery-store
atree status
```

`status` marks `retry-policy` and `delivery-store` ready. If the user then picks queueing them all, `atree build --all` starts `retry-policy` and `delivery-store` now, and `delivery-log` and `delivery-worker` when their pieces are done.
