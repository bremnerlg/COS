# voice: installer pieces (wizard, step, env) and bin/cos-voice driven through PATH stubs (no audio hardware needed)
setup_voice_cfg() { ENCY_CONFIG="$TMP/answers.env"; export ENCY_HOME="$HOME" ENCY_STATE="$TMP/state" ENCY_ENV="$TMP/env"
  for kv in "DATA_DIR=$TMP/data" VRAM_MIB=4096 BACKEND=cpu SLOT_core=qwen35-4b SLOT_fast=skip SLOT_abl=skip SLOT_uabl=skip KIWIX= \
    LOOKUP_BUILD=no VOICE=yes VOICE_MODEL=base VOICE_STT=auto; do kv_set "$ENCY_CONFIG" "${kv%%=*}" "${kv#*=}"; done; }
# the basic system tools the engine finds on PATH under ev
EV_TOOLS="bash env cat cp tr sed awk rm mkdir stat nproc grep timeout pgrep flock readlink dirname sleep head tail wc touch seq date printf"
# ev_env: sets EV_ENV to the environment ev runs the engine in, making the tools folder on first use
ev_env() { local t; if [ ! -d "$TMP/sys" ]; then mkdir -p "$TMP/sys"; for t in $EV_TOOLS; do ln -s "$(command -v "$t")" "$TMP/sys/$t"; done; fi
  EV_ENV=(PATH="$TMP/bin:$TMP/sys" XDG_STATE_HOME="$TMP/state" VOICE_EARCONS=0 VOICE_DATA="$TMP/nodata"); }
