#!/usr/bin/env bash
# Keeps the newest runs of fleet-update artifacts on this host and deletes the
# rest. A run is kept whole, so keeping a run keeps every member it still has:
# its staging directory (~/.pi-fleet-update-<run>), the AGENTS.md backup it
# wrote (~/.pi/agent/backups/fleet-update-<run>-<stamp>), and the evidence
# directory the roll left in this checkout (<repo>/.pi/fleet-update-<run>).
# Members of one run are never split, so a roll is never left with a backup
# whose staging directory was removed.
#
# At the default bound of three runs a host settles at six directories once the
# retained runs each hold both members: three staging directories and three
# AGENTS.md backups. A host with fewer runs, or a run that lost a member before
# the sweep existed, legitimately holds fewer. The count is reported
# (BEFORE/AFTER dirs=), never asserted, so the sweep stays correct on a fresh
# host and at steady state alike.
#
# Nothing is deleted unless --apply is given. Every candidate is checked before
# the first deletion, so a refusal leaves the host exactly as it was: a
# candidate carrying a glob or `..`, one that is not a directory, one that
# resolves elsewhere, one a live process references, or one inside this checkout
# that git does not ignore stops the sweep instead of being deleted.
#
# Usage: scripts/fleet-retention-sweep.sh [--keep N] [--apply]
set -uo pipefail
export LC_ALL=C

# The evidence directory of the checkout this script belongs to, so the roll
# that ran from here is swept along with the artifacts it left on the hosts.
SCRIPT_PATH="$(readlink -f -- "${BASH_SOURCE[0]}")"
REPO_ROOT="$(dirname -- "$(dirname -- "$SCRIPT_PATH")")"
EVIDENCE_DIR="$REPO_ROOT/.pi"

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

# The run a staging directory, an AGENTS.md backup, or an evidence directory
# belongs to.
run_id_of() {
  local dir="$1" name run
  name="$(basename -- "$dir")"
  case "$dir" in
    "$HOME"/.pi-fleet-update-*) run="${name#.pi-fleet-update-}" ;;
    "$EVIDENCE_DIR"/fleet-update-*) run="${name#fleet-update-}" ;;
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

# Staging and backup names live in the home directory, evidence names in this
# checkout; prefixing the latter keeps the report unambiguous.
label_of() {
  case "$1" in
    "$EVIDENCE_DIR"/*) printf '.pi/%s' "$(basename -- "$1")" ;;
    *) printf '%s' "$(basename -- "$1")" ;;
  esac
}

artifact_dirs() {
  local d
  for d in "$HOME"/.pi-fleet-update-* \
           "$HOME"/.pi/agent/backups/fleet-update-* \
           "$EVIDENCE_DIR"/fleet-update-*; do
    [ -d "$d" ] || continue
    printf '%s\n' "$d"
  done
}

echo "HOST=$(uname -n) APPLY=$APPLY KEEP=$KEEP"
echo "EVIDENCE_ROOT=$EVIDENCE_DIR"
records=()
before_dirs=0
before_home=0
before_evidence=0
before_kb=0
while IFS= read -r d; do
  run="$(run_id_of "$d")" || fail "cannot derive a run id from $d"
  records+=("$(stat -c '%Y' "$d")|$run|$d")
  before_dirs=$((before_dirs + 1))
  case "$d" in
    "$EVIDENCE_DIR"/*) before_evidence=$((before_evidence + 1)) ;;
    *) before_home=$((before_home + 1)) ;;
  esac
  before_kb=$((before_kb + $(du -sk "$d" | awk '{print $1}')))
done < <(artifact_dirs)
echo "BEFORE dirs=$before_dirs size_kb=$before_kb home=$before_home evidence=$before_evidence"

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
    echo "KEEP   $(label_of "$d")"
    continue
  fi
  # Every candidate is checked before anything is deleted, so a refusal leaves
  # the host exactly as it was.
  case "$d" in
    *'*'*|*'?'*|*'['*|*..*) fail "refusing a path with a glob or ..: $d" ;;
  esac
  case "$d" in
    "$HOME"/.pi-fleet-update-*|"$HOME"/.pi/agent/backups/fleet-update-*) ;;
    "$EVIDENCE_DIR"/fleet-update-*)
      # Deleting something this checkout tracks would dirty the tree.
      if git -C "$REPO_ROOT" rev-parse --git-dir >/dev/null 2>&1; then
        git -C "$REPO_ROOT" check-ignore -q -- "$d" ||
          fail "refusing a path git does not ignore: $d"
      fi
      ;;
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
    echo "REMOVE $(label_of "$d") size_kb=$kb"
  else
    echo "WOULD_REMOVE $(label_of "$d") size_kb=$kb"
  fi
  removed=$((removed + 1))
  freed=$((freed + kb))
done

after_dirs=0
after_home=0
after_evidence=0
after_kb=0
while IFS= read -r d; do
  after_dirs=$((after_dirs + 1))
  case "$d" in
    "$EVIDENCE_DIR"/*) after_evidence=$((after_evidence + 1)) ;;
    *) after_home=$((after_home + 1)) ;;
  esac
  after_kb=$((after_kb + $(du -sk "$d" | awk '{print $1}')))
done < <(artifact_dirs)

echo "KEPT=$kept REMOVED=$removed FREED_KB=$freed"
echo "AFTER dirs=$after_dirs size_kb=$after_kb home=$after_home evidence=$after_evidence"
echo "AGENTS_MD=$(stat -c %s "$HOME/.pi/agent/AGENTS.md" 2>/dev/null || echo absent)"
echo "HARNESS=$(git -C "$REPO_ROOT" rev-parse --short=9 HEAD 2>/dev/null || echo absent)"
echo "RETENTION_OK"
