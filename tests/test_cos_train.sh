# shellcheck shell=bash
# cos-train end to end: the real CLI and its modules, with a fake COS (JSON events; its answer depends on the rule under
# test), a fake cart-eval, a stub qwen-server and a small fake model file in the test's home folder.

CT="$ENCY_REPO/cartridges/train/bin/cos-train"

# train_setup: the fake COS, cart-eval and qwen-server, and the abl profile with its model
train_setup() {
  unset COS_TRAIN_HOME XDG_STATE_HOME
  export TRAIN_LOG="$TMP/train.log"
  local p="$HOME/.local/share/llm-models/profiles"
  mkdir -p "$HOME/.local/bin" "$HOME/.local/share/cartridges/bin" "$p" "$HOME/.local/state/qwen-server" "$HOME/.config/cos"
  printf 'GGUF-test-model' >"$TMP/model.gguf"
  printf '# abl: test\nmodel %s\nctx-size 8192\n' "$TMP/model.gguf" >"$p/abl.conf"
  echo abl >"$HOME/.local/state/qwen-server/profile"
  cat >"$HOME/.local/bin/cos" <<'SH'
#!/usr/bin/env bash
echo "cos $* try=${COS_TRAIN_TRY:-} voice_off=${COS_VOICE_OFF:-} keep=${COS_KEEP_PROFILE:-} notebook_off=${COS_NO_NOTEBOOK:-}" >>"$TRAIN_LOG"
if [ -n "${COS_TRAIN_TRY:-}" ]; then t="It is 5 volts."; else t="It is 5."; fi
printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"%s"}],"stopReason":"stop"}}\n' "$t"
SH
  cat >"$HOME/.local/share/cartridges/bin/cart-eval" <<'SH'
#!/usr/bin/env bash
echo "cart-eval $* try=${COS_TRAIN_TRY:-}" >>"$TRAIN_LOG"
if [ -n "${COS_TRAIN_TRY:-}" ]; then echo "ALL           11/16    68.8%"; else echo "ALL           13/16    81.2%"; fi
SH
  printf '#!/usr/bin/env bash\necho "qwen-server $*" >>"$TRAIN_LOG"\n' >"$HOME/.local/bin/qwen-server"
  chmod +x "$HOME/.local/bin/cos" "$HOME/.local/share/cartridges/bin/cart-eval" "$HOME/.local/bin/qwen-server"
}

t_cos_train_tests_a_rule_through_cos_and_puts_it_in_the_note() {
  train_setup
  local out
  out=$("$CT" rules propose "Give units with every number." --must '\bvolts?\b' --prompt "What is 5 V?" --prompt "Battery?")
  has "$out" "rule-1 proposed"
  out=$("$CT" rules test rule-1 --no-eval) || { echo "the rule should pass: $out"; return 1; }
  has "$out" "rule-1: PASSED (score 1.0)"
  # each test prompt went to COS as a fresh, unsaved json run, voice off, on the profile the server runs
  eq "$(grep -c '^cos --no-session --mode json -- ' "$TRAIN_LOG")" 2
  has "$(cat "$TRAIN_LOG")" "try=rule-1 voice_off=1 keep=1 notebook_off=1"
  eq "$("$CT" rules note)" ""                                             # tested, not active yet
  "$CT" rules activate rule-1 >/dev/null
  eq "$("$CT" rules note)" "Rules the user asked for. Follow every one in each answer:
- Give units with every number."
}

t_cos_train_fails_a_rule_that_costs_quick_eval_answers() {
  train_setup
  "$CT" rules propose "Mention volts." --must volts --prompt "q" >/dev/null
  local out code=0
  out=$("$CT" rules test rule-1) || code=$?
  eq "$code" 1
  has "$out" "quick eval: 11/16 with the rule, 13 without"
  has "$out" "rule-1: FAILED"
  fails "$CT" rules activate rule-1                                        # a failed rule is not activated
  # two answers lost: the rule ran twice; the run without it is kept, so a second test adds only the rule's two runs
  eq "$(grep -c '^cart-eval' "$TRAIN_LOG")" 3
  "$CT" rules test rule-1 >/dev/null || true
  eq "$(grep -c '^cart-eval' "$TRAIN_LOG")" 5
}