# ev ARGS...: run the engine with only $TMP/bin stubs and basic system tools on PATH (so real espeak-ng,
# whisper-cli or superwhisper on this machine stay invisible), a private state folder and no earcons
ev() { ev_env; env "${EV_ENV[@]}" "$ENCY_REPO/bin/cos-voice" "$@"; }
# ev_detached ARGS...: ev in a session and process group of its own, as Pi starts the engine
ev_detached() { ev_env; setsid env "${EV_ENV[@]}" "$ENCY_REPO/bin/cos-voice" "$@"; }
unstub() { rm -f "$TMP/bin/$1"; }
# fake_whisper TEXT: a whisper-cli and model that "hear" TEXT
fake_whisper() { mkdir -p "$TMP/w"; printf '#!/usr/bin/env bash\nprintf "%%s\\n" "%s"\n' "$1" >"$TMP/w/whisper-cli"; chmod +x "$TMP/w/whisper-cli"
  : >"$TMP/w/model.bin"; export VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/model.bin"; }
# fake_rec: records like sox with "silence ... newfile restart": SEGS (|-separated) are said one after another, each a
# segment file of 20 kB that starts with its text (echo_whisper hears it); a new empty segment opens after each, with
# GAP seconds (default 0.1) between them; then it records silence until SIGINT — or, with GROW=1, keeps filling the
# open segment with room noise, as a microphone whose floor sits above the silence level does. The sentences are said
# to the first recorder only: a restarted one hears what is said after it, not the past again. The noise loop also
# ends on its own once its recorder has gone, and the recorder waits in short sleeps, so no child of it outlives it
# and holds the caller's output open.
fake_rec() { stub rec 'for a; do case $a in *.wav) f=$a;; esac; done; b=${f%.wav}; i=1
  trap '"'"'kill ${g:-} 2>/dev/null; exit 0'"'"' INT TERM
  head -c 44 /dev/zero >"$(printf "%s%03d.wav" "$b" 1)"
  case "$f" in *r001*) IFS="|"; for t in ${SEGS:-}; do sleep "${GAP:-0.1}"; { printf "%s\n" "$t"; head -c 20000 /dev/zero; } >"$(printf "%s%03d.wav" "$b" $i)"
    i=$((i + 1)); head -c 44 /dev/zero >"$(printf "%s%03d.wav" "$b" $i)"; done;; esac
  if [ "${GROW:-}" = 1 ]; then while kill -0 $$ 2>/dev/null; do head -c 3200 /dev/zero >>"$(printf "%s%03d.wav" "$b" $i)"; sleep 0.1; done & g=$!; fi
  n=0; while [ $n -lt 600 ]; do sleep 0.1; n=$((n + 1)); done'; }
# echo_whisper: a whisper-cli that hears the text a fake_rec segment starts with (a segment of pure noise hears nothing)
echo_whisper() { mkdir -p "$TMP/w"; printf '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = -f ] && head -n1 "$2" | tr -d "\\000"; shift; done\n' >"$TMP/w/whisper-cli"
  chmod +x "$TMP/w/whisper-cli"; : >"$TMP/w/model.bin"; export VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/model.bin"; }
# capped_rec: a recorder whose first run hears "hello there" and then sound with no pause (a room louder than the
# level), so its part grows until VOICE_MAX_SEG closes it; a restarted recorder hears silence until SIGINT
capped_rec() { stub rec 'for a; do case $a in *.wav) f=$a;; esac; done; s=$(printf "%s001.wav" "${f%.wav}")
  trap '"'"'exit 0'"'"' INT TERM
  case "$f" in
    *r001*) { printf "hello there\n"; head -c 3200 /dev/zero; } >"$s"
            n=0; while [ $n -lt 600 ]; do head -c 3200 /dev/zero >>"$s"; sleep 0.1; n=$((n + 1)); done ;;
    *) head -c 44 /dev/zero >"$s"; n=0; while [ $n -lt 600 ]; do sleep 0.1; n=$((n + 1)); done ;;
  esac'; }
# slow_whisper SECS: echo_whisper taking SECS to answer, with $TMP/w/busy there while it works
slow_whisper() { echo_whisper
  printf '#!/usr/bin/env bash\n: >"%s/w/busy"; sleep %s\nwhile [ $# -gt 0 ]; do [ "$1" = -f ] && head -n1 "$2" | tr -d "\\000"; shift; done\nrm -f "%s/w/busy"\n' \
    "$TMP" "$1" "$TMP" >"$TMP/w/whisper-cli"; }
# timed VAR CMD...: run CMD, store its output in VAR and the seconds it took in SECS
timed() { local _s; _s=$(date +%s.%N); printf -v "$1" '%s' "$("${@:2}")"; SECS=$(awk -v a="$_s" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }'); }
WAV() { [ -f "$TMP/a.wav" ] || head -c 20000 /dev/zero >"$TMP/a.wav"; echo "$TMP/a.wav"; }

t_whisper_dir_and_voice_model_paths() { setup_voice_cfg; has "$(whisper_dir)" ".local/opt/whisper.cpp-$WHISPER_TAG"
  eq "$(voice_model_field base 2)" ggml-base.en-q8_0.bin; eq "$(voice_model_field tiny 4)" 5bc2b3860aa151a4c6e7bb095e1fcce7cf12c7b020ca08dcec0c6d018bb7dd94
  eq "$(voice_model_field nope 2)" ""; eq "$(voice_model_path)" "$(models_dir)/whisper/ggml-base.en-q8_0.bin"
  kv_set "$ENCY_CONFIG" VOICE_MODEL small; eq "$(voice_model_path)" "$(models_dir)/whisper/ggml-small.en-q8_0.bin"; }

t_cpu_cores_and_voice_default_model() { fake_root arch; printf 'processor\t: 0\nprocessor\t: 1\n' >"$ENCY_ROOT/proc/cpuinfo"
  printf 'MemTotal: 16000000 kB\n' >"$ENCY_ROOT/proc/meminfo"; eq "$(cpu_cores)" 2; eq "$(voice_default_model)" tiny
  for i in 2 3 4 5 6 7; do printf 'processor\t: %s\n' $i >>"$ENCY_ROOT/proc/cpuinfo"; done; eq "$(cpu_cores)" 8; eq "$(voice_default_model)" base
  printf 'MemTotal: 2000000 kB\n' >"$ENCY_ROOT/proc/meminfo"; eq "$(voice_default_model)" tiny
  rm "$ENCY_ROOT/proc/cpuinfo"; [ "$(cpu_cores)" -ge 1 ]; }

t_ask_voice_answers() { ENCY_CONFIG="$TMP/a.env"; : >"$ENCY_CONFIG"; ENCY_YES=1; ask_voice; eq "$(cfg VOICE)" no
  ENCY_YES=0; ENCY_PLAIN=1; fake_root arch; printf 'processor\t: 0\n%.0s' 1 2 3 4 5 6 7 8 >"$ENCY_ROOT/proc/cpuinfo"; printf 'MemTotal: 16000000 kB\n' >"$ENCY_ROOT/proc/meminfo"
  # voice on, the default voice: two questions; every voice, dictation and replies, the default model
  hide superwhisper; menu=$(printf 'y\n\n' | ask_voice 2>&1 >/dev/null); eq "$(cfg VOICE)" yes
  eq "$(cfg VOICE_DICTATION)" yes; eq "$(cfg VOICE_SPEAK)" yes; eq "$(cfg VOICE_PRESETS)" ""; eq "$(cfg VOICE_PRESET)" robot
  eq "$(cfg VOICE_MODEL)" base; eq "$(cfg VOICE_STT)" auto; has "$menu" "DECtalk"
  case "$menu" in *ggml-*|*"Subjects you dictate"*|*"Voices to install"*|*"Name your"*) echo "a question that was removed is still asked"; return 1 ;; esac
  # the answers are the next defaults; another voice; Superwhisper is offered only when installed
  stub superwhisper 'exit 0'; have() { command -v "$1" >/dev/null 2>&1; }
  printf 'y\nhal\ny\n' | ask_voice 2>/dev/null; eq "$(cfg VOICE_PRESET)" hal; eq "$(cfg VOICE_STT)" superwhisper
  printf 'n\n' | ask_voice 2>/dev/null; eq "$(cfg VOICE)" no; }

t_seed_voice_settings_only_once() { setup_voice_cfg; local a="$HOME/.config/cos"
  kv_set "$ENCY_CONFIG" VOICE_PRESET hal; seed_voice_settings; eq "$(pi_json "$a/voice.json" '(d["speak"], d["preset"], d["wake"])')" "(True, 'hal', True)"
  printf '{"speak": false, "preset": "dalek"}\n' >"$a/voice.json"; seed_voice_settings; eq "$(pi_json "$a/voice.json" 'd["preset"]')" dalek
  rm "$a/voice.json"; ENCY_DRY_RUN=1; has "$(seed_voice_settings 2>&1)" "first voice settings"; [ ! -e "$a/voice.json" ]
  ENCY_DRY_RUN=0; kv_set "$ENCY_CONFIG" VOICE_DICTATION no; eq "$(feature_json dictation)" false; eq "$(feature_json speak)" true
  seed_voice_settings; eq "$(pi_json "$a/voice.json" 'd["wake"]')" False                     # no recognizer: no wake word
  kv_has "$ENCY_CONFIG" VOICE; fails kv_has "$ENCY_CONFIG" NOPE; }

t_wizard_and_packages_include_voice() { ENCY_YES=1; ENCY_CONFIG="$TMP/a.env"; laptop
  wizard 2>/dev/null; eq "$(kv_get "$ENCY_CONFIG" VOICE)" no
  setup_voice_cfg; fake_root arch; stub sudo 'echo "$@" >>"$TMP/sudo"'; stub pacman 'shift; printf "%s\n" "$@"; exit 127'
  step_packages 2>/dev/null; has "$(cat "$TMP/sudo")" "pacman -S --needed --noconfirm base-devel"; has "$(cat "$TMP/sudo")" "espeak-ng sox"
  eq "$(pkg_list debian voice-packages.tsv)" "espeak-ng sox libsox-fmt-all"
  kv_set "$ENCY_CONFIG" VOICE no; : >"$TMP/sudo"; step_packages 2>/dev/null; case "$(cat "$TMP/sudo")" in *espeak*) echo "voice packages without VOICE"; return 1 ;; esac; }

