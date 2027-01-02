#!/usr/bin/env bash
# COS installer: a setup wizard (or --config FILE for unattended installs) for the local Pi AI system.
#   ./install.sh                 wizard
#   ./install.sh --yes           accept every default (no questions)
#   ./install.sh --config F      install from a saved answers file (written by the wizard)
#   ./install.sh --dry-run       show what would happen
#   ./install.sh --seed DIR      copy model/ZIM files from DIR instead of downloading when names match
#   ./install.sh --no-probe      choose the models from the detected hardware, without measuring its speed
#   ./install.sh check           hardware report only
#   The wizard can reuse an existing Kiwix folder and index chosen books instead of downloading everything,
#   and can add voice: push-to-talk dictation and a robot voice for replies (docs/VOICE.md).
if [ -z "${BASH_VERSION:-}" ]; then command -v bash >/dev/null 2>&1 && exec bash "$0" "$@"; echo "COS needs bash (e.g. apk add bash)"; exit 1; fi
set -Eeuo pipefail
ENCY_REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
for _ency_lib in core sys ui fetch catalog steps; do . "$ENCY_REPO/lib/$_ency_lib.sh"; done
. "$ENCY_REPO/manifests/versions.env"
trap 'log "failed at line $LINENO: $BASH_COMMAND"' ERR

hw_report() {
  local addr ven kind vram cc name n=0
  printf 'System: %s (%s), %s, %s cores%s, %s RAM\nFree disk in %s: %s\nGraphics, best first:\n' \
    "$(os_family)" "$(os_id | awk '{print $1}')" "$(arch)" "$(cpu_cores)" "$(cpu_flag avx2 && echo ', AVX2')" \
    "$(human "$(ram_mib)")" "$HOME" "$(human "$(disk_free_mib "$HOME")")"
  while IFS=$'\t' read -r addr ven kind vram cc name; do
    [ -n "$addr" ] || continue; n=$((n + 1))
    printf '  %d. %s: %s, %s\n' "$n" "$name" "$(gpu_memory_label "$kind" "$vram")" "$(backend_label "$(gpu_backend "$kind" "$cc")")"
  done <<<"$(gpu_list)"
  [ "$n" -gt 0 ] || printf '  none found: the model runs on the CPU\n'
}

# gpu_memory_label KIND VRAM_MIB: "4.0 GB VRAM", "shares RAM" or "VRAM unknown"
gpu_memory_label() {
  if [ "$1" = igpu ]; then echo "built in, shares RAM"
  elif [ "$1" = nvidia ] && [ "$2" = 0 ]; then echo "no NVIDIA driver"
  elif [ "$2" = 0 ]; then echo "VRAM unknown"
  else echo "$(human "$2") VRAM"; fi
}

# wizard: ask everything, write the answers file. Five screens: hardware, assistants, library, voice, options.
wizard() {
  local saved_backend target="$ENCY_CONFIG" work="$ENCY_CONFIG.new.$$" sidecar="$ENCY_CONFIG.books" work_sidecar="$ENCY_CONFIG.new.$$.books"
  # a run that cannot see the graphics card (driver not loaded, a sandbox) must not quietly turn a GPU setup into a CPU one
  saved_backend=$(kv_get "$target" BACKEND)
  if [ -n "$saved_backend" ] && [ "$saved_backend" != cpu ] && [ -z "$(gpu_list)" ] \
    && ! ui_yesno "No graphics card is visible now, but $target runs the model on it ($saved_backend). Switch to the CPU?" n; then
    die "no graphics card found; $target is unchanged. Check the graphics driver and run the installer again."
  fi
  # Ask against a copy seeded with the earlier answers and hand-set keys; the real config is replaced only after the
  # final confirmation (cancelling or failing leaves the original file untouched).
  rm -f "$work" "$work_sidecar"
  if [ -f "$target" ]; then cp "$target" "$work"; else : >"$work"; fi
  [ ! -f "$sidecar" ] || cp "$sidecar" "$work_sidecar"
  ENCY_CONFIG="$work"
  ui_msg "Welcome to COS, the Central Operating System: a local AI assistant with offline Wikipedia, Stack Exchange and checked tools.

$(hw_report)"
  if ! { ask_hardware && ask_models && ask_library && ask_voice && ask_options; }; then
    rm -f "$work" "$work_sidecar"; ENCY_CONFIG="$target"; return 1
  fi
  if ! ui_yesno "$(answers_summary)

Answers saved to $target. Install now?" y; then
    rm -f "$work" "$work_sidecar"; ENCY_CONFIG="$target"
    log "not installing; re-run with --config $target"; exit 0
  fi
  if [ -s "$target" ]; then cp "$target" "$target.bak-$(date +%Y%m%d-%H%M%S)"; fi
  mv -f "$work" "$target"
  if [ -f "$work_sidecar" ]; then mv -f "$work_sidecar" "$sidecar"; fi
  ENCY_CONFIG="$target"
}