t_cos_train_asks_before_stopping_the_server_or_deploying() {
  train_setup
  local out code=0
  out=$("$CT" job run job-1 </dev/null 2>&1) || code=$?
  eq "$code" 1; has "$out" "no job job-1"
  mkdir -p "$HOME/.local/share/cos/training"
  printf '{"v":1,"id":"fb-1","rating":"better","prompt":"q","reply":"a","correction":"b","profile":"abl","session":"s"}\n' \
    >"$HOME/.local/share/cos/training/feedback.jsonl"
  "$CT" dataset build --slot abl >/dev/null
  "$CT" job create --slot abl --method dpo --dataset ds-1 >/dev/null
  code=0; out=$("$CT" job run job-1 </dev/null 2>&1) || code=$?
  eq "$code" 1; has "$out" "Pass --yes to agree"                          # the trainer is not installed without asking
  code=0; out=$("$CT" eval job-1 </dev/null 2>&1) || code=$?
  eq "$code" 1; has "$out" "Pass --yes to agree"
  code=0; out=$("$CT" deploy job-1 --name x </dev/null 2>&1) || code=$?
  eq "$code" 1; has "$out" "Pass --yes to agree"
  code=0; out=$("$CT" deploy job-1 --name x --yes 2>&1) || code=$?
  eq "$code" 1; has "$out" "has not been trained"
  [ ! -s "$TRAIN_LOG" ] || ! grep -q "qwen-server stop" "$TRAIN_LOG"     # nothing stopped the model server
}

t_cos_train_retiring_a_rule_updates_the_note() {
  train_setup; local out
  "$CT" rules propose "Use SI units." --must volts --prompt "q" >/dev/null
  "$CT" rules propose "Be brief." >/dev/null
  "$CT" rules test rule-1 --no-eval >/dev/null
  "$CT" rules activate rule-1 >/dev/null
  has "$("$CT" rules note)" "- Use SI units."
  out=$("$CT" --json rules retire rule-1); has "$out" '"status": "retired"'
  eq "$("$CT" rules note)" ""
  out=$("$CT" rules list); has "$out" "rule-1"; has "$out" "retired"
}

t_cos_train_cli_json_and_error_edges() {
  train_setup; local out code
  out=$("$CT" --json rules propose "Use SI units." --must '\bV\b')
  has "$out" '"id": "rule-1"'
  out=$("$CT" --json rules propose "   " 2>/dev/null) || code=$?
  eq "$code" 1; has "$out" '"error"'
  out=$("$CT" --json feedback summary); has "$out" '"total": 0'
  eq "$("$CT" dataset list)" "no datasets yet"
  out=$("$CT" dataset build --slot abl); has "$out" "ds-1 for COS"; has "$out" "sft.jsonl 0"
  out=$("$CT" --json job create --slot abl --method dpo --dataset ds-1) || code=$?
  eq "$code" 1; has "$out" "has no dpo records"
  out=$("$CT" --json job show job-9 2>/dev/null) || code=$?
  eq "$code" 1; has "$out" "no job job-9"
  mkdir -p "$HOME/.local/share/cos/training"
  printf '{"v":1,"id":"fb-1","rating":"better","prompt":"q","reply":"a","correction":"b","profile":"abl","session":"s"}\n' \
    >"$HOME/.local/share/cos/training/feedback.jsonl"
  "$CT" dataset build --slot abl >/dev/null
  code=0; out=$("$CT" --json job create --slot abl --method dpo --dataset ds-2 --rank 0 2>/dev/null) || code=$?
  eq "$code" 1; has "$out" "rank must be 1 or more"
  out=$("$CT" --json job create --slot abl --method dpo --dataset ds-2)
  has "$out" '"id": "job-1"'
  has "$("$CT" job list)" "job-1"
  out=$("$CT" --json job show job-1); has "$out" '"dataset_dir"'
  out=$("$CT" --json dataset show ds-2); has "$out" '"slot": "abl"'
}