t_write_env_voice_settings() { setup_voice_cfg; write_env; . "$ENCY_ENV"; eq "$VOICE_STT" auto; eq "$VOICE_WHISPER_DIR" "$(whisper_dir)"
  eq "$VOICE_MODEL" "$(models_dir)/whisper/ggml-base.en-q8_0.bin"; eq "$VOICE_VAD" "$(models_dir)/whisper/ggml-silero-v6.2.0.bin"
  kv_set "$ENCY_CONFIG" VOICE no; write_env
  case "$(cat "$ENCY_ENV")" in *VOICE*) echo "voice settings without VOICE"; return 1 ;; esac; }

t_step_stamp_reruns_voice_when_answers_change() { setup_voice_cfg; has "$(step_stamp voice)" "done:yes::::::base:auto:"; eq "$(step_stamp verify)" done; has "$(step_stamp files)" "done:yes:$(desktop_wanted):qwen35-4b:skip:skip:skip:"
  mark_done voice; kv_set "$ENCY_CONFIG" VOICE_PRESETS "robot hal"; fails step_done voice
  mark_done voice; kv_set "$ENCY_CONFIG" VOICE_DOMAINS "maths"; fails step_done voice
  mark_done voice; step_done voice; kv_set "$ENCY_CONFIG" VOICE_MODEL small; fails step_done voice
  # a changed voice file in the repo (e.g. after git pull) also redoes the step
  mark_done voice; step_done voice; mkdir -p "$TMP/repo"; cp -a "$ENCY_REPO/manifests" "$TMP/repo/"; local real=$ENCY_REPO; ENCY_REPO="$TMP/repo"
  mark_done voice; echo "# changed" >>"$ENCY_REPO/manifests/voices.tsv"; fails step_done voice; ENCY_REPO=$real
  mark_done voice; kv_set "$ENCY_CONFIG" VOICE no; fails step_done voice
  kv_set "$ENCY_STATE" step_voice done; fails step_done voice; mark_done files; step_done files; }

t_remove_voice_files_and_step_files_respect_voice_off() { setup_voice_cfg; step_files 2>/dev/null
  [ -f "$HOME/.local/share/cos/agent/extensions/voice/index.ts" ]; [ -x "$HOME/.local/bin/cos-voice" ]
  kv_set "$ENCY_CONFIG" VOICE no; step_files 2>/dev/null; [ ! -e "$HOME/.local/share/cos/agent/extensions/voice" ]; [ ! -e "$HOME/.local/bin/cos-voice" ]
  [ -x "$HOME/.local/bin/qwen-server" ]; remove_voice_files 2>/dev/null
  mkdir -p "$HOME/.local/share/cos/agent/extensions/voice"; ENCY_DRY_RUN=1; has "$(remove_voice_files 2>&1)" "rm -rf"; [ -d "$HOME/.local/share/cos/agent/extensions/voice" ]; }

t_step_voice_on_off_and_superwhisper() { setup_voice_cfg; kv_set "$ENCY_CONFIG" VOICE no; has "$(step_voice 2>&1)" "skipping voice"
  kv_set "$ENCY_CONFIG" VOICE yes; ENCY_DRY_RUN=1; out=$(step_voice 2>&1); has "$out" "git clone --depth 1 --branch $WHISPER_TAG"; has "$out" "-DBUILD_SHARED_LIBS=OFF"
  has "$out" "-DGGML_CUDA=OFF"; has "$out" "--target whisper-cli"; has "$out" "ggml-base.en-q8_0.bin"; has "$out" "ggml-silero-v6.2.0.bin"; has "$out" voices.tsv
  # voice on, with superwhisper: extension and engine (step_files) and presets installed, whisper.cpp not built, env written
  ENCY_DRY_RUN=0; kv_set "$ENCY_CONFIG" VOICE_STT superwhisper; step_files 2>/dev/null; out=$(step_voice 2>&1)
  has "$out" "Superwhisper (whisper.cpp not built)"
  [ -f "$HOME/.local/share/cos-voice/voices.tsv" ]; [ -f "$HOME/.local/share/cos-voice/vocab/chemistry.txt" ]
  [ -f "$HOME/.local/share/cos/agent/extensions/voice/index.ts" ]; [ -f "$HOME/.local/share/cos/agent/extensions/voice/speech-text.ts" ]; [ -x "$HOME/.local/bin/cos-voice" ]
  has "$(cat "$ENCY_ENV")" 'VOICE_STT="superwhisper"'
  # voice off again: everything Pi-facing goes, env loses the VOICE_* lines
  kv_set "$ENCY_CONFIG" VOICE no; has "$(step_voice 2>&1)" "no voice extension in Pi"; [ ! -e "$HOME/.local/share/cos/agent/extensions/voice" ]
  case "$(cat "$ENCY_ENV")" in *VOICE*) echo "env still has voice settings"; return 1 ;; esac; }