# ask_hardware: where the model runs (best device first; see gpu_list for the order). Records GPU, GPU_VENDOR,
# GPU_KIND, BACKEND and VRAM_MIB, the memory the model may use there.
ask_hardware() {
  local args=() addr ven kind vram cc name pick line ram
  local -A by=()
  ram=$(ram_mib)
  while IFS=$'\t' read -r addr ven kind vram cc name; do
    [ -n "$addr" ] || continue
    by[$addr]="$ven	$kind	$vram	$cc	$name"
    args+=("$addr" "$name: $(gpu_memory_label "$kind" "$vram"), $(backend_label "$(gpu_backend "$kind" "$cc")")")
  done <<<"$(gpu_list)"
  args+=(cpu "CPU only: $(cpu_cores) cores, $(human "$ram") RAM (slow)")
  local previous_gpu; previous_gpu=$(cfg GPU)
  [ -n "${previous_gpu:-}" ] && [ -n "${by[$previous_gpu]:-}" ] || previous_gpu=${args[0]}
  pick=$(ui_radio "Run the AI model on (best first)" "$previous_gpu" "${args[@]}") || return 1
  if [ "$pick" != cpu ] && [ -z "${by[$pick]:-}" ]; then warn "unknown choice '$pick'; using the CPU"; pick=cpu; fi
  kv_set "$ENCY_CONFIG" GPU "$pick"
  if [ "$pick" = cpu ]; then
    kv_set "$ENCY_CONFIG" GPU_NAME CPU; kv_set "$ENCY_CONFIG" GPU_VENDOR none; kv_set "$ENCY_CONFIG" GPU_KIND cpu; kv_set "$ENCY_CONFIG" BACKEND cpu
    kv_set "$ENCY_CONFIG" VRAM_MIB 0; return 0
  fi
  IFS=$'\t' read -r ven kind vram cc name <<<"${by[$pick]}"
  kv_set "$ENCY_CONFIG" GPU_NAME "$name"
  if [ "$kind" != igpu ] && [ "$vram" = 0 ]; then
    vram=$(ui_input "How much memory does this GPU have, in MB? (not detected)" 4096)
    case "$vram" in ''|*[!0-9]*) vram=0 ;; esac
  fi
  [ "$kind" = nvidia ] && [ "$cc" = - ] && warn "the NVIDIA driver is not running, so this GPU gets Vulkan; install the driver for CUDA"
  kv_set "$ENCY_CONFIG" GPU_VENDOR "$ven"; kv_set "$ENCY_CONFIG" GPU_KIND "$kind"
  kv_set "$ENCY_CONFIG" BACKEND "$(gpu_backend "$kind" "$cc")"
  kv_set "$ENCY_CONFIG" VRAM_MIB "$(gpu_budget "$kind" "$vram" "$ram")"
}

# slot_name SLOT: the assistant's name in Pi's /model picker
slot_name() {
  case "$1" in core) echo Normal ;; fast) echo "Normal (fast)" ;; abl) echo Abliterated ;; uabl) echo Ultra-abliterated ;; *) echo "$1" ;; esac
}

# est_label ID VRAM: ", ~N tok/s here" once this machine's speed probe ran ("" before)
est_label() {
  local r g c; r=$(probe_result); [ -n "$r" ] || return 0
  read -r g c <<<"$r"; printf ', ~%s tok/s here' "$(est_tps "$1" "$2" "$g" "$c")"
}