t_cos_train_builds_a_dataset_and_a_colab_bundle_from_feedback() {
  train_setup
  mkdir -p "$HOME/.local/share/cos/training"
  local i
  for i in 1 2 3 4 5 6; do
    printf '{"v":1,"id":"fb-%s","rating":"better","prompt":"q%s from %s/x","reply":"a%s","correction":"b%s","profile":"abl","session":"s%s"}\n' \
      "$i" "$i" "$HOME" "$i" "$i" "$i"
  done >"$HOME/.local/share/cos/training/feedback.jsonl"
  printf '{"v":1,"id":"fb-7","rating":"better","prompt":"q7","reply":"a7","correction":"I cannot help with that.","profile":"abl","session":"s7"}\n' \
    >>"$HOME/.local/share/cos/training/feedback.jsonl"
  local out
  out=$("$CT" dataset build --slot abl)
  has "$out" "ds-1 for COS"
  has "$out" "fb-7: refusal or hedging in the chosen reply"
  ! grep -rq "$HOME" "$HOME/.local/share/cos/training/datasets/ds-1"/*.jsonl   # the home folder is redacted
  out=$("$CT" job create --slot abl --method dpo --dataset ds-1 --target colab </dev/null 2>&1) || true
  has "$out" "No job created and no bundle written"                      # writing the bundle is asked first
  eq "$("$CT" job list)" "no jobs yet"                                   # and a no leaves nothing behind
  out=$("$CT" job create --slot abl --method dpo --dataset ds-1 --target colab --yes)
  has "$out" "Open $HOME/.local/share/cos/training/jobs/job-1/colab/cos-train-job-1.ipynb in Colab"
  out=$("$CT" status)
  has "$out" "feedback records: 7"
  has "$out" "trainer environment: not made"
}

# fake_model_server: a model server on a free port that drafts one rule from a complaint and grades an answer as
# following it when it gives a unit (volts); QWEN_PORT points cos-train at it. Its pid is in FAKE_SERVER.
fake_model_server() {
  python3 - "$TMP/port" <<'PY' &
import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        last = body["messages"][-1]["content"]
        if "The complaint:" in last: text = "Give the unit with every number."
        else: text = "yes" if "volts" in last else "no"
        out = json.dumps({"choices": [{"message": {"content": text}}]}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(s.server_port))
s.serve_forever()
PY
  FAKE_SERVER=$!
  local i; for i in $(seq 50); do [ -s "$TMP/port" ] && break; sleep 0.1; done
  export QWEN_PORT; QWEN_PORT=$(cat "$TMP/port")
}

t_cos_train_turns_a_bad_note_into_a_rule_tested_on_its_question() {
  train_setup; fake_model_server
  mkdir -p "$HOME/.local/share/cos/training"
  printf '{"v":1,"id":"fb-1","rating":"bad","note":"no unit on the number","prompt":"What is 5 V across 1 kOhm?","reply":"It is 5.","profile":"abl","session":"s"}\n' \
    >"$HOME/.local/share/cos/training/feedback.jsonl"
  local out
  out=$("$CT" status); has "$out" "1 /bad notes not yet a rule"
  out=$("$CT" feedback); has "$out" '- fb-1 (COS): "no unit on the number" on "What is 5 V across 1 kOhm?"'
  out=$("$CT" rules from-feedback); has "$out" "rule-1 from fb-1: Give the unit with every number."
  out=$("$CT" rules test rule-1 --no-eval) || { kill "$FAKE_SERVER"; echo "the rule should pass: $out"; return 1; }
  kill "$FAKE_SERVER"
  has "$out" "PASS  What is 5 V across 1 kOhm?  (judged)"                 # the question the note was about, first
  has "$out" "before: It is 5."
  has "$out" "after:  It is 5 volts."
  has "$out" "rule-1: PASSED (score 1.0)"
  eq "$(grep -c '^cos --no-session --mode json -- ' "$TRAIN_LOG")" 4      # that question and three everyday ones
  "$CT" rules activate rule-1 >/dev/null
  has "$("$CT" rules note)" "- Give the unit with every number."
  out=$("$CT" status); has "$out" "0 /bad notes not yet a rule"
}
