#!/bin/sh
# pi-harness-codegraph-hook v1 (runtime shim)
#
# Syncs a CodeGraph index after Git history changes. Installed into a
# repository's .git/hooks by scripts/install-codegraph-hooks.mjs.
#
# Contract: a hook must never fail a Git operation, never initialize an index,
# and never touch a directory that is not an initialized Git working tree. All
# output is discarded; one JSON line is appended to .pi/codegraph/hooks.jsonl so
# the CodeGraph doctor can report what ran.
set -u

hook="${1:-unknown}"
[ "${PI_CODEGRAPH:-1}" = "0" ] && exit 0

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -n "$root" ] || exit 0
[ -f "$root/.codegraph/codegraph.db" ] || exit 0

home="${HOME:-}"
[ -n "$home" ] && [ "$root" = "$home" ] && exit 0
[ "$root" = "/" ] && exit 0

bin="${PI_CODEGRAPH_BIN:-codegraph}"
command -v "$bin" >/dev/null 2>&1 || exit 0

timeout_ms="${PI_CODEGRAPH_HOOK_TIMEOUT_MS:-60000}"
case "$timeout_ms" in
  ''|*[!0-9]*) timeout_ms=60000 ;;
esac
seconds=$(( timeout_ms / 1000 ))
[ "$seconds" -lt 1 ] && seconds=1

log="$root/.pi/codegraph/hooks.jsonl"
mkdir -p "$root/.pi/codegraph" 2>/dev/null || log=/dev/null

start=$(date +%s 2>/dev/null || echo 0)
if command -v timeout >/dev/null 2>&1; then
  timeout "$seconds" "$bin" sync -q "$root" >/dev/null 2>&1
else
  "$bin" sync -q "$root" >/dev/null 2>&1
fi
status=$?
end=$(date +%s 2>/dev/null || echo 0)
duration_ms=$(( (end - start) * 1000 ))

printf '{"version":1,"at":"%s","hook":"%s","exit":%s,"durationMs":%s}\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)" "$hook" "$status" "$duration_ms" \
  >> "$log" 2>/dev/null

exit 0
