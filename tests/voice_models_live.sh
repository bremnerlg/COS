#!/usr/bin/env bash
# Live check that the voice follows every model in Pi's /model picker. For each installed profile it switches
# qwen-server, asks Pi (with --voice) to answer with one fixed sentence, and checks what would have been spoken:
# a logging stand-in for cos-voice records it, so nothing plays. Passes when exactly that sentence was spoken:
# no reasoning, no tool chatter, nothing missing.
# Needs the installed setup and the GPU, so it is not part of tests/run.sh. Usage: tests/voice_models_live.sh [PROFILE...]
# The profile that was running before is restored at the end; a server that was not running is stopped again.
set -uo pipefail
export PATH="$HOME/.local/lib/cos/bin:${COS_BIN_DIR:-$HOME/.local/bin}:$HOME/.local/npm-global/bin:$PATH"
[ -f "$HOME/.config/cos/env" ] && . "$HOME/.config/cos/env"
PROFILES="$HOME/.local/share/llm-models/profiles"
SENTENCE="The robot voice is working."
PROMPT="Reply with exactly this sentence and nothing else, without using any tools: $SENTENCE"
declare -A MODEL_OF=([core]=qwen3.5-4b [fast]=qwen3.5-4b-fast [abl]=qwen3.5-4b-abl [uabl]=qwen3.5-4b-uabl)

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cat >"$work/cos-voice" <<STUB
#!/usr/bin/env bash
# say --preset NAME -- TEXT: record TEXT; every other command succeeds silently
if [ "\$1" = say ]; then shift 4; printf '%s\n' "\$*" >>"$work/spoken"; fi
exit 0
STUB
chmod +x "$work/cos-voice"

norm() { tr '[:upper:]' '[:lower:]' | tr -cs 'a-z' ' ' | sed 's/^ //; s/ $//'; }
before=""   # the profile file outlives the server, so only a running server counts
if qwen-server status | grep -q '^running'; then before=$(cat "${XDG_STATE_HOME:-$HOME/.local/state}/qwen-server/profile" 2>/dev/null || echo core); fi
pass=0; fail=0
for prof in "${@:-core fast abl uabl}"; do
  for p in $prof; do
    id=${MODEL_OF[$p]:-}
    if [ -z "$id" ] || [ ! -f "$PROFILES/$p.conf" ]; then echo "skip  $p (no profile)"; continue; fi
    if ! qwen-server switch "$p" >"$work/server" 2>&1; then echo "FAIL  $p: model server did not start: $(tail -n 2 "$work/server")"; fail=$((fail + 1)); continue; fi
    : >"$work/spoken"
    answer=$(ENCY_VOICE_BIN="$work/cos-voice" timeout 300 pi -p --no-session --voice --model "local/$id" "$PROMPT" </dev/null 2>"$work/err")
    spoken=$(tr '\n' ' ' <"$work/spoken")
    if [ "$(norm <<<"$spoken")" = "$(norm <<<"$SENTENCE")" ]; then
      echo "ok    $p ($id): spoke [$spoken]"; pass=$((pass + 1))
    else
      echo "FAIL  $p ($id): spoke [$spoken], answer was [$answer] $(tail -n 2 "$work/err" | tr '\n' ' ')"; fail=$((fail + 1))
    fi
  done
done
if [ -n "$before" ]; then qwen-server switch "$before" >/dev/null 2>&1 || true; else qwen-server stop >/dev/null 2>&1 || true; fi
echo "passed $pass, failed $fail"; exit "$fail"
