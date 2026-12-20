# shellcheck shell=bash
# cos-tour: the interactive tour with live commands replaced by stubs, and the cos-tour dispatch from bin/cos.

TOUR="$ENCY_REPO/bin/cos-tour"

# tour_setup: stub every live command, a fake COS streaming JSON events, a fake library/notebook and voice settings
tour_setup() {
  export TOUR_LOG="$TMP/tour.jsonl" XDG_CONFIG_HOME="$HOME/.config"
  mkdir -p "$HOME/.local/bin" "$HOME/.local/share/cartridges/bin" "$HOME/.config/cos" \
           "$HOME/.local/share/cos/agent" "$TMP/books/COS notebook/2026-12"
  printf 'LOOKUP_BOOKS="%s"\n' "$TMP/books" >"$HOME/.config/cos/env"
  printf '# Persistent Memory\n\n- fact one\n- fact two\n' >"$HOME/.local/share/cos/agent/memory.md"
  printf '# Test notebook question\n\nA note.\n' >"$TMP/books/COS notebook/2026-12/Notebook 2026-12-19 test.md"
  printf '{"speak": true, "preset": "robot", "wake": false}\n' >"$HOME/.config/cos/voice.json"
  cat >"$HOME/.local/bin/cos" <<'PY'
#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
prompt = args[args.index("--") + 1] if "--" in args else ""
mode = os.environ.get("COS_MODE", "")
with open(os.environ["TOUR_LOG"], "a") as f:
    f.write(json.dumps({"args": args, "mode": mode, "cwd": os.getcwd(), "prompt": prompt}) + "\n")
print(json.dumps({"type": "message_start", "message": {"role": "custom", "customType": "cartridge-doctrine",
                                                       "content": f"[Mode: {mode or 'quick'}: test]\n"}}))
print(json.dumps({"type": "tool_execution_start", "toolName": "lookup"}))
print(json.dumps({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": "Test answer: "}}))
print(json.dumps({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": prompt}}))
print(json.dumps({"type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": "Test answer: " + prompt}], "stopReason": "stop"}}))
PY
  cat >"$HOME/.local/bin/cos-train" <<'SH'
#!/bin/sh
case "$1" in
  status) printf 'feedback records: 2\nrules: 1 active, 0 proposed\ntrainer environment: ready\n' ;;
  rules) printf 'rule-1 active Use SI units.\n' ;;
esac
SH
  cat >"$HOME/.local/bin/cos-doctor" <<'SH'
#!/bin/sh
printf 'OK      model server     running: core\nOK      training         2 feedback records\n'
exit 1
SH
  cat >"$HOME/.local/bin/cos-index" <<'SH'
#!/bin/sh
printf 'ee: up to date (electronics.zim)\nbk: up to date (books)\nbooks for kb: 3\n'
SH
  cat >"$HOME/.local/bin/cos-desktop" <<'SH'
#!/bin/sh
case "$1" in
  do) echo '{"ok": true, "action": "time", "observation": "Sunday 20 December 2026, 05:00", "verified": true}' ;;
  route) echo '{"ok": true, "action": "route", "target": "set the volume to 20 percent", "observation": "", "command": {"verb": "volume", "value": "20"}}' ;;
esac
SH
  printf '#!/bin/sh\necho "robot\tclassic speech synthesizer"\n' >"$HOME/.local/bin/cos-voice"
  printf '#!/bin/sh\necho "no background jobs yet"\n' >"$HOME/.local/bin/cos-job"
  cat >"$HOME/.local/share/cartridges/bin/kb" <<'SH'
#!/bin/sh
echo 'Lessons in Electric Circuits | PDF p.183 | voltage divider formula'
SH
  printf '#!/bin/sh\necho "exact R = 150 ohm"\n' >"$HOME/.local/share/cartridges/bin/ecalc"
  printf '#!/bin/sh\necho "no boards connected"\n' >"$HOME/.local/share/cartridges/bin/esp-board"
  chmod +x "$HOME/.local/bin/cos" "$HOME/.local/bin/cos-train" "$HOME/.local/bin/cos-doctor" \
    "$HOME/.local/bin/cos-index" "$HOME/.local/bin/cos-desktop" "$HOME/.local/bin/cos-voice" "$HOME/.local/bin/cos-job" \
    "$HOME/.local/share/cartridges/bin/kb" "$HOME/.local/share/cartridges/bin/ecalc" "$HOME/.local/share/cartridges/bin/esp-board"
}