# ask_models: tick the assistants for Pi's /model picker; each gets the best model for this machine ("auto": chosen
# when the models step runs, after the speed probe), unless chosen by hand; and the speed the defaults should reach
ask_models() {
  local vram ram slot id args=() chosen i margs mid ms mlabel msize mneed fit_m m def exact t
  local -A prev=()
  vram=$(cfg VRAM_MIB); ram=$(ram_mib)
  for slot in core fast abl uabl; do
    prev[$slot]=$(kv_get "$ENCY_CONFIG" "SLOT_$slot")
    id=$(default_for "$slot" "$vram" "$ram"); [ "$id" != skip ] || continue
    args+=("$slot" "$(slot_name "$slot"): $(cat_field "$id" 3) [$(human "$(cat_field "$id" 4)"), $(fit_label "$(fit "$(cat_field "$id" 4)" "$(cat_field "$id" 5)" "$vram" "$ram")")$(est_label "$id" "$vram")]" \
      "$([ "${prev[$slot]:-}" = skip ] && echo off || echo on)")
  done
  for i in 1 2 3; do
    chosen=$(ui_checklist "Assistants for Pi's /model picker (each is one model download)" "${args[@]}") || return 1
    [ -n "${chosen// /}" ] && break
    ui_msg "Pick at least one assistant."; chosen=core
  done
  for slot in core fast abl uabl; do kv_set "$ENCY_CONFIG" "SLOT_$slot" skip; done
  for slot in $chosen; do kv_set "$ENCY_CONFIG" "SLOT_$slot" auto; done
  t=$(ui_input "Prefer speed: at least how many tokens a second? (the defaults are the strongest models that reach it here)" "$(speed_target)")
  case "$t" in ''|*[!0-9]*|0) t=$SPEED_TARGET_DEFAULT ;; esac
  kv_set "$ENCY_CONFIG" SPEED_TARGET "$t"
  # seed "choose the exact model" from a previous hand-picked model that still fits this machine
  exact=n
  for slot in $chosen; do
    def=${prev[$slot]:-}
    if [ -n "$def" ] && [ "$def" != auto ] && [ "$def" != skip ] && [ "$def" != "$(cfg "SLOT_$slot")" ] \
      && [ -n "$(cat_field "$def" 1)" ] && [ "$(fit "$(cat_field "$def" 4)" "$(cat_field "$def" 5)" "$vram" "$ram")" != no ]; then exact=y; fi
  done
  ui_yesno "Choose the exact model for each assistant? (No = the best fit for this machine)" "$exact" || return 0
  for slot in $chosen; do
    margs=()
    while IFS=$'\t' read -r mid ms mlabel msize mneed _; do
      fit_m=$(fit "$msize" "$mneed" "$vram" "$ram"); [ "$fit_m" = no ] && continue
      margs+=("$mid" "$mlabel [$(human "$msize"), $(fit_label "$fit_m")$(est_label "$mid" "$vram")]")
    done < <(cat_rows)
    def=${prev[$slot]:-}
    [ -n "$def" ] && [ -n "$(cat_field "$def" 1)" ] && [ "$(fit "$(cat_field "$def" 4)" "$(cat_field "$def" 5)" "$vram" "$ram")" != no ] || def=$(cfg "SLOT_$slot")
    m=$(ui_menu "Model for $(slot_name "$slot")" "$def" "${margs[@]}") || return 1
    kv_set "$ENCY_CONFIG" "SLOT_$slot" "$m"
  done
}

