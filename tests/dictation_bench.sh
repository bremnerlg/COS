#!/usr/bin/env bash
# Dictation benchmark: each sentence of tests/data/dictation.tsv is spoken (espeak-ng in a plain voice, or your own
# voice with --record), transcribed through cos-voice with each model and prompt, and scored:
#   WER    word error rate against the sentence (lower is better)
#   terms  share of the technical terms that came out exactly (higher is better)
#   s/utt  seconds per sentence, on the threads cos-voice uses (half the cores)
# Prompts: none (no prompt); default (the glossary with no conversation: VOICE_DOMAINS);
#   context (the glossary when the conversation is the other sentences of the same domain); FILE (a fixed prompt).
# Needs the installed whisper.cpp. Not part of tests/run.sh.
# Usage: tests/dictation_bench.sh [--record] [--limit N] [--verbose] [MODEL_FILE...]   (default: the installed model)
set -uo pipefail
R=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
[ -f "$HOME/.config/cos/env" ] && . "$HOME/.config/cos/env"
DATA="$R/tests/data/dictation.tsv"
PROMPTS=${PROMPTS:-"none default context"}
record=0 limit=0 verbose=0 models=()
while [ $# -gt 0 ]; do
  case "$1" in --record) record=1 ;; --limit) limit=$2; shift ;; --verbose) verbose=1 ;; *) models+=("$1") ;; esac; shift
done
[ ${#models[@]} -gt 0 ] || models=("${VOICE_MODEL:?no VOICE_MODEL: install voice with dictation, or pass a model file}")

work=${BENCH_DIR:-$HOME/.cache/cos/dictation-bench}; mkdir -p "$work/audio-$([ $record = 1 ] && echo you || echo espeak)"
audio="$work/audio-$([ $record = 1 ] && echo you || echo espeak)"
mapfile -t rows < <(grep -v '^#' "$DATA" | { if [ "$limit" -gt 0 ]; then head -n "$limit"; else cat; fi; })

# the recordings: made once and kept, so every model hears the same audio
for i in "${!rows[@]}"; do
  IFS=$'\t' read -r _ text _ <<<"${rows[$i]}"; f="$audio/$i.wav"
  [ -s "$f" ] && continue
  if [ $record = 1 ]; then
    printf '\n[%d/%d] Read aloud, then pause:\n  %s\n' $((i + 1)) ${#rows[@]} "$text"
    rec -q -r 16000 -c 1 -b 16 "$f" silence 1 0.1 1% 1 2.0 1% || exit 1
  else
    espeak-ng -v en-us -s 150 -w "$f" -- "$text"
  fi
done

printf '%-34s %-8s %6s %6s %6s\n' model prompt WER terms s/utt
for m in "${models[@]}"; do
  for p in $PROMPTS; do
    out="$work/$(basename "$m" .bin).$(basename "$p").tsv"; : >"$out"
    for i in "${!rows[@]}"; do
      IFS=$'\t' read -r dom text terms <<<"${rows[$i]}"
      env=(VOICE_MODEL="$m" VOICE_DATA=/nonexistent VOICE_CONTEXT=/nonexistent XDG_STATE_HOME="$work/state")
      case "$p" in
        none) env+=(VOICE_PROMPT=none) ;;
        default) ;;
        context) grep -v '^#' "$DATA" | awk -F'\t' -v d="$dom" -v t="$text" '$1 == d && $2 != t { print $2 }' >"$work/context.txt"
                 env+=(VOICE_CONTEXT="$work/context.txt") ;;
        *) env+=(VOICE_PROMPT="$(cat "$p")") ;;
      esac
      t0=$(date +%s.%N)
      heard=$(env "${env[@]}" "$R/bin/cos-voice" transcribe "$audio/$i.wav" 2>/dev/null | tr '\n' ' ')
      printf '%s\t%s\t%s\t%s\n' "$text" "$terms" "$heard" "$(awk -v a="$t0" -v b="$(date +%s.%N)" 'BEGIN { printf "%.2f", b - a }')" >>"$out"
    done
    python3 - "$out" "$m" "$p" "$verbose" <<'PY'
import sys, unicodedata, re
path, model, prompt, verbose = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"
def norm(s):
    s = unicodedata.normalize("NFKD", s); s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    s = re.sub(r"(?<=\d),(?=\d{3})", "", s); s = s.replace("-", " ").replace("'", "")
    nums = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen".split()
    return [str(nums.index(w)) if w in nums else w for w in re.sub(r"[^a-z0-9 ]+", " ", s).split()]
def dist(a, b):
    d = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, d[0] = d[0], i
        for j, y in enumerate(b, 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (x != y))
    return d[len(b)]
errs = words = hit = total = 0; secs = []
for line in open(path):
    text, terms, heard, sec = line.rstrip("\n").split("\t")
    ref, hyp = norm(text), norm(heard); errs += dist(ref, hyp); words += len(ref); secs.append(float(sec))
    joined = "".join(hyp)
    missed = [t for t in terms.split(",") if "".join(norm(t)) not in joined]
    hit += len(terms.split(",")) - len(missed); total += len(terms.split(","))
    if verbose and missed: print(f"   missed {', '.join(missed)}  <- {heard.strip()}")
name = model.rsplit("/", 1)[-1].replace("ggml-", "").replace(".bin", "")
print(f"{name:<34} {prompt.rsplit('/', 1)[-1]:<8} {100 * errs / words:5.1f}% {100 * hit / total:5.1f}% {sum(secs) / len(secs):6.2f}")
PY
  done
done