t_cos_tour_runs_every_core_step_live() {
  tour_setup
  local out
  out=$(printf '\n%.0s' $(seq 1 20) | python3 "$TOUR" 2>&1)
  has "$out" "COS tour"
  has "$out" "Step 1 of 6 · Ask a question"
  has "$out" "Test answer: Why is the sky blue?"
  has "$out" "Step 2 of 6 · Go deeper"
  has "$out" "Test answer: Compare I2C and SPI for connecting sensors to a microcontroller."
  has "$out" "Step 3 of 6 · Do exact maths"
  has "$out" "Test answer: A 100 ohm resistor"
  has "$out" "Step 4 of 6 · Write and verify code"
  has "$out" "Test answer: Write and verify a Python function"
  has "$out" "feedback records: 2"
  has "$out" "Persistent memory: 2 saved fact(s)"
  has "$out" "OK      model server"
  has "$out" "Tour complete"
  has "$out" "[mode: research; used lookup]"
  grep -q '"mode": "research"' "$TOUR_LOG"
  grep -q '"mode": "math"' "$TOUR_LOG"
  grep -q '"mode": "coding"' "$TOUR_LOG"
  python3 - "$TOUR_LOG" "$HOME" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
coding = next(r for r in rows if r["mode"] == "coding")
assert coding["cwd"] != sys.argv[2], "the code step ran outside its temporary folder"
assert "--no-session" in coding["args"] and "--mode" in coding["args"]
PY
}

t_cos_tour_more_topics_run_live() {
  tour_setup
  local out
  out=$(printf '1\n\n\n0\n' | python3 "$TOUR" --more 2>&1)
  has "$out" "More topics"
  has "$out" "More topic · Your library, books and notebook"
  has "$out" "books for kb: 3"
  has "$out" "voltage divider formula"
  has "$out" "Notebook: 1 saved note(s); newest: Test notebook question"

  out=$(printf '3\n\n\n0\n' | python3 "$TOUR" --more 2>&1)
  has "$out" "More topic · Voice: dictation and spoken replies"
  has "$out" "spoken replies on, voice robot, wake word off"
  has "$out" "classic speech synthesizer"

  out=$(printf '2\n\n\n0\n' | python3 "$TOUR" --more 2>&1)
  has "$out" "Sunday 20 December 2026, 05:00"
  has "$out" "Preview only"
  has "$out" '{"verb": "volume", "value": "20"}'
}

t_cos_tour_skips_backs_and_quits_without_running_that_step() {
  tour_setup
  local out
  out=$(printf '\ns\nq\n' | python3 "$TOUR" 2>&1)
  has "$out" "Step skipped."
  has "$out" "Tour stopped"
  [ ! -s "$TOUR_LOG" ] || { echo "a skipped step ran COS"; return 1; }

  # go back to step 1 from step 2, then quit: only step 1 ran live
  out=$(printf '\n\nb\nq\n' | python3 "$TOUR" 2>&1)
  has "$out" "Step 1 of 6 · Ask a question"
  has "$out" "Test answer: Why is the sky blue?"
  eq "$(grep -c '"prompt":' "$TOUR_LOG")" 1
}

t_cos_tour_accepts_a_typed_prompt_and_declines_a_failed_step() {
  tour_setup
  local out
  out=$(printf '\nWhat is a resistor?\n\nq\n' | python3 "$TOUR" 2>&1)
  has "$out" "Running your prompt instead: What is a resistor?"
  has "$out" "Test answer: What is a resistor?"
  # a command that is missing is reported, not a traceback
  rm "$HOME/.local/bin/cos-index"
  out=$(printf '1\n\n\n0\n' | python3 "$TOUR" --more 2>&1)
  has "$out" "is not installed"
}

t_cos_tour_lists_and_cos_dispatches_tour() {
  local out; out=$(python3 "$TOUR" --help)
  has "$out" "cos-tour"
  out=$(python3 "$TOUR" --list)
  has "$out" "Core tour:"
  has "$out" "Ask a question"
  has "$out" "Write and verify code"
  has "$out" "More topics:"
  has "$out" "Your library, books and notebook"
  has "$out" "Creative design mode"
  mkdir -p "$HOME/.local/bin"
  printf '#!/bin/sh\necho "tour called: $*" >"%s/dispatch"\n' "$TMP" >"$HOME/.local/bin/cos-tour"
  chmod +x "$HOME/.local/bin/cos-tour"
  out=$(HOME="$HOME" "$ENCY_REPO/bin/cos" tour --more)
  eq "$out" ""
  eq "$(cat "$TMP/dispatch")" "tour called: --more"
  eq "$(HOME="$HOME" "$ENCY_REPO/bin/cos" tutorial --list)" ""
  eq "$(cat "$TMP/dispatch")" "tour called: --list"
}