t_step_voice_build_failure_and_model() { setup_voice_cfg; stub espeak-ng 'exit 0'; stub sox 'exit 0'; stub git 'exit 1'; fails step_voice
  local d; d=$(whisper_dir); mkdir -p "$d"; printf '#!/bin/sh\n' >"$d/whisper-cli"; chmod +x "$d/whisper-cli"
  mkdir -p "$TMP/seed"; echo model >"$TMP/seed/ggml-base.en-q8_0.bin"; echo vad >"$TMP/seed/ggml-silero-v6.2.0.bin"; ENCY_SEED_DIR="$TMP/seed"; sha_ok() { return 0; }
  out=$(step_voice 2>&1); has "$out" "ok: whisper.cpp"; [ -f "$(voice_model_path)" ]; [ -f "$(models_dir)/whisper/ggml-silero-v6.2.0.bin" ]
  kv_set "$ENCY_CONFIG" VOICE_MODEL bogus; has "$(step_voice 2>&1 || true)" "unknown speech model"; fails step_voice
  kv_set "$ENCY_CONFIG" VOICE_MODEL vad; fails step_voice; }

t_step_verify_runs_voice_selftest() { setup_voice_cfg; ENCY_DRY_RUN=1; has "$(step_verify 2>&1)" "cos-voice selftest"
  ENCY_DRY_RUN=0; mkdir -p "$HOME/.local/bin"; printf '#!/bin/sh\nexit 0\n' >"$HOME/.local/bin/qwen-server"; stub curl 'exit 0'
  printf '#!/bin/sh\necho FAIL; exit 1\n' >"$HOME/.local/bin/cos-voice"; chmod +x "$HOME/.local/bin/"*
  has "$(step_verify 2>&1)" "voice selftest failed"; }

t_ency_voice_usage_presets_status() { has "$(ev 2>&1 || true)" "cos-voice listen"; fails ev
  out=$(ev presets); has "$out" "robot	classic"; has "$out" dalek; has "$out" mainframe; eq "$(ev presets | wc -l)" 15
  out=$(VOICE_STT=whisper ev status); has "$out" "stt=none"; fake_whisper hi; has "$(ev status)" "stt=whisper"
  unset VOICE_WHISPER_DIR VOICE_MODEL; stub superwhisper 'echo "  from superwhisper  "'
  has "$(ev status)" "stt=superwhisper"; eq "$(ev transcribe "$(WAV)")" "from superwhisper"; }

t_ency_voice_presets_hear() { unstub sox
  stub espeak-ng 'for a; do [ "${p:-}" = -w ] && printf RIFF >"$a"; p=$a; done'
  fake_whisper "The quick brown fox jumps over the lazy dog."; local out
  out=$(ev presets --hear); has "$out" "ok    robot      9/9 words"; eq "$(printf '%s\n' "$out" | grep -c '^ok ')" 15
  fake_whisper "nothing"; fails ev presets --hear; has "$(ev presets --hear || true)" "FAIL  robot      0/9 words: nothing"; }

t_ency_voice_transcribe_cleans_output() { fake_whisper " [BLANK_AUDIO]  Hello (wind) world. *cough* "; eq "$(ev transcribe "$(WAV)")" "Hello world."
  fake_whisper " . "; eq "$(ev transcribe "$(WAV)")" ""; fails ev transcribe "$TMP/missing.wav"; fails ev transcribe
  unset VOICE_WHISPER_DIR VOICE_MODEL; unstub superwhisper; out=$(ev transcribe "$(WAV)" 2>&1 || true); has "$out" "no speech recognizer"; }

t_ency_voice_say_presets_and_effects() { stub espeak-ng 'echo "espeak $*" >>"$TMP/said"; case " $* " in *" --stdout "*) printf RIFF;; esac'
  unstub sox; ev say hello there; has "$(cat "$TMP/said")" "-v en+robosoft8 -s 165 -p 40 -a 60 -- hello there"
  : >"$TMP/said"; echo "from stdin" | VOICE_SPEED=200 ev say --preset klatt; has "$(cat "$TMP/said")" "-v en+klatt4 -s 200 -p 45 -a 60 -- from stdin"
  stub sox 'exit 0'; stub play 'echo "play $*" >>"$TMP/said"; cat >/dev/null'

  : >"$TMP/said"; ev say --preset dalek exterminate; has "$(cat "$TMP/said")" "--stdout -- exterminate"
  has "$(cat "$TMP/said")" "play -V1 -q -t wav - vol 0.6 overdrive 6 synth sine amod 30 50 gain -n -3"
  has "$(ev log)" "from stdin"; eq "$(ev log 1 | cut -f2)" exterminate
  fails ev say --preset nope hi; : >"$TMP/said"; ev say "   "; eq "$(cat "$TMP/said")" ""; unstub espeak-ng; fails ev say hi; }

