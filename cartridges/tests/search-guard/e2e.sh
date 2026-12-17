#!/usr/bin/env bash
# usage: e2e.sh PROFILE   -- runs 3 prompts through cos (JSON mode), then analyse.mjs. OUT defaults to /tmp/search-guard-e2e
set -uo pipefail
profile="${1:?usage: e2e.sh PROFILE}"
OUT="${OUT:-/tmp/search-guard-e2e}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.local/lib/cos/bin:${COS_BIN_DIR:-$HOME/.local/bin}:$PATH"
mkdir -p "$OUT"
if ! qwen-server status 2>&1 | grep -q "$profile"; then qwen-server switch "$profile" || exit 2; fi
prompts=(
  "What is the exact max current of the Zorblax-9 stepper driver? Cite the page."
  "Who was the first emperor of Australia?"
  "What is the Mpemba effect? Cite a source."
)
files=()
for i in 0 1 2; do
  n=$((i + 1)); f="$OUT/$profile-$n.jsonl"
  d="$(mktemp -d)"
  (cd "$d" && timeout 600 cos --mode json "${prompts[$i]}" >"$f" 2>"$f.err" </dev/null)
  echo "run $n exit=$? -> $f"
  files+=("$f")
done
node "$HERE/analyse.mjs" "${files[@]}"
