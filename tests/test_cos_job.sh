# shellcheck shell=bash
# cos-job with a stub COS (answers in JSON events, or fails), stub notify-send and books-index, and a books folder.

CJ="$ENCY_REPO/bin/cos-job"

# job_setup: the stubs and a books folder named in COS's env file
job_setup() {
  unset XDG_STATE_HOME
  export COS_JOB_COS="$TMP/fakecos" JOB_LOG="$TMP/job.log"
  mkdir -p "$HOME/.config/cos" "$HOME/.local/bin" "$TMP/books"
  printf 'LOOKUP_BOOKS="%s"\n' "$TMP/books" >"$HOME/.config/cos/env"
  cat >"$TMP/fakecos" <<'SH'
#!/usr/bin/env bash
echo "cos $* (mode: ${COS_MODE:-auto}, notebook off: ${COS_NO_NOTEBOOK:-no})" >>"$JOB_LOG"
case "$*" in *fail*) exit 3 ;; esac
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Searching first."}]}}'
case "$*" in *crash*)                                    # the model server went away after the first step: a json
  echo '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"fetch failed"}}'
  exit 0 ;;                                               # run still exits 0
esac
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"BME280 measures temperature, humidity and pressure [1].\n\n[1] Bosch - https://example.org/bme280"}]}}'
SH
  stub notify-send 'echo "notify $*" >>"$JOB_LOG"'
  printf '#!/usr/bin/env bash\necho books-index >>"$JOB_LOG"\n' >"$HOME/.local/bin/books-index"
  chmod +x "$TMP/fakecos" "$HOME/.local/bin/books-index"
}

# job_report: every job's state and the start of its answer (a failed job's reason), and what the fake COS was
# asked, for a failing test's output
job_report() {
  local d
  for d in "$HOME"/.local/state/cos/jobs/*/; do
    echo "job $(basename "$d"): $(cat "$d/state" 2>/dev/null) $(head -c 300 "$d/answer.md" 2>/dev/null)"
  done
  echo "fake cos log:"; cat "$JOB_LOG" 2>/dev/null || true
}

# jobs_done ID...: each job ends done; otherwise say which did not and report them all. The checks are if conditions,
# which the installer's ERR trap (install.sh, sourced by tests/run.sh) never fires on
jobs_done() {
  local id s
  for id in "$@"; do
    s=$(job_wait "$id")
    if [ "$s" != done ]; then echo "job $id ended [$s], not [done]"; job_report; return 1; fi
  done
}

# job_wait ID: wait until the job is done or failed and print its state. At most 60 s: jobs run one at a time, so a
# second job waits for the first, and a busy CI container can take more than 10 s for both
job_wait() {
  local s
  for _ in $(seq 600); do
    s=$(cat "$HOME/.local/state/cos/jobs/$1/state" 2>/dev/null || true)
    case "$s" in done | failed) break ;; esac
    sleep 0.1
  done
  echo "$s"
}

t_cos_job_saves_the_answer_in_the_notebook() {
  job_setup
  id=$(python3 "$CJ" add "What does a BME280 measure?")
  eq "$(job_wait "$id")" done
  has "$(cat "$JOB_LOG")" "cos --mode json -- What does a BME280 measure? (mode: research, notebook off: 1)"   # one note, not two
  note=$(ls "$TMP/books/COS notebook/"*/"Notebook "*" what-does-a-bme280-measure.md")
  has "$(cat "$note")" "# What does a BME280 measure?"
  has "$(cat "$note")" "BME280 measures temperature, humidity and pressure [1]."
  case "$(cat "$note")" in *"Searching first."*) echo "an intermediate message was saved"; return 1 ;; esac
  has "$(cat "$JOB_LOG")" "books-index"
  for _ in $(seq 20); do grep -q notify "$JOB_LOG" && break; sleep 0.1; done
  has "$(cat "$JOB_LOG")" "notify -a COS -A open=Open note COS research done What does a BME280 measure?"
  has "$(python3 "$CJ" list)" "done    What does a BME280 measure?"
  has "$(python3 "$CJ" show "$id")" "note: $note"
}

t_cos_job_reports_a_failed_job() {
  job_setup
  id=$(python3 "$CJ" add "please fail")
  eq "$(job_wait "$id")" failed
  has "$(python3 "$CJ" show "$id")" "no answer (COS exit 3)"
  fails ls "$TMP/books/COS notebook"
  for _ in $(seq 20); do grep -q notify "$JOB_LOG" && break; sleep 0.1; done
  has "$(cat "$JOB_LOG")" "notify -a COS COS research failed please fail"
}

t_cos_job_runs_jobs_one_at_a_time_in_order() {
  job_setup
  a=$(python3 "$CJ" add "first question"); b=$(python3 "$CJ" add "second question")
  jobs_done "$a" "$b" || return 1
  local asked
  asked=$(grep '^cos ' "$JOB_LOG" | sed 's/ (mode: research, notebook off: 1)//' | tr '\n' '|')
  if [ "$asked" != "cos --mode json -- first question|cos --mode json -- second question|" ]; then
    echo "COS was asked, in order: [$asked]"; job_report; return 1
  fi
}

t_cos_job_numbers_the_same_question_asked_twice_in_a_second() {
  job_setup
  a=$(python3 "$CJ" add "same question"); b=$(python3 "$CJ" add "same question")
  [ "$a" != "$b" ] || { echo "both jobs got the id $a"; return 1; }
  jobs_done "$a" "$b" || return 1
}

t_cos_job_does_not_save_a_run_that_stopped_early() {
  job_setup
  id=$(python3 "$CJ" add "please crash")
  eq "$(job_wait "$id")" failed
  has "$(python3 "$CJ" show "$id")" "COS stopped before the answer was finished (fetch failed)"
  has "$(python3 "$CJ" show "$id")" "Searching first."
  fails ls "$TMP/books/COS notebook"
}