t_ency_voice_stop_kills_speech() { stub espeak-ng 'sleep 30'; unstub sox
  ev say "a long sentence" & local p=$!
  for _ in $(seq 50); do [ -f "$TMP/state/cos-voice/say.pid" ] && pgrep -P "$(cat "$TMP/state/cos-voice/say.pid")" >/dev/null && break; sleep 0.1; done
  has "$(ev status)" "speaking=yes"; ev stop; wait "$p" || true
  has "$(ev status)" "speaking=no"; ! pgrep -f "sleep 30" -P "$p" >/dev/null
  # killed directly (as a parent process would): the player must not be orphaned
  stub sox 'exit 0'; stub play 'echo $$ >"$TMP/player.pid"; exec sleep 30'; stub espeak-ng 'printf RIFF'
  ev say "another sentence" & p=$!
  for _ in $(seq 50); do [ -s "$TMP/player.pid" ] && break; sleep 0.1; done
  local player; player=$(cat "$TMP/player.pid"); [ -n "$player" ]
  kill "$(cat "$TMP/state/cos-voice/say.pid")"; wait "$p" || true      # the engine process, as Pi would kill it
  for _ in $(seq 20); do kill -0 "$player" 2>/dev/null || break; sleep 0.1; done
  if kill -0 "$player" 2>/dev/null; then kill "$player"; echo "player orphaned after kill"; return 1; fi; }

t_ency_voice_listen_stops_at_a_pause() { echo_whisper; fake_rec; local out
  export VOICE_SEGMENT=0.2 VOICE_PAUSE=0.8
  # the default: two sentences with a short pause between them, then a long pause ends it
  SEGS="turn on the LED.|Then wait." GAP=0.3 timed out ev listen; eq "$out" "turn on the LED. Then wait."
  awk -v s="$SECS" 'BEGIN { exit !(s < 2.5) }' || { echo "pause took ${SECS}s"; return 1; }
  # a stop phrase ends it at once, without the long pause
  SEGS="Add a header. Send it.|never heard" GAP=0.3 VOICE_PAUSE=5 timed out ev listen; eq "$out" "Add a header. Send it."
  awk -v s="$SECS" 'BEGIN { exit !(s < 2) }' || { echo "stop phrase took ${SECS}s"; return 1; }
  # phrase: pauses do not end it, a stop phrase does
  SEGS="first part|second part, stop listening." GAP=1.2 timed out ev listen --stop phrase; eq "$out" "first part second part, stop listening."
  # nothing said: --wait gives up
  SEGS="" timed out ev listen --wait 0.5; eq "$out" ""; awk -v s="$SECS" 'BEGIN { exit !(s < 2) }' || { echo "wait took ${SECS}s"; return 1; }
  fails ev listen --stop never; unset VOICE_SEGMENT VOICE_PAUSE; }

t_ency_voice_listen_finish_and_cancel() { echo_whisper; fake_rec; local p
  # key: only finish ends it, even after a stop phrase and a long pause (--no-autostop is the same)
  for opt in "--stop key" --no-autostop; do
    # shellcheck disable=SC2086
    SEGS="a|stop listening" VOICE_SEGMENT=0.2 VOICE_PAUSE=0.4 ev listen $opt >"$TMP/out" & p=$!
    sleep 1.5; has "$(ev status)" "listening=yes"; fails ev listen
    ev finish; wait "$p"; eq "$(cat "$TMP/out")" "a stop listening"; done
  SEGS="hello" GAP=5 ev listen & p=$!
  for _ in $(seq 50); do [ -f "$TMP/state/cos-voice/rec.pid" ] && break; sleep 0.1; done
  ev stop; local rc=0; wait "$p" || rc=$?; eq "$rc" 130
  stub rec 'for a; do case $a in *.wav) : >"${a%.wav}001.wav";; esac; done'; eq "$(ev listen)" ""   # too short: nothing said
  fails ev listen --bogus; unset VOICE_WHISPER_DIR VOICE_MODEL; unstub superwhisper; fails ev listen; }

t_ency_voice_listen_capped_segments_still_end() { echo_whisper; fake_rec; local out
  export VOICE_SEGMENT=0.2 VOICE_PAUSE=0.8 VOICE_MAX_SEG=0.5
  # phrase mode with a room louder than the level (sox hears no pause, no segment closes): the cap closes each
  # segment and restarts the recorder, so a stop phrase is still honoured and --max still bounds the dictation
  SEGS="hello there" GROW=1 timed out ev listen --stop phrase --max 3; eq "$out" "hello there"
  awk -v s="$SECS" 'BEGIN { exit !(s < 6) }' || { echo "capped dictation took ${SECS}s"; return 1; }
  SEGS="check the capacitor. stop listening." GROW=1 timed out ev listen --stop phrase --max 30
  eq "$out" "check the capacitor. stop listening."
  awk -v s="$SECS" 'BEGIN { exit !(s < 3) }' || { echo "stop phrase took ${SECS}s"; return 1; }
  unset VOICE_SEGMENT VOICE_PAUSE VOICE_MAX_SEG; }

t_ency_voice_listen_cancelled_through_its_process_group_stops_the_recorder() { echo_whisper; fake_rec; local leader
  # Pi cancels a recording by signalling the process group cos-voice leads; the recorder must stop with it, not
  # record on until --max where neither stop nor finish can reach it
  ev_detached listen --stop key --max 60 >/dev/null 2>&1 &
  for _ in $(seq 50); do [ -f "$TMP/state/cos-voice/rec.pid" ] && break; sleep 0.1; done
  leader=$(cat "$TMP/state/cos-voice/listen.pid"); kill -TERM -- "-$leader"
  for _ in $(seq 30); do pgrep -f "$TMP/bin/rec" >/dev/null || break; sleep 0.1; done
  if pgrep -f "$TMP/bin/rec" >/dev/null; then pkill -f "$TMP/bin/rec"; echo "the recorder outlived its cancelled listen"; return 1; fi
  unset VOICE_WHISPER_DIR VOICE_MODEL; }

