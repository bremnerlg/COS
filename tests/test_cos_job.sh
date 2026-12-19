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
echo "cos $* (notebook off: ${COS_NO_NOTEBOOK:-no})" >>"$JOB_LOG"
case "$*" in *fail*) exit 3 ;; esac
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Searching first."}]}}'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"BME280 measures temperature, humidity and pressure [1].\n\n[1] Bosch - https://example.org/bme280"}]}}'
SH
  stub notify-send 'echo "notify $*" >>"$JOB_LOG"'
  printf '#!/usr/bin/env bash\necho books-index >>"$JOB_LOG"\n' >"$HOME/.local/bin/books-index"
  chmod +x "$TMP/fakecos" "$HOME/.local/bin/books-index"
}

# job_wait ID: wait until the job is done or failed (at most 10 s) and print its state
job_wait() {
  local s
  for _ in $(seq 100); do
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
  has "$(cat "$JOB_LOG")" "cos --mode json /research What does a BME280 measure? (notebook off: 1)"   # one note, not two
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
  eq "$(job_wait "$a")" done; eq "$(job_wait "$b")" done
  eq "$(grep '^cos ' "$JOB_LOG" | sed 's/ (notebook off: 1)//' | tr '\n' '|')" "cos --mode json /research first question|cos --mode json /research second question|"
}
