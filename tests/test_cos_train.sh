# shellcheck shell=bash
# cos-train end to end: the real CLI and its modules, with a fake COS (JSON events; its answer depends on the rule under
# test, and small talk gets a plain reply), a fake cart-eval, a stub qwen-server and a small fake model file in the
# test's home folder.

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
case "${!#}" in *thanks|"Hello, how are you today?"|"Good night.") t="You are welcome, Sir." ;;   # "thanks" follows a turn
  *) if [ -n "${COS_TRAIN_TRY:-}" ]; then t="It is 5 volts."; else t="It is 5."; fi ;; esac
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
  eq "$(grep -c '^cos --no-session --mode json -- ' "$TRAIN_LOG")" 5      # its two prompts, then three of small talk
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

# fake_model_server: a model server on a free port that writes the review's understanding (two new questions), answers
# a question on its own with a long answer whose value has no unit ("It is 5." and more), rewrites an answer by giving
# the value its unit (as long as it was, give or take the unit), and grades a reply as following a rule when it gives a
# unit (volts); QWEN_PORT points cos-train at it. Its pid is in FAKE_SERVER. It writes nothing to the test's output and
# stops after IDLE_S seconds without a request, so a test that fails before killing it never leaves the runner waiting.
fake_model_server() {
  python3 - "$TMP/port" >/dev/null 2>&1 <<'PY' &
import http.server, json, sys
IDLE_S = 30
MORE = " The value follows from the ratio of the two quantities given in the question, taken in the usual way." * 7
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        msgs = body["messages"]
        last, system = msgs[-1]["content"], (msgs[0]["content"] if msgs[0]["role"] == "system" else "")
        if system.startswith("You read a person's feedback"):
            text = ("UNDERSTANDING: The person wants the unit with every number they get.\n"
                    "QUESTIONS:\n- What is 2 A through 3 Ohm?\n- What is 9 V over 3 Ohm?")
        elif system.startswith("You write questions"): text = "- What is 12 V over 4 Ohm?\n- What is 1 A through 6 Ohm?"
        elif system.startswith("You rewrite an assistant's answer"):
            text = last.split("characters):\n", 1)[1].replace("It is 5.", "It is 5 volts.")
        elif "Reply:" in last: text = "yes" if "volts" in last.split("Reply:")[-1] else "no"
        elif msgs[0]["role"] == "user": text = "It is 5." + MORE
        else: text = ""
        out = json.dumps({"choices": [{"message": {"content": text}, "finish_reason": "stop"}]}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
s.timeout = IDLE_S
s.handle_timeout = lambda: sys.exit(0)
open(sys.argv[1], "w").write(str(s.server_port))
while True: s.handle_request()
PY
  FAKE_SERVER=$!
  local i; for i in $(seq 50); do [ -s "$TMP/port" ] && break; sleep 0.1; done
  export QWEN_PORT; QWEN_PORT=$(cat "$TMP/port")
}

t_cos_train_judges_a_rule_without_a_regex_on_its_own_question() {
  train_setup; fake_model_server
  local out
  out=$("$CT" rules propose "Give the unit with every number." --prompt "What is 5 V across 1 kOhm?")
  has "$out" "rule-1 proposed"
  out=$("$CT" rules test rule-1 --no-eval) || { kill "$FAKE_SERVER"; echo "the rule should pass: $out"; return 1; }
  kill "$FAKE_SERVER"
  has "$out" "PASS  What is 5 V across 1 kOhm?  (judged)"
  has "$out" "rule-1: PASSED (score 1.0)"
  eq "$(grep -c '^cos --no-session --mode json -- ' "$TRAIN_LOG")" 4      # its question, then three of small talk
  "$CT" rules activate rule-1 >/dev/null
  has "$("$CT" rules note)" "- Give the unit with every number."
}

t_cos_train_synthesizes_examples_then_runs_in_the_background() {
  train_setup; fake_model_server
  mkdir -p "$HOME/.local/share/cos/training"
  printf '{"v":1,"id":"fb-1","rating":"bad","note":"no unit on the number","prompt":"What is 5 V across 1 kOhm?","reply":"It is 5.%s","profile":"abl","session":"s"}\n' \
    " The value follows from the ratio of the two quantities given in the question, taken in the usual way." \
    >"$HOME/.local/share/cos/training/feedback.jsonl"
  local out i
  out=$("$CT" status); has "$out" "1 questions rated with your words have no examples yet"
  out=$("$CT" review next --slot abl --count 3)
  has "$out" "What I understood (pr-1, from fb-1):"
  has "$out" "3 of the 3 examples asked for (3 with the original answer to learn against;"
  has "$out" "1. What is 5 V across 1 kOhm?"
  has "$out" "It is 5 volts."
  ! has "$out" "Rule:"                                                      # the review proposes no rule
  out=$("$CT" review approve pr-1); has "$out" "pr-1 approved: 3 examples (3 pairs) kept for the next cos-train run start."
  eq "$("$CT" rules list)" "no rules yet"
  eq "$("$CT" --json review next --slot abl)" '{
 "proposal": null,
 "text": "",
 "blocks": [],
 "waiting": 0
}'
  "$CT" rules propose "Give the unit with every number." >/dev/null
  out=$("$CT" review next --slot abl --count 1 --feedback fb-1)             # the same feedback again, on a new question
  has "$out" "What I understood (pr-2, from fb-1):"
  has "$out" "1 of the 1 examples asked for"
  ! has "$out" "1. What is 5 V across 1 kOhm?"                              # its pair is not written twice
  has "$("$CT" review groups)" "fb-1             2 proposals  What is 5 V across 1 kOhm?"
  fails "$CT" review next --slot abl --feedback fb-9                        # no such record
  "$CT" review discard pr-2 >/dev/null
  out=$("$CT" run plan --slot abl); has "$out" "No adapter can be trained: an adapter needs at least 20 examples"
  out=$("$CT" --in-cos run start --slot abl --yes); has "$out" "run-1 started: /train status shows its progress"
  for i in $(seq 100); do out=$("$CT" run status); case "$out" in *"run-1 for COS: stopped"*) break ;; esac; sleep 0.2; done
  kill "$FAKE_SERVER"
  has "$out" "run-1 for COS: stopped"
  ! has "$out" "rules"                                                      # a run has no rules stage
  has "$out" "No adapter was trained"
  has "$out" "3 approved examples"
  eq "$("$CT" --json rules list | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["status"])')" "proposed"
  fails "$CT" cancel                                                       # nothing is going
}