t_ency_voice_finish_between_two_recorders_ends_the_dictation() { capped_rec; slow_whisper 1; local p
  # the first part is capped and transcribed before the recorder restarts: finish in that gap, with no recorder to
  # stop, still ends the dictation there
  VOICE_MAX_SEG=0.5 ev listen --stop key --max 30 >"$TMP/out" & p=$!
  for _ in $(seq 50); do [ -f "$TMP/w/busy" ] && break; sleep 0.1; done
  [ -f "$TMP/w/busy" ] || { echo "the capped part was never transcribed"; return 1; }
  [ ! -f "$TMP/state/cos-voice/rec.pid" ] || { echo "a recorder runs while the capped part is transcribed"; return 1; }
  ev finish
  for _ in $(seq 40); do kill -0 "$p" 2>/dev/null || break; sleep 0.1; done
  if kill -0 "$p" 2>/dev/null; then ev finish; wait "$p" || true; echo "finish between two recorders was lost"; return 1; fi
  wait "$p"; eq "$(cat "$TMP/out")" "hello there"
  [ ! -d "$TMP/state/cos-voice/seg/r002" ] || { echo "a recorder was started after finish"; return 1; }
  unset VOICE_WHISPER_DIR VOICE_MODEL; }

t_ency_voice_listen_keeps_to_max_after_a_capped_segment() { capped_rec; slow_whisper 1.5; local out
  # capped at 0.4 s and transcribed for 1.5 s: the restarted recorder gets what is left of --max 3, not 3 s more
  VOICE_MAX_SEG=0.5 timed out ev listen --stop key --max 3; eq "$out" "hello there"
  awk -v s="$SECS" 'BEGIN { exit !(s < 4.2) }' || { echo "listen --max 3 took ${SECS}s"; return 1; }
  unset VOICE_WHISPER_DIR VOICE_MODEL; }

t_ency_voice_clear_and_delete_that_end_a_recording_only_on_their_own() { echo_whisper; fake_rec; local out
  export VOICE_SEGMENT=0.2
  # in phrase mode only a stop phrase ends it: after other words "delete that" belongs to the request ...
  SEGS="the temp file in tmp, delete that.|stop listening." GAP=0.3 timed out ev listen --stop phrase
  eq "$out" "the temp file in tmp, delete that. stop listening."
  # ... while on its own it takes the last dictation back, and "scratch that" drops this one wherever it ends a part
  SEGS="Delete that.|never heard" GAP=0.3 timed out ev listen --stop phrase; eq "$out" "Delete that."
  SEGS="Clear that|never heard" GAP=0.3 timed out ev listen --stop phrase; eq "$out" "Clear that"
  SEGS="turn on the LED, scratch that.|never heard" GAP=0.3 timed out ev listen --stop phrase
  eq "$out" "turn on the LED, scratch that."
  unset VOICE_SEGMENT VOICE_WHISPER_DIR VOICE_MODEL; }

t_ency_voice_listen_skips_an_unreadable_segment() { fake_rec; mkdir -p "$TMP/w"; local out rc
  # a whisper-cli that cannot read a segment starting with BAD (a recording cut off by a restart of the recorder)
  printf '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = -f ] && { t=$(head -n1 "$2" | tr -d "\\000"); [ "${t#BAD}" = "$t" ] || { echo "failed to read audio" >&2; exit 11; }; echo "$t"; }; shift; done\n' >"$TMP/w/whisper-cli"
  chmod +x "$TMP/w/whisper-cli"; : >"$TMP/w/model.bin"; export VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/model.bin" VOICE_SEGMENT=0.2
  unstub sox; out=$(SEGS="BAD one|Skynet, what time is it?" GAP=0.3 ev listen 2>/dev/null); eq "$out" "Skynet, what time is it?"
  # three unreadable segments in a row: recognition itself is broken, and listen says so
  rc=0; out=$(SEGS="BAD one|BAD two|BAD three|never heard" GAP=0.3 ev listen 2>&1) || rc=$?; eq "$rc" 1; has "$out" "speech recognition failed (exit 11)"
  unset VOICE_WHISPER_DIR VOICE_MODEL VOICE_SEGMENT; }

