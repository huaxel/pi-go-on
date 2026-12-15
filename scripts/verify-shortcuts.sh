#!/usr/bin/env bash
# Verify the extension's shortcuts in a real interactive TUI: press the keys in
# a PTY and check that pi actually receives the continuation prompt.
#
# This is the keystroke-to-action hop that RPC mode cannot reach — RPC has no
# terminal chords, so registration and key matching alone do not prove the
# shortcuts fire. It is intentionally local-only: go-on refuses to nudge without
# a selected model and working credentials, which CI does not have. Skips
# (exit 0) when a PTY cannot be allocated.
set -euo pipefail

REPO_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
EXPECTED_PROMPT=${EXPECTED_PROMPT:-Continue autonomously toward the outcome}
NUDGE_CHORD=$(printf '\033\016')   # ctrl+alt+n on legacy terminals: ESC + ctrl-N
BURST_CHORD=$(printf '\033\007')   # ctrl+alt+g on legacy terminals: ESC + BEL

PI_BIN=${PI_BIN:-}
if [ -z "$PI_BIN" ] && [ -x "$REPO_DIR/node_modules/.bin/pi" ]; then
  PI_BIN="$REPO_DIR/node_modules/.bin/pi"
fi
if [ -z "$PI_BIN" ] && command -v pi >/dev/null 2>&1; then
  PI_BIN=$(command -v pi)
fi
if [ -z "$PI_BIN" ]; then
  echo "SKIP: no pi binary found (checked \$PI_BIN, node_modules/.bin/pi, PATH)"
  exit 0
fi
if ! command -v script >/dev/null 2>&1; then
  echo "SKIP: no script(1) available to allocate a PTY"
  exit 0
fi

# One chord per run. A shared prompt makes the two chords indistinguishable,
# and the burst chord arms auto mode, which nudges again on its own: counting
# prompts across both presses would pass even with the nudge chord broken.
# Each run therefore presses exactly one chord and asserts only its own effect.
#
# Temp paths are removed by the EXIT trap, not inline: a Ctrl+C during the
# sleep-driven keystrokes is the likeliest way to abandon this script, and the
# failure branches must still be able to read the output they report.
# Tracked inline, not through a helper: a command substitution runs in a
# subshell, so a path recorded in there never reaches this list.
temp_paths=()

cleanup() {
  set +e
  for path in ${temp_paths[@]+"${temp_paths[@]}"}; do
    rm -rf "$path"
  done
}
trap cleanup EXIT
# An untrapped signal skips the EXIT trap, and Ctrl+C during the sleeps below is
# the likeliest way to abandon this script.
trap 'exit 130' INT TERM

check_chord() {
  local chord="$1" expect_armed="$2" label="$3"
  local sess cwd out session_file delivered armed=0
  sess=$(mktemp -d)
  temp_paths+=("$sess")
  cwd=$(mktemp -d)
  temp_paths+=("$cwd")
  out=$(mktemp)
  temp_paths+=("$out")
  # No tools, and the working directory is empty: if a continuation turn starts,
  # it cannot touch anything, and the run is interrupted within seconds.
  (
    cd "$cwd" || exit 1
    {
      sleep 10
      printf '%s' "$chord"
      sleep 8
      printf '\003'
      sleep 3
    } | TERM=xterm-256color script -qec \
      "'$PI_BIN' --no-tools --no-extensions -e '$REPO_DIR' --session-dir '$sess' --name shortcut-check" \
      /dev/null >"$out" 2>&1 || true
  )
  session_file=$(find "$sess" -name '*.jsonl' 2>/dev/null | head -1)
  if [ -z "$session_file" ]; then
    echo "FAIL: $label: the TUI session recorded no transcript" >&2
    tail -c 400 "$out" >&2 || true
    return 1
  fi
  delivered=$(grep -c "$EXPECTED_PROMPT" "$session_file" 2>/dev/null || true)
  if tr -d '\000' <"$out" | grep -q 'go-on: armed'; then
    armed=1
  fi
  if [ "${delivered:-0}" -lt 1 ]; then
    echo "FAIL: $label delivered no continuation prompt" >&2
    tail -c 400 "$out" >&2 || true
    return 1
  fi
  if [ "$expect_armed" = "1" ] && [ "$armed" -ne 1 ]; then
    echo "FAIL: $label did not arm auto mode (no 'go-on: armed' status rendered); output tail:" >&2
    tail -c 400 "$out" >&2 || true
    return 1
  fi
  if [ "$expect_armed" = "0" ] && [ "$armed" -eq 1 ]; then
    echo "FAIL: $label armed auto mode; the nudge key must send one prompt only" >&2
    return 1
  fi
  echo "  $label delivered a continuation prompt ($delivered prompt(s)); auto mode $([ "$expect_armed" = "1" ] && echo armed || echo untouched)"
}

check_chord "$NUDGE_CHORD" 0 "Ctrl+Alt+N"
check_chord "$BURST_CHORD" 1 "Ctrl+Alt+G"

echo "OK: both shortcuts fire in a real TUI session"
