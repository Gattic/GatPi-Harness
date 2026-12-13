#!/usr/bin/env bash
# Keeps the newest runs of fleet-update artifacts on this host and deletes the
# rest. A run is its staging directory (~/.pi-fleet-update-<run>) together with
# the AGENTS.md backup that run wrote
# (~/.pi/agent/backups/fleet-update-<run>-<stamp>). Runs are kept whole, so a
# kept run keeps every member it still has and a roll is never left with a
# backup whose staging directory was removed.
#
# Nothing is deleted unless --apply is given. Every deletion is a literal path
# that passed the guards below, and every candidate is checked before the first
# deletion, so a refusal leaves the host exactly as it was: a candidate carrying
# a glob or `..`, one that is not a directory, one that resolves elsewhere, or
# one a live process references stops the sweep instead of being deleted.
#
# Usage: scripts/fleet-retention-sweep.sh [--keep N] [--apply]
set -uo pipefail
export LC_ALL=C

usage() {
  cat <<'USAGE'
Usage: scripts/fleet-retention-sweep.sh [options]

  --keep N    runs to keep, newest first (default: 3)
  --apply     delete the older runs (default: report only)
  -h, --help  show this help
USAGE
}

KEEP=3
APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --keep)
      KEEP="${2:-}"
      [ $# -ge 2 ] || { echo "ERROR: --keep needs a value" >&2; exit 2; }
      shift 2
      ;;
    --apply) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$KEEP" in
  ''|*[!0-9]*) echo "ERROR: --keep needs a positive integer" >&2; exit 2 ;;
esac
[ "$KEEP" -ge 1 ] || { echo "ERROR: --keep needs a positive integer" >&2; exit 2; }

fail() { echo "ERROR: $*" >&2; exit 1; }

# The run a staging directory or an AGENTS.md backup belongs to.
run_id_of() {
  local dir="$1" name run
  name="$(basename -- "$dir")"
  case "$dir" in
    "$HOME"/.pi-fleet-update-*) run="${name#.pi-fleet-update-}" ;;
    "$HOME"/.pi/agent/backups/fleet-update-*)
      run="${name#fleet-update-}"
      # A backup is named for its run, then its own creation stamp.
      run="${run%-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z}"
      ;;
    *) return 1 ;;
  esac
  [ -n "$run" ] || return 1
  printf '%s' "$run"
}

artifact_dirs() {
  local d
  for d in "$HOME"/.pi-fleet-update-* "$HOME"/.pi/agent/backups/fleet-update-*; do
    [ -d "$d" ] || continue
    printf '%s\n' "$d"
  done
}

echo "HOST=$(uname -n) APPLY=$APPLY KEEP=$KEEP"
records=()
before_dirs=0
before_kb=0
while IFS= read -r d; do
  run="$(run_id_of "$d")" || fail "cannot derive a run id from $d"
  records+=("$(stat -c '%Y' "$d")|$run|$d")
  before_dirs=$((before_dirs + 1))
  before_kb=$((before_kb + $(du -sk "$d" | awk '{print $1}')))
done < <(artifact_dirs)
echo "BEFORE dirs=$before_dirs size_kb=$before_kb"

sorted=()
if [ "${#records[@]}" -gt 0 ]; then
  while IFS= read -r line; do sorted+=("$line"); done < <(printf '%s\n' "${records[@]}" | sort -t'|' -k1,1 -rn)
fi

kept_runs=()
for rec in "${sorted[@]:-}"; do
  [ -n "$rec" ] || continue
  run="${rec#*|}"
  run="${run%%|*}"
  known=0
  for k in "${kept_runs[@]:-}"; do
    [ "$k" = "$run" ] && known=1
  done
  if [ "$known" -eq 0 ] && [ "${#kept_runs[@]}" -lt "$KEEP" ]; then
    kept_runs+=("$run")
  fi
done
echo "KEEP_RUNS: ${kept_runs[*]:-}"

kept=0
candidates=()
for rec in "${sorted[@]:-}"; do
  [ -n "$rec" ] || continue
  rest="${rec#*|}"
  run="${rest%%|*}"
  d="${rest#*|}"
  keep=0
  for k in "${kept_runs[@]:-}"; do
    [ "$k" = "$run" ] && keep=1
  done
  if [ "$keep" -eq 1 ]; then
    kept=$((kept + 1))
    echo "KEEP   $(basename -- "$d")"
    continue
  fi
  # Every candidate is checked before anything is deleted, so a refusal leaves
  # the host exactly as it was.
  case "$d" in
    *'*'*|*'?'*|*'['*|*..*) fail "refusing a path with a glob or ..: $d" ;;
  esac
  case "$d" in
    "$HOME"/.pi-fleet-update-*|"$HOME"/.pi/agent/backups/fleet-update-*) ;;
    *) fail "refusing a path outside the fleet artifact directories: $d" ;;
  esac
  [ -d "$d" ] || fail "refusing a path that is not a directory: $d"
  real="$(readlink -f -- "$d")"
  [ "$real" = "$d" ] || fail "refusing a path that resolves elsewhere: $d -> $real"
  used="$(ps -eo args --no-headers 2>/dev/null | grep -F -- "$d" | grep -v grep | grep -v fleet-retention-sweep | head -n 3)"
  [ -z "$used" ] || fail "refusing a path a live process references: $d"
  candidates+=("$d")
done

removed=0
freed=0
for d in "${candidates[@]:-}"; do
  [ -n "$d" ] || continue
  kb="$(du -sk "$d" | awk '{print $1}')"
  if [ "$APPLY" -eq 1 ]; then
    find "$d" -depth -delete || fail "could not delete $d"
    [ -e "$d" ] && fail "still present after deletion: $d"
    echo "REMOVE $(basename -- "$d") size_kb=$kb"
  else
    echo "WOULD_REMOVE $(basename -- "$d") size_kb=$kb"
  fi
  removed=$((removed + 1))
  freed=$((freed + kb))
done

after_dirs=0
after_kb=0
while IFS= read -r d; do
  after_dirs=$((after_dirs + 1))
  after_kb=$((after_kb + $(du -sk "$d" | awk '{print $1}')))
done < <(artifact_dirs)

echo "KEPT=$kept REMOVED=$removed FREED_KB=$freed"
echo "AFTER dirs=$after_dirs size_kb=$after_kb"
echo "AGENTS_MD=$(stat -c %s "$HOME/.pi/agent/AGENTS.md" 2>/dev/null || echo absent)"
echo "HARNESS=$(git -C "$HOME/GatPi-Harness" rev-parse --short=9 HEAD 2>/dev/null || echo absent)"
echo "RETENTION_OK"