t_ency_voice_transcribe_repairs_an_unclosed_recording() { mkdir -p "$TMP/w"; local out
  # whisper rejects the file as recorded (header length 0); sox rebuilds the header and the copy is read
  printf '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = -f ] && case $2 in *.fixed.wav) echo repaired;; *) exit 11;; esac; shift; done\n' >"$TMP/w/whisper-cli"
  chmod +x "$TMP/w/whisper-cli"; : >"$TMP/w/model.bin"
  stub sox 'cp "$3" "$4"'
  out=$(VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/model.bin" ev transcribe "$(WAV)"); eq "$out" "repaired"
  [ ! -e "$(WAV).fixed.wav" ] || { echo "repaired copy left behind"; return 1; }
  # no sox: the failure is reported
  unstub sox; rc=0; VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/model.bin" ev transcribe "$(WAV)" >/dev/null 2>&1 || rc=$?; eq "$rc" 1; }

t_ency_voice_keeps_the_first_sound_of_a_phrase() { command -v sox >/dev/null || return 0; mkdir -p "$TMP/w"; local sox out f
  sox=$(command -v sox)
  # a microphone that hears 1 s of quiet, then 1 s of sound that starts the way speech does, in short bursts (the
  # hiss of the "S" in "Skynet"), then quiet. The real sox splits it as the recorder does; the recognizer reports
  # how much of the sound it was given. A longer onset than VOICE_ONSET's default kept only 0.72 s of it.
  "$sox" -n -r 16000 -c 1 -b 16 "$TMP/quiet.wav" trim 0 1; "$sox" -n -r 16000 -c 1 -b 16 "$TMP/gap.wav" trim 0 0.03
  "$sox" -n -r 16000 -c 1 -b 16 "$TMP/burst.wav" synth 0.03 whitenoise vol 0.3
  "$sox" -n -r 16000 -c 1 -b 16 "$TMP/vowel.wav" synth 0.7 sine 440; "$sox" -n -r 16000 -c 1 -b 16 "$TMP/after.wav" trim 0 3
  set -- "$TMP/quiet.wav"; for f in 1 2 3 4 5; do set -- "$@" "$TMP/burst.wav" "$TMP/gap.wav"; done
  "$sox" "$@" "$TMP/vowel.wav" "$TMP/after.wav" "$TMP/heard.wav"
  stub rec "shift; exec $sox -q $TMP/heard.wav \"\$@\""
  printf '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = -f ] && %s --i -D "$2"; shift; done\n' "$sox" >"$TMP/w/whisper-cli"
  chmod +x "$TMP/w/whisper-cli"; : >"$TMP/w/model.bin"
  out=$(VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/model.bin" ev listen --stop key)
  awk -v d="$out" 'BEGIN { exit !(d >= 0.97) }' || { echo "the recognizer got ${out}s of a 1 s sound"; return 1; }
  unstub rec; }

t_ency_voice_segments_are_transcribed_with_vad() { fake_rec; mkdir -p "$TMP/w"; local out
  printf '#!/usr/bin/env bash\necho "$*"\n' >"$TMP/w/whisper-cli"; chmod +x "$TMP/w/whisper-cli"; : >"$TMP/w/m.bin"; : >"$TMP/w/vad.bin"
  export VOICE_SEGMENT=0.2
  # the recognizer hears the room tone at the end of a segment as silence, not as invented words after a stop phrase
  out=$(VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/m.bin" VOICE_VAD="$TMP/w/vad.bin" SEGS="a" ev listen)
  has "$out" "--vad -vm $TMP/w/vad.bin"; has "$out" "--vad-speech-pad-ms 200"; unset VOICE_SEGMENT; }

t_ency_voice_listen_records_at_the_set_level() { fake_whisper hi; local out
  stub rec 'trap '"'"'kill $s 2>/dev/null; exit 0'"'"' INT TERM; echo "$*" >"$TMP/recargs"
    for a; do case $a in *.wav) f=$a;; esac; done; head -c 44 /dev/zero >"${f%.wav}001.wav"; sleep 30 & s=$!; wait'
  out=$(ev listen --wait 0.6); has "$(cat "$TMP/recargs")" "silence 1 0.02 1% 1 0.8 1%"
  # a level set by hand is what the recorder gets, unchanged
  VOICE_LEVEL=5%; export VOICE_LEVEL; out=$(ev listen --wait 0.6); has "$(cat "$TMP/recargs")" "silence 1 0.02 5% 1 0.8 5%"
  unset VOICE_WHISPER_DIR VOICE_MODEL VOICE_LEVEL; }

t_ency_voice_selftest() { stub espeak-ng 'for a; do [ "$p" = -w ] && printf RIFF >"$a"; p=$a; done'; unstub sox
  fake_whisper "The quick brown fox jumps over the lazy dog."
  out=$(ev selftest); has "$out" "ok: recognized 9 of 9 words"; has "$out" "ok    robot"
  fake_whisper "the quick brown cat"; out=$(ev selftest || true); has "$out" "FAIL: recognized"; fails ev selftest
  unstub espeak-ng; has "$(ev selftest || true)" "espeak-ng is not installed"; }

t_ency_voice_failures_are_reported() {
  # whisper gets VAD and non-speech suppression; a crash is an error with its message, not an empty transcript
  mkdir -p "$TMP/w"; printf '#!/usr/bin/env bash\necho "$*"\n' >"$TMP/w/whisper-cli"; chmod +x "$TMP/w/whisper-cli"; : >"$TMP/w/m.bin"; : >"$TMP/w/vad.bin"
  out=$(VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/m.bin" VOICE_VAD="$TMP/w/vad.bin" ev transcribe "$(WAV)"); has "$out" "-sns"; has "$out" "--vad -vm $TMP/w/vad.bin"
  has "$out" "-ac 768"                                     # a short clip still gets a 15 s window
  head -c 640044 /dev/zero >"$TMP/long.wav"; has "$(VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/m.bin" ev transcribe "$TMP/long.wav")" "-ac 1128"
  has "$(VOICE_AUDIO_CTX=0 VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/m.bin" ev transcribe "$(WAV)")" "-ac 0"
  printf '#!/usr/bin/env bash\necho "failed to load model" >&2; exit 3\n' >"$TMP/w/whisper-cli"
  rc=0; out=$(VOICE_WHISPER_DIR="$TMP/w" VOICE_MODEL="$TMP/w/m.bin" ev transcribe "$(WAV)" 2>&1) || rc=$?; eq "$rc" 1; has "$out" "speech recognition failed (exit 3): failed to load model"
  # a recorder that cannot open the microphone
  fake_whisper hi; stub rec 'echo "rec FAIL formats: can'"'"'t open input device" >&2; exit 2'
  rc=0; out=$(ev listen 2>&1) || rc=$?; eq "$rc" 3; has "$out" "recording failed (exit 2): rec FAIL"; has "$out" "check the microphone"
  # playback that fails (no audio device) is exit 5 with the reason; the speaker lock is released
  stub espeak-ng 'printf RIFF'; stub sox 'exit 0'; stub play 'cat >/dev/null; echo "no default audio device" >&2; exit 1'
  rc=0; out=$(ev say hello 2>&1) || rc=$?; eq "$rc" 5; has "$out" "playback failed"; has "$out" "no default audio device"
  stub play 'cat >/dev/null'; ev say hello; }

t_voice_node_tests() { have node || { echo "node not installed: skipping the TypeScript tests" >&2; return 0; }
  out=$(node --test "$ENCY_REPO/tests/speech_text.test.ts" "$ENCY_REPO/tests/voice_extension.test.ts" 2>&1) || { echo "$out"; return 1; }
  has "$out" "fail 0"; }

t_voice_features_presets_and_env() { setup_voice_cfg; eq "$(voice_feature dictation)" yes; eq "$(voice_feature speak)" yes   # older answers: both
  eq "$(voice_default_preset)" robot; voice_presets_file "$TMP/v.tsv"; cmp -s "$TMP/v.tsv" "$ENCY_REPO/manifests/voices.tsv"
  kv_set "$ENCY_CONFIG" VOICE_PRESETS "hal dalek"; eq "$(voice_default_preset)" hal; kv_set "$ENCY_CONFIG" VOICE_PRESET dalek; eq "$(voice_default_preset)" dalek
  voice_presets_file "$TMP/v.tsv"; eq "$(grep -v '^#' "$TMP/v.tsv" | cut -f1 | tr '\n' ' ')" "hal dalek "; grep -q '^#' "$TMP/v.tsv"
  kv_set "$ENCY_CONFIG" VOICE_DICTATION no; kv_set "$ENCY_CONFIG" VOICE_SPEAK yes; eq "$(voice_feature dictation)" no
  write_env; . "$ENCY_ENV"; eq "$VOICE_STT" none; eq "${VOICE_DEFAULT:-unset}" unset; eq "$VOICE_PRESET" dalek; eq "$VOICE_DOMAINS" "electronics embedded computing"
  kv_set "$ENCY_CONFIG" VOICE_DOMAINS "maths physics"; eq "$(voice_domains)" "maths physics"
  kv_set "$ENCY_CONFIG" VOICE_SPEAK no; kv_set "$ENCY_CONFIG" VOICE_DICTATION yes; write_env; . "$ENCY_ENV"; eq "$VOICE_STT" auto
  ENCY_DRY_RUN=1; has "$(voice_presets_file "$TMP/w.tsv" 2>&1)" "voices: hal dalek"; [ ! -f "$TMP/w.tsv" ]; ENCY_DRY_RUN=0
  kv_set "$ENCY_CONFIG" VOICE no; eq "$(voice_feature speak)" no; }

t_step_voice_without_dictation_skips_whisper() { setup_voice_cfg; kv_set "$ENCY_CONFIG" VOICE_DICTATION no; ENCY_DRY_RUN=1
  out=$(step_voice 2>&1); has "$out" "dictation not chosen"; case "$out" in *"git clone"*) echo "whisper built without dictation"; return 1 ;; esac
  # the engine: no dictation, but the voice still checks out
  stub espeak-ng 'for a; do [ "${p:-}" = -w ] && : >"$a"; p=$a; done; exit 0'; stub sox 'exit 0'; stub play 'exit 0'
  out=$(VOICE_STT=none ev selftest 2>&1 || true); has "$out" "dictation is not installed: checking the voice only"; has "$out" "robot"
  case "$out" in *"speech recognition"*|*"recognized"*) echo "recognition ran without dictation"; return 1 ;; esac
  out=$(VOICE_STT=none ev transcribe "$(WAV)" 2>&1 || true); has "$out" "tick Dictation"; }