# ask_library: the data folder, an existing Kiwix folder and books to index, then the Kiwix downloads
ask_library() {
  local data kiwix_dir books_dir books_def reuse rk rp k _ label def src kiwix_args=() picked old_data
  kiwix_dir=$(pick_dir "Folder that already has Kiwix ZIM files (empty = download from kiwix.org)" "$(cfg KIWIX_DIR)") || return 1
  kv_set "$ENCY_CONFIG" KIWIX_DIR "$kiwix_dir"
  books_def="$(cfg BOOKS_DIR)"
  if [ -z "$books_def" ] && [ "$(ui_mode)" != auto ]; then books_def=$(guess_books_dir "$kiwix_dir") || books_def=""; fi
  books_dir=$(pick_dir "Folder with your books to index (PDF/EPUB/Markdown; empty = skip)" "$books_def") || return 1
  kv_set "$ENCY_CONFIG" BOOKS_DIR "$books_dir"
  if [ -n "$books_dir" ]; then pick_books "$books_dir" "$ENCY_CONFIG.books" || return 1; fi
  old_data=$(cfg DATA_DIR)
  data=$(ui_input "Folder for downloads and search indexes (needs lots of space)" "${ENCY_DATA_DEFAULT:-${old_data:-$HOME/cos-data}}")
  kv_set "$ENCY_CONFIG" DATA_DIR "$(abspath "$data")"

  reuse=$(zim_found "$kiwix_dir")
  if [ -n "$reuse" ]; then
    ui_msg "Reusing the archives already on disk in $kiwix_dir:
$(while IFS=$'\t' read -r rk rp; do printf '  %s: %s\n' "$rk" "$(basename "$rp")"; done <<<"$reuse")"
  fi
  while IFS=$'\t' read -r k _ _ label def; do
    src=$(kiwix_source "$k")
    case "$reuse" in *"$src"$'\t'*) log "reusing existing archive for $label"; continue ;; esac
    kiwix_args+=("$k" "$label" "$def")
  done < <(grep -v '^#' "$ENCY_REPO/manifests/kiwix.tsv")
  if [ ${#kiwix_args[@]} -gt 0 ]; then
    picked=$(ui_checklist "Offline knowledge to download (Kiwix)" "${kiwix_args[@]}") || return 1
    kv_set "$ENCY_CONFIG" KIWIX "$picked"
  else
    kv_set "$ENCY_CONFIG" KIWIX ""
    log "every Kiwix source is already present in $kiwix_dir"
  fi
}

# ask_voice: voice on or off (dictation and spoken replies together, both on the CPU) and the default voice. Every voice is installed (each is
# a few espeak-ng settings); the dictation subjects and the speech model keep their defaults, which an answers file
# can still set (VOICE_DOMAINS, VOICE_MODEL, VOICE_DICTATION, VOICE_SPEAK). Superwhisper is offered when installed.
ask_voice() {
  local args=() n desc def stt=auto vdef=n
  [ "$(kv_get "$ENCY_CONFIG" VOICE)" = yes ] && vdef=y
  if ! ui_yesno "Voice? Talk to the assistant (alt+v, or say its name) and hear its replies. It runs on the CPU, so the GPU stays free for the model." "$vdef"; then
    kv_set "$ENCY_CONFIG" VOICE no; return 0
  fi
  kv_set "$ENCY_CONFIG" VOICE yes
  kv_set "$ENCY_CONFIG" VOICE_DICTATION yes
  kv_set "$ENCY_CONFIG" VOICE_SPEAK yes
  kv_set "$ENCY_CONFIG" VOICE_PRESETS ""
  while IFS=$'\t' read -r n _ _ _ _ desc; do args+=("$n" "$desc"); done < <(grep -v '^#' "$ENCY_REPO/manifests/voices.tsv")
  def=$(ui_radio "Default voice (/voice in Pi changes it)" "$(voice_default_preset)" "${args[@]}") || return 1
  kv_set "$ENCY_CONFIG" VOICE_PRESET "$def"
  [ -n "$(cfg VOICE_MODEL)" ] || kv_set "$ENCY_CONFIG" VOICE_MODEL "$(voice_default_model)"
  local swdef=n; [ "$(kv_get "$ENCY_CONFIG" VOICE_STT)" = superwhisper ] && swdef=y
  if have superwhisper && ui_yesno "Superwhisper is installed. Use it for dictation instead of whisper.cpp?" "$swdef"; then stt=superwhisper; fi
  kv_set "$ENCY_CONFIG" VOICE_STT "$stt"
}

# ask_options: building now the search indexes that do not come prebuilt, and desktop control (ticked by default on an
# Omarchy desktop)
ask_options() {
  local o idx=off desk dev
  local prev_desk; prev_desk=$(kv_get "$ENCY_CONFIG" DESKTOP)
  case "$prev_desk" in yes) desk=on ;; no) desk=off ;; *) desk=$(on_omarchy && echo on || echo off) ;; esac
  [ "$(kv_get "$ENCY_CONFIG" LOOKUP_BUILD)" = yes ] && idx=on
  dev=$([ "$(cfg DEVTOOLS)" = yes ] && echo on || echo off)
  o=$(ui_checklist "Options" \
    index "Build now the search indexes that do not come prebuilt (a Wikipedia without one takes hours; can run later)" "$idx" \
    desktop "Desktop control on Omarchy: open apps, media, volume, brightness, reminders, video and web searches" "$desk" \
    devtools "Developer tools: ESP-IDF v$IDF_VERSION for ESP32 boards, QEMU, ngspice, nasm, cppcheck, RISC-V tools (~4 GB; adds you to the serial-port group)" "$dev") || return 1
  kv_set "$ENCY_CONFIG" LOOKUP_BUILD "$(ticked "$o" index && echo yes || echo no)"
  kv_set "$ENCY_CONFIG" DESKTOP "$(ticked "$o" desktop && echo yes || echo no)"
  kv_set "$ENCY_CONFIG" DEVTOOLS "$(ticked "$o" devtools && echo yes || echo no)"
}

# answers_summary: what will be installed, for the last screen
answers_summary() {
  local slot id a="" v pk
  for slot in core fast abl uabl; do id=$(slot_model "$slot"); [ -n "$id" ] && a="$a
  $(slot_name "$slot"): $(cat_field "$id" 3)"; done
  v=no; [ "$(cfg VOICE)" = yes ] && v="dictation $(voice_feature dictation), spoken replies $(voice_feature speak), default voice $(voice_default_preset)"
  # shellcheck disable=SC2046
  pk=$(pkg_missing "$(os_family)" $(system_packages) | paste -sd' ' -)
  printf 'Model runs on: %s (%s, %s for the model)\nAssistants:%s\nData folder: %s\nKiwix folder: %s\nDownloads: %s\nBooks: %s\nVoice: %s\nDesktop control: %s\nDeveloper tools: %s\nSystem packages to install with sudo: %s\nSearch indexes now: %s' \
    "$(cfg GPU_NAME)" "$(backend_label "$(cfg BACKEND)")" "$(human "$(cfg VRAM_MIB)")" "$a" "$(cfg DATA_DIR)" "$(cfg KIWIX_DIR)" \
    "$(cfg KIWIX)" "$(cfg BOOKS_DIR)" "$v" "$(desktop_wanted)" "$([ "$(cfg DEVTOOLS)" = yes ] && echo yes || echo no)" "${pk:-none}" "$(cfg LOOKUP_BUILD)"
}

