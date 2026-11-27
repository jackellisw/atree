#!/usr/bin/env bash
# Phase 0 spike: run real Claude Code sessions with a logging hook and keep the raw
# UserPromptSubmit, Notification and Stop payloads in test/fixtures/hooks/.
# This is the only part of the repo that spends tokens. Run it by hand:
#   test/spike/run-spike.sh [scenario...]   (default: all)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
fixtures="$here/../fixtures/hooks"
sandbox="$(mktemp -d)"
settings="$sandbox/.spike-settings.json"
model="${SPIKE_MODEL:-haiku}"
cat >"$settings" <<JSON
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node $here/log-hook.mjs" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "node $here/log-hook.mjs" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node $here/log-hook.mjs" }] }],
    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "node $here/log-hook.mjs" }] }],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "node $here/log-hook.mjs" }] }],
    "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "node $here/log-hook.mjs" }] }]
  }
}
JSON

cd "$sandbox"
git init -q && git commit -q --allow-empty -m init
common=(--model "$model" --setting-sources project --settings "$settings")
uuid() { node -e 'console.log(crypto.randomUUID())'; }
note() { echo "   $*"; }

# Fixtures from earlier runs must not count, so each scenario touches a start marker.
marker="$sandbox/.scenario-start"
has_fixture() { [ -n "$(find "$fixtures" -name "$1.$2.*.json" -newer "$marker" -print -quit)" ]; }
# Wait until this scenario wrote a fixture for label $1 and event $2, up to $3 seconds.
wait_fixture() {
  for _ in $(seq "$3"); do
    has_fixture "$1" "$2" && return 0
    sleep 1
  done
  return 1
}

# One headless turn, then a resumed second turn: expect UserPromptSubmit then Stop,
# with session_id equal to the --session-id we passed, both times.
p_basic() {
  local sid; sid="$(uuid)"; note "session-id $sid"
  SPIKE_LABEL=p-basic claude -p "${common[@]}" --session-id "$sid" "Reply with the single word ok." </dev/null
  SPIKE_LABEL=p-resume claude -p "${common[@]}" --resume "$sid" "Reply with the single word again." </dev/null
}

# A tool call that needs permission, headless: does Notification fire?
p_permission() {
  SPIKE_LABEL=p-permission claude -p "${common[@]}" --permission-mode manual \
    "Use the Bash tool to run: touch spike.txt. Then reply done." </dev/null
}

# The launch shape from the spec, headless: -w and -n with --session-id.
p_worktree() {
  local sid; sid="$(uuid)"; note "session-id $sid"
  SPIKE_LABEL=p-worktree claude -p "${common[@]}" -w spike-node -n spike-node --session-id "$sid" \
    "Reply with the single word ok." </dev/null
}

# Background session (the spec's build launch), with a tool call that needs permission.
bg() {
  local sid; sid="$(uuid)"; note "session-id $sid"
  # --bg ignores --session-id and refuses an untrusted folder; tmux_interactive trusts it.
  SPIKE_LABEL=bg claude "${common[@]}" --permission-mode manual --bg -w spike-bg -n spike-bg --session-id "$sid" \
    "Use the Bash tool to run: touch spike.txt. Then reply done." </dev/null || note "bg launch exit $?"
  if wait_fixture bg Notification 90; then note "bg Notification captured"; else note "no bg Notification in 90s"; fi
  if wait_fixture bg Stop 5; then note "bg Stop captured"; else note "no bg Stop"; fi
  # The id --bg printed is not $sid, so find the session by name and remove it with its worktree.
  local id; id="$(claude agents --json --all | node -e 'const a=JSON.parse(require("fs").readFileSync(0));const s=a.find(s=>s.name==="spike-bg");if(s)console.log(s.id)')"
  if [ -n "$id" ]; then claude stop "$id" >/dev/null 2>&1 || true; sleep 2; rm -f .claude/worktrees/spike-bg/spike.txt; claude rm "$id" >/dev/null 2>&1 || true; fi
}

# Interactive session in tmux (the spec's discuss launch): a permission prompt, then idle.
tmux_interactive() {
  local sid; sid="$(uuid)"; note "session-id $sid"
  local tsess="agent-tree-spike-$$"
  tmux new-session -d -s "$tsess" -x 200 -y 50 -c "$sandbox" \
    "SPIKE_LABEL=tmux claude $(printf '%q ' "${common[@]}") --permission-mode manual -n spike-tmux --session-id $sid 'Use the Bash tool to run: touch spike.txt. Then reply done.'"
  # Accept the workspace trust dialog. Its default choice is "No, exit", so move down first.
  # Accepting it also trusts the sandbox, which the bg scenario needs.
  for _ in $(seq 20); do
    sleep 1
    has_fixture tmux UserPromptSubmit && break
    if tmux capture-pane -p -t "$tsess" | grep -q "Yes, I trust this folder"; then
      tmux send-keys -t "$tsess" Down; sleep 0.3; tmux send-keys -t "$tsess" Enter; sleep 2
    fi
  done
  if wait_fixture tmux Notification 90; then note "permission Notification captured"; else note "no permission Notification in 90s"; fi
  tmux capture-pane -p -t "$tsess" | grep -v '^\s*$' | tail -12 | sed 's/^/   | /'
  # Deny the tool call (Escape) so the turn ends, then sit idle for the idle_prompt notification.
  tmux send-keys -t "$tsess" Escape
  if wait_fixture tmux Stop 60; then note "Stop captured"; else note "no Stop in 60s"; fi
  # idle_prompt fires 60s after the turn ends. SPIKE_IDLE=0 skips the wait.
  note "idling ${SPIKE_IDLE:-75}s for idle_prompt"
  sleep "${SPIKE_IDLE:-75}"
  tmux kill-session -t "$tsess" 2>/dev/null || true
}

# Tool calls, headless: PreToolUse and PostToolUse around a read, a search and an allowed command.
p_tools() {
  SPIKE_LABEL=p-tools claude -p "${common[@]}" --allowedTools="Bash(ls:*)" \
    "Create nothing. Use the Glob tool to find *.md files, then run the Bash command: ls -la. Then reply with one word." </dev/null
}

scenarios=("$@")
[ ${#scenarios[@]} -eq 0 ] && scenarios=(p_basic p_permission p_worktree bg tmux_interactive)
for s in "${scenarios[@]}"; do echo "== $s"; touch "$marker"; sleep 1; "$s" || note "exit $?"; done
echo "sandbox: $sandbox"
