#!/usr/bin/env bash
# Dependency-free test runner: sources every tests/test_*.sh and runs each function named t_*.
# Usage: tests/run.sh [FILTER]   Exit code = number of failures (0 = all passed). Without a filter it also runs the
# coverage gate and, with node installed, each tests/*.test.ts file (counted as one test).
set -uo pipefail
T=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); export ENCY_REPO=${T%/tests}
pass=0; fail=0; failed=()
for tf in "$T"/test_*.sh; do
  for t in $(grep -oE "^t_[A-Za-z0-9_]+" "$tf"); do
    [[ -n "${1:-}" && "$t" != *"$1"* ]] && continue
    out=$( (
      set -Eeuo pipefail
      TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT; export TMP HOME="$TMP/home" ENCY_TESTING=1 ENCY_UID=1000 ENCY_DRY_RUN=0 ENCY_YES=0 ENCY_LOG=/dev/null
      mkdir -p "$HOME"; export PATH="$TMP/bin:$PATH"; mkdir -p "$TMP/bin"
      . "$T/lib.sh"; . "$ENCY_REPO/install.sh"; . "$tf"; "$t" ) </dev/null 2>&1 )
    if [ $? -eq 0 ]; then pass=$((pass + 1)); else fail=$((fail + 1)); failed+=("$t"); printf 'FAIL %s\n%s\n' "$t" "$out" | sed 's/^/  /'; fi
  done
done
if [ -z "${1:-}" ]; then   # coverage gate: every function defined in lib/ and install.sh must be named in a test
  for fn in $(grep -ohE '^[a-z_]+\(\)' "$ENCY_REPO"/lib/*.sh "$ENCY_REPO/install.sh" | tr -d '()' | sort -u); do
    grep -qw "$fn" "$T"/test_*.sh || { fail=$((fail + 1)); failed+=("coverage:$fn"); echo "  NO TEST for $fn"; }
  done
fi
if [ -z "${1:-}" ] && command -v node >/dev/null; then   # the extensions' TypeScript tests (node strips the types)
  # Options' settings from an empty file, so the person's own settings never change a result
  COS_SETTINGS_FILE="$(mktemp -d)/settings.json"; export COS_SETTINGS_FILE
  for tf in "$T"/*.test.ts; do
    if out=$(node --test "$tf" 2>&1); then pass=$((pass + 1)); else fail=$((fail + 1)); failed+=("$(basename "$tf")"); printf 'FAIL %s\n%s\n' "$tf" "$out" | sed 's/^/  /'; fi
  done
fi
echo "passed $pass, failed $fail ${failed[*]:-}"; exit "$fail"