# voice_default_model: tiny on small machines (under 4 cores or 4 GB RAM), else base
voice_default_model() { if [ "$(cpu_cores)" -lt 4 ] || [ "$(ram_mib)" -lt 4096 ]; then echo tiny; else echo base; fi; }

# default_for SLOT VRAM RAM [GPU_TPS CPU_TPS]: the catalogue entry the wizard picks for a slot on this machine.
# The slot's tuned model is the heaviest default; larger ones are only chosen by hand ("Choose the exact model").
# With this machine's speed probe (step_probe; or the rates given), each model up to the tuned one that runs here is
# estimated (est_tps): the strongest (largest) that reaches the speed target is chosen, an MTP build before one the
# same size without; when none reaches it, the fastest; when none runs here or none can be estimated, the smallest.
# Without a probe (offline, --no-probe, or before llama.cpp is installed) the rule is the detected hardware alone: the
# tuned model when it fits the GPU, else the largest that fits the GPU, else the smallest.
default_for() {
  local tuned="" tsize=0 best="" bsize=0 small="" ssize=0 id s size need tpl file url mtp rates g c target est
  local reach="" rsize=0 rmtp="" fast="" fest=-1
  rates=${4:+$4 ${5:-0}}; [ -n "$rates" ] || rates=$(probe_result)
  while IFS=$'\t' read -r id s _ size need _ file url _ tpl _ _; do
    [ "$s" = "$1" ] || continue
    [ "$url" != - ] || [ -f "${ENCY_SEED_DIR:-/nonexistent}/$(basename "$file")" ] || continue   # seed-only models need --seed
    [ "$tpl" = "profiles/$1" ] && [ "$(fit "$size" "$need" "$2" "$3")" != no ] && { tuned=$id; tsize=$size; }
  done < <(cat_rows)
  [ -n "$rates" ] && target=$(speed_target)
  while IFS=$'\t' read -r id s _ size need _ file url _ tpl _ mtp; do
    [ "$s" = "$1" ] || continue
    [ "$url" != - ] || [ -f "${ENCY_SEED_DIR:-/nonexistent}/$(basename "$file")" ] || continue
    if [ -z "$small" ] || [ "$size" -lt "$ssize" ]; then small=$id; ssize=$size; fi   # the last resort, either rule
    if [ -z "$rates" ]; then                                # the rule without a probe
      [ "$(fit "$size" "$need" "$2" "$3")" = gpu ] || continue
      if [ "$size" -gt "$bsize" ]; then best=$id; bsize=$size; fi
      continue
    fi
    [ "$(fit "$size" "$need" "$2" "$3")" != no ] || continue
    [ -z "$tuned" ] || [ "$size" -le "$tsize" ] || continue  # no default heavier than the tuned model
    read -r g c <<<"$rates"; est=$(est_tps "$id" "$2" "$g" "$c") || continue
    if [ "$est" -gt "$fest" ]; then fast=$id; fest=$est; fi
    [ "$est" -ge "$target" ] || continue
    # sizes within a tenth of each other count as the same model: an MTP build wins
    if [ -z "$reach" ] || [ "$((size * 10))" -gt "$((rsize * 11))" ] \
      || { [ "$((size * 11))" -ge "$((rsize * 10))" ] && [ "$mtp" = yes ] && [ "$rmtp" != yes ]; }; then
      reach=$id; rsize=$size; rmtp=$mtp
    fi
  done < <(cat_rows)
  if [ -n "$rates" ]; then echo "${reach:-${fast:-${small:-skip}}}"
  elif [ -n "$tuned" ] && [ "$(fit "$tsize" "$(cat_field "$tuned" 5)" "$2" "$3")" = gpu ]; then echo "$tuned"
  else echo "${best:-${small:-skip}}"; fi
}

# expand_path PATH: expand a leading ~ (and ~/...); leave every other path as typed
expand_path() {
  case "$1" in
    "~") printf '%s\n' "$HOME" ;;
    "~/"*) printf '%s\n' "$HOME/${1#\~/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