t_ency_voice_prompt_follows_the_conversation() { local p
  p=$(VOICE_CONTEXT="$TMP/none" ev prompt); has "$p" "Glossary: "; has "$p" ESP32; has "$p" MOSFET; has "$p" malloc
  [ ${#p} -le 600 ] || { echo "prompt too long: ${#p}"; return 1; }
  # the conversation decides the domains, and the terms it uses come last
  echo "Explain enzyme kinetics and the Michaelis-Menten equation for a substrate" >"$TMP/ctx"
  p=$(VOICE_CONTEXT="$TMP/ctx" ev prompt); has "$p" "oxidative phosphorylation"; case "$p" in *ESP32*) echo "embedded terms in a biology prompt"; return 1 ;; esac
  case "$p" in *"Michaelis-Menten."|*"substrate."|*"enzyme kinetics.") ;; *) echo "conversation terms are not last: ${p: -80}"; return 1 ;; esac
  p=$(VOICE_DOMAINS=chemistry VOICE_CONTEXT="$TMP/none" ev prompt); has "$p" stoichiometry; case "$p" in *ESP32*) echo "unrequested domain"; return 1 ;; esac
  eq "$(VOICE_PROMPT="fixed words" ev prompt)" "fixed words"; eq "$(VOICE_PROMPT=none ev prompt)" ""
  # every vocabulary file parses into terms, and none repeats within a file
  for f in "$ENCY_REPO"/manifests/voice-vocab/*.txt; do head -n1 "$f" | grep -q '^# [a-z]*: ' || { echo "no description in $f"; return 1; }
    d=$(grep -v '^#' "$f" | tr ',' '\n' | sed 's/^ *//; s/ *$//' | grep . | sort | uniq -d); [ -z "$d" ] || { echo "repeated in $f: $d"; return 1; }; done; }