# abspath PATH: expand a leading ~, make the path absolute, and drop trailing slashes (keeping /)
abspath() {
  local p; p=$(expand_path "${1:-}")
  case "$p" in ""|/*) ;; *) p=$PWD/$p ;; esac
  while [ "$p" != / ] && [ "${p%/}" != "$p" ]; do p=${p%/}; done
  printf '%s\n' "$p"
}

# pick_dir PROMPT [DEFAULT]: ask for an existing folder; empty means "none". Prints an absolute path.
pick_dir() {
  local prompt=$1 p i a
  p=$(abspath "${2:-}")
  if [ "$(ui_mode)" = auto ]; then printf '%s\n' "$p"; return 0; fi
  # plain prompts return the default on an empty answer, so "none" (or "-") is how to say "nothing"
  [ "$(ui_mode)" = plain ] && prompt="$prompt; type none for nothing"
  for i in 1 2 3; do
    a=$(ui_input "$prompt" "$p") || return 1
    case "$a" in none|-) a="" ;; esac
    a=$(abspath "$a")
    [ -z "$a" ] && { printf '\n'; return 0; }
    if [ -d "$a" ]; then printf '%s\n' "$a"; return 0; fi
    warn "not a directory: $a"
    p=$a
  done
  warn "no existing folder used; leaving this empty"
  printf '\n'
}

# kiwix_source KEY: the lookup source a download-manifest key belongs to (wp, wpn and wpm are all "wp")
kiwix_source() {
  local key=$1 p src="$ENCY_REPO/cartridges/lookup/sources.tsv" s
  p=$(awk -F'\t' -v k="$key" '$1 == k { print $3; exit }' "$ENCY_REPO/manifests/kiwix.tsv")
  s=$(awk -F'\t' -v p="$p" '$2 != "bk" && $3 != "" && substr(p, 1, length($3)) == $3 { print $1; exit }' "$src" 2>/dev/null)
  printf '%s\n' "${s:-$key}"
}

# zim_found DIR: "source<TAB>newest archive" for each known source that already has a ZIM in DIR (two levels deep).
# Matching is per lookup source, so a downloaded nopic/maxi/mini archive is reported once as that source.
zim_found() {
  local dir=${1:-} key _ prefix f m="$ENCY_REPO/cartridges/lookup/sources.tsv"
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  [ -f "$m" ] || m="$ENCY_REPO/manifests/kiwix.tsv"                 # both: key, then the archive prefix in column 3
  while IFS=$'\t' read -r key _ prefix _; do
    [ "$key" != bk ] && [ -n "$prefix" ] || continue
    f=$(newest_zim "$dir" "$prefix" 2); [ -z "$f" ] || printf '%s\t%s\n' "$key" "$f"
  done < <(grep -v '^#' "$m")
  return 0
}

# link_zims SRC DESTDIR: symlink each known archive found under SRC into DESTDIR (top level), never overwriting real files
link_zims() {
  local src=$1 destdir=$2 _ zpath dest
  while IFS=$'\t' read -r _ zpath; do
    [ -n "$zpath" ] || continue
    dest="$destdir/$(basename "$zpath")"
    if [ -L "$dest" ]; then run ln -sfn "$zpath" "$dest"
    elif [ -e "$dest" ]; then warn "not overwriting existing archive: $dest"
    else run ln -s "$zpath" "$dest"
    fi
  done < <(zim_found "$src")
}

# guess_books_dir [KIWIX_DIR]: the book folder next to an existing Kiwix folder, else the original machine's layout
guess_books_dir() {
  local k=${1:-} g
  if [ -n "$k" ]; then
    for g in "$k" "$(dirname "$k")"; do
      if [ -d "$g/Pdfs" ] || [ -d "$g/Epubs" ]; then printf '%s\n' "$g"; return 0; fi
    done
  fi
  g="$HOME/Documents/notes/Books"
  [ -d "$g" ] && printf '%s\n' "$g"
  return 0
}

# book_files DIR: the PDF, EPUB and Markdown files under DIR (recursive), NUL-separated
book_files() { find -H "$1" -xtype f \( -iname '*.pdf' -o -iname '*.epub' -o -iname '*.md' \) -print0 2>/dev/null; }

# pick_books BOOKS_DIR SIDECAR: checklist of the PDF/EPUB/Markdown files under BOOKS_DIR (recursive). Chosen
# absolute paths go to SIDECAR, one per line. Tags are numbers, so paths with spaces stay intact.
pick_books() {
  local dir=$1 out=$2 f n=0 args=() tags t bytes size
  local -a files=()
  mapfile -d '' -t files < <(book_files "$dir")
  if [ ${#files[@]} -eq 0 ]; then
    warn "no PDF, EPUB or Markdown files in $dir"; return 0
  fi
  for f in "${files[@]}"; do
    n=$((n + 1))
    bytes=$(stat -c %s "$f" 2>/dev/null || echo 0); size=$((bytes / 1048576 + 1))
    args+=("$n" "${f#"$dir"/} [$(human "$size")]" on)
  done
  tags=$(ui_checklist "Books to add to the lookup index (PDF, EPUB, Markdown)" "${args[@]}") || return 1
  if [ "$ENCY_DRY_RUN" = 1 ]; then log "[dry-run] write $out (${#files[@]} candidates, chosen: ${tags:-none})"; return 0; fi
  mkdir -p "$(dirname "$out")"
  {
    printf '# books chosen by install.sh; one absolute path per line\n'
    for t in $tags; do
      case "$t" in ''|*[!0-9]*) warn "ignoring bad book choice: $t"; continue ;; esac
      [ "$t" -ge 1 ] && [ "$t" -le "$n" ] || { warn "ignoring bad book choice: $t"; continue; }
      printf '%s\n' "${files[$((t - 1))]}"
    done
  } >"$out.new"
  if [ -f "$out" ] && cmp -s "$out.new" "$out"; then rm -f "$out.new"; else mv -f "$out.new" "$out"; fi
  log "$(basename "$out"): selected $(awk '!/^#/' "$out" | wc -l) books"
  return 0
}

# stage_library: adopt an existing Kiwix folder and the chosen books in place, using symlinks. Idempotent.
# The Kiwix folder (KIWIX_DIR) is linked as the archive folder, zim_dir: $DATA_DIR/kiwix unless ZIM_DIR is set.
# LOOKUP_BOOKS is $DATA_DIR, so links under $DATA_DIR/{Pdfs,Epubs,*.md} are what the lookup indexer reads;
# nothing is copied and the originals stay untouched.
stage_library() {
  local data kiwix books sidecar line key dest sub link target d zpath old zims nested zdir explicit=0
  local -A chosen=() linked=()
  data=$(cfg DATA_DIR); kiwix=$(cfg KIWIX_DIR); books=$(cfg BOOKS_DIR); sidecar="$ENCY_CONFIG.books"
  [ -n "$data" ] || { warn "no DATA_DIR in $ENCY_CONFIG"; return 0; }
  zdir=$(zim_dir)
  if [ -n "$kiwix" ]; then kiwix=$(abspath "$kiwix"); if [ -d "$kiwix" ]; then kiwix=$(readlink -f -- "$kiwix"); fi; fi
  if [ -n "$books" ]; then books=$(abspath "$books"); fi
  run mkdir -p "$data/Pdfs" "$data/Epubs"

  if [ -n "$kiwix" ]; then
    if [ ! -d "$kiwix" ]; then
      warn "Kiwix folder no longer exists: $kiwix"
    elif [ -e "$zdir" ] && [ "$(readlink -f -- "$zdir")" = "$kiwix" ]; then
      log "ok: $zdir is the Kiwix folder $kiwix"     # already in place (a link to it, or the folder itself)
    else
      zims=$(zim_found "$kiwix"); nested=0
      while IFS=$'\t' read -r _ zpath; do
        [ -n "$zpath" ] || continue
        case "${zpath#"$kiwix"/}" in */*) nested=1 ;; esac
      done <<<"$zims"
      if [ "$nested" = 1 ]; then
        warn "$kiwix keeps its archives in subfolders; linking them into $zdir"
        if [ -e "$zdir" ] && [ ! -d "$zdir" ] && [ ! -L "$zdir" ]; then
          warn "not a folder, so not using the Kiwix folder: $zdir"
        else
          if [ -L "$zdir" ]; then run rm -f "$zdir"; fi
          run mkdir -p "$zdir"
          link_zims "$kiwix" "$zdir"
        fi
      elif [ ! -e "$zdir" ] || [ -L "$zdir" ]; then
        run ln -sfn "$kiwix" "$zdir"          # downloads land in the existing folder too
      elif [ -d "$zdir" ]; then
        warn "$zdir already exists; linking the archives from $kiwix into it instead"
        link_zims "$kiwix" "$zdir"
      else
        warn "not a folder, so not using the Kiwix folder: $zdir"
      fi
    fi
  elif [ -L "$zdir" ]; then
    warn "no KIWIX_DIR set, but $zdir still links to $(readlink -- "$zdir"); downloads go there (remove the link to use a local folder)"
  fi

  [ -n "$books" ] || return 0
  [ -d "$books" ] || { warn "books folder no longer exists: $books"; return 0; }
  books=$(readlink -f "$books") || return 0
  if [ -f "$sidecar" ]; then
    explicit=1
    while IFS= read -r line; do
      case "$line" in ''|'#'*) continue ;; esac
      line=$(expand_path "$line")
      case "$line" in /*) ;; *) line="$books/$line" ;; esac    # hand-edited files may use relative names
      key=$(readlink -f -- "$line" 2>/dev/null) || key=
      if [ -z "$key" ] || [ ! -f "$key" ]; then warn "chosen book is missing: $line"; continue; fi
      chosen["$key"]=1
    done <"$sidecar"
  else
    [ "$ENCY_DRY_RUN" = 1 ] || warn "no $sidecar; linking every book under $books"
    while IFS= read -r -d '' key; do chosen["$key"]=1; done \
      < <(book_files "$books")
  fi

  if [ ${#chosen[@]} -gt 0 ]; then
    # sorted, so two books with the same file name always resolve the same way
    while IFS= read -r key; do
      if [ ! -f "$key" ]; then warn "chosen book is missing: $key"; continue; fi
      case "${key,,}" in
        *.pdf) sub=Pdfs ;; *.epub) sub=Epubs ;; *.md) sub=. ;;
        *) warn "not a PDF, EPUB or Markdown book: $key"; continue ;;
      esac
      dest="$data/$sub/$(basename "$key")"; [ "$sub" = . ] && dest="$data/$(basename "$key")"
      if [ -n "${linked[$dest]:-}" ]; then
        warn "two chosen books share the file name $(basename "$key"); keeping ${linked[$dest]}"
        continue
      fi
      linked["$dest"]=$key
      if [ -L "$dest" ]; then
        old=$(readlink -m -- "$dest" 2>/dev/null) || old=
        case "$old" in
          "$books"/*) run ln -sfn "$key" "$dest" ;;
          *) warn "not replacing a link that points outside the books folder: $dest" ;;
        esac
      elif [ -e "$dest" ]; then
        warn "not overwriting existing file: $dest"
      else
        run ln -s "$key" "$dest"
      fi
    done < <(printf '%s\n' "${!chosen[@]}" | LC_ALL=C sort)
  fi

  [ "$explicit" = 1 ] || return 0
  for sub in Pdfs Epubs .; do
    d="$data/$sub"; [ "$sub" = . ] && d=$data
    for link in "$d"/*; do
      [ -L "$link" ] && [ "$link" != "$zdir" ] || continue
      target=$(readlink -m -- "$link" 2>/dev/null) || continue
      case "$target" in "$books"/*) ;; *) continue ;; esac
      if [ -z "${chosen["$target"]:-}" ]; then
        run rm -f "$link"; log "unlinked (no longer selected): $(basename "$link")"
      fi
    done
  done
  return 0
}

main() {
  ENCY_CONFIG=${ENCY_CONFIG:-$HOME/.config/cos/answers.env}; local cmd=wizard given="" idx sidecar
  while [ $# -gt 0 ]; do
    case "$1" in
      --yes|-y) ENCY_YES=1 ;; --dry-run|-n) ENCY_DRY_RUN=1 ;; --plain) ENCY_PLAIN=1 ;; --no-probe) ENCY_NO_PROBE=1 ;;
      --config) [ $# -ge 2 ] || die "--config needs a file"; ENCY_CONFIG=$2; given=1; shift ;;
      --seed) [ $# -ge 2 ] || die "--seed needs a directory"; ENCY_SEED_DIR=$2; shift ;;
      check|wizard|install) cmd=$1 ;; -h|--help) sed -n 2,11p "$ENCY_REPO/install.sh"; exit 0 ;;
      *) die "unknown option: $1 (see --help)" ;;
    esac; shift
  done
  export ENCY_YES ENCY_DRY_RUN ENCY_PLAIN ENCY_SEED_DIR ENCY_NO_PROBE
  migrate_old_names                                       # before anything is created under the new names
  ENCY_LOG=$HOME/.local/state/cos/install.log; mkdir -p "$(dirname "$ENCY_LOG")" "$(dirname "$ENCY_CONFIG")"
  need awk sed grep tar uname df
  have curl || have wget || die "need curl or wget"
  case "$cmd" in
    check) hw_report ;;
    *) if [ -z "$given" ]; then ensure_tui; wizard; else [ -f "$ENCY_CONFIG" ] || die "no config $ENCY_CONFIG"; fi
       stage_library
       install_all
       idx="$(index_dir)/bk/manifest.json"; sidecar="$ENCY_CONFIG.books"
       if [ -f "$idx" ] && [ -f "$sidecar" ] && [ "$sidecar" -nt "$idx" ]; then
         log "book selection changed since the index was built; refresh it with:
  $ENCY_HOME/.local/share/cartridges/lookup/bin/lookup-build pass bk
  then repeat: publish bk, embed bk, publish bk"
       fi ;;
  esac
}
[ "${ENCY_TESTING:-0}" = 1 ] || main "$@"
