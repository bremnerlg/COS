# shellcheck shell=bash
# steps: each step_X is idempotent; install_all runs them in order and records progress in $ENCY_STATE.
# Layout:
#   ~/.local/share/cartridges  ~/.local/share/cos/{pi,agent}  ~/.local/bin  ~/.local/share/llm-models
#   ~/.local/opt/llama.cpp-TAG  ~/.local/opt/node-vVERSION-linux-ARCH
# COS runs its own Pi (cos/pi) on its own Pi folder (cos/agent, through PI_CODING_AGENT_DIR): a Pi of the user's,
# its pi command and its ~/.pi/agent, is neither used nor changed.
#   voice (optional): ~/.local/opt/whisper.cpp-TAG  ~/.local/share/llm-models/whisper  ~/.local/share/cos-voice
ENCY_HOME=${ENCY_HOME:-$HOME}
ENCY_STATE=${ENCY_STATE:-$ENCY_HOME/.local/state/cos/state}
ENCY_ENV=${ENCY_ENV:-$ENCY_HOME/.config/cos/env}
# Install layout: program files live under $ENCY_APP_DIR (bin/ and manifests/); only the public commands are
# symlinked into $ENCY_BIN_DIR, normally ~/.local/bin. --prefix/--bin-dir override these.
cos_prefix()     { printf '%s\n' "${ENCY_PREFIX:-$ENCY_HOME/.local}"; }
cos_app_dir()    { printf '%s\n' "${ENCY_APP_DIR:-$(cos_prefix)/lib/cos}"; }
cos_bin_dir()    { printf '%s\n' "${ENCY_BIN_DIR:-$(cos_prefix)/bin}"; }
cos_internal_bin() { printf '%s/bin\n' "$(cos_app_dir)"; }
COS_PUBLIC_COMMANDS="cos cos-voice cos-index books-index"
COS_INTERNAL_COMMANDS="qwen-server book-search ccheck"
# tokens of the fixed prompt Pi sends before any message (tool schemas, rules, AGENTS.md): compaction budgets leave room for it
PI_PROMPT_TOKENS=8000
STEPS="packages files llama models node_pi python books kiwix lookup voice verify"

models_dir() { echo "$ENCY_HOME/.local/share/llm-models"; }
llama_dir()  { echo "$ENCY_HOME/.local/opt/llama.cpp-$LLAMA_TAG/$1/llama-$LLAMA_TAG"; }
whisper_dir() { echo "$ENCY_HOME/.local/opt/whisper.cpp-$WHISPER_TAG"; }
cos_dir()       { echo "$ENCY_HOME/.local/share/cos"; }
cos_agent_dir() { echo "$(cos_dir)/agent"; }
node_dir() {
  local a; case "$(arch)" in x86_64) a=x64 ;; aarch64) a=arm64 ;; *) return 1 ;; esac
  echo "$ENCY_HOME/.local/opt/node-v$NODE_VERSION-linux-$a"
}
# cfg KEY: an answer. "auto" (for GPU, GPU_VENDOR, GPU_KIND, BACKEND, VRAM_MIB and SLOT_*) means "what suits this
# machine", so one answers file can be reused on different hardware.
cfg() {
  local v; v=$(kv_get "$ENCY_CONFIG" "$1")
  if [ "$v" = auto ]; then v=$(cfg_auto "$1"); fi
  printf '%s\n' "$v"
}

# cfg_auto KEY: the value the wizard would suggest on this machine
cfg_auto() {
  local best addr ven kind vram cc _
  best=${ENCY_BEST_GPU-$(gpu_list | sed -n 1p)}
  IFS=$'\t' read -r addr ven kind vram cc _ <<<"${best:-cpu	-	cpu	0	-	}"
  case "$1" in
    GPU) echo "$addr" ;;
    GPU_VENDOR) echo "$ven" ;;
    GPU_KIND) echo "$kind" ;;
    BACKEND) gpu_backend "$kind" "$cc" ;;
    VRAM_MIB) gpu_budget "$kind" "$vram" "$(ram_mib)" ;;
    SLOT_*) default_for "${1#SLOT_}" "$(cfg VRAM_MIB)" "$(ram_mib)" ;;
    *) echo auto ;;
  esac
}

# hw_snapshot: probe the graphics devices once, so the many "auto" answers read during a run do not each run
# nvidia-smi and lspci again
hw_snapshot() {
  [ -n "${ENCY_BEST_GPU+x}" ] || ENCY_BEST_GPU=$(gpu_list | sed -n 1p)
  [ -n "${ENCY_CUDA_MAJOR+x}" ] || ENCY_CUDA_MAJOR=$(nvidia_cuda_major)
}

# step_stamp STEP: what a finished step records. Steps that depend on answers also record those answers (and the
# packages, files, lookup and voice steps a checksum of the repo files they install), so changing an answer or updating the repo redoes the step.
step_stamp() {
  case "$1" in
    packages) echo "done:$(cfg VOICE):$(cfg GPU_VENDOR):$(cfg BACKEND):$(tree_sum "$ENCY_REPO"/manifests/*packages.tsv)" ;;
    llama) echo "done:$LLAMA_TAG:$(cfg BACKEND):$(cfg GPU)" ;;
    models) echo "done:$(cfg VRAM_MIB):$(cfg SLOT_core):$(cfg SLOT_fast):$(cfg SLOT_abl):$(cfg SLOT_uabl)" ;;
    voice) echo "done:$(cfg VOICE):$(cfg VOICE_DICTATION):$(cfg VOICE_SPEAK):$(cfg VOICE_PRESETS):$(cfg VOICE_PRESET):$(cfg VOICE_DOMAINS):$(cfg VOICE_MODEL):$(cfg VOICE_STT):$(tree_sum \
      "$ENCY_REPO"/manifests/voice*.tsv "$ENCY_REPO/manifests/voice-vocab"):$WHISPER_TAG" ;;
    books) echo "done:$(cfg DATA_DIR)" ;;
    kiwix) echo "done:$(cfg DATA_DIR):$(cfg KIWIX)" ;;
    node_pi) echo "done:$NODE_VERSION:$(tree_sum "$ENCY_REPO/manifests/pi"):$(cos_dir)/pi" ;;
    python) echo "done:$(tree_sum "$ENCY_REPO/manifests/requirements.txt")" ;;
    lookup) echo "done:$(cfg LOOKUP_BUILD):$(lookup_tools_ok && echo built || echo missing):$(tree_sum "$ENCY_REPO/cartridges/lookup/src")" ;;
    files) echo "done:$(cfg VOICE):$(cfg SLOT_core):$(cfg SLOT_fast):$(cfg SLOT_abl):$(cfg SLOT_uabl):$(tree_sum "$ENCY_REPO/cartridges" "$ENCY_REPO/pi-agent" "$ENCY_REPO/bin")" ;;
    *) echo done ;;
  esac
}
# tree_sum DIR...: one checksum of every file under the folders (names and contents), so a changed file reruns its step
# (git-ignored build output and virtualenvs are left out)
tree_sum() {
  find "$@" \( -name venv -o -name __pycache__ -o -name build \) -prune -o -type f -print0 2>/dev/null | LC_ALL=C sort -z \
    | xargs -0r cksum | cksum | cut -d' ' -f1
}
step_done()  { [ "$(kv_get "$ENCY_STATE" "step_$1")" = "$(step_stamp "$1")" ]; }
mark_done()  { [ "$ENCY_DRY_RUN" = 1 ] || kv_set "$ENCY_STATE" "step_$1" "$(step_stamp "$1")"; }

# system_packages: every distro package the chosen answers need (base, voice, and the Vulkan driver for the GPU)
system_packages() {
  local fam; fam=$(os_family)
  pkg_list "$fam"
  if [ "$(cfg VOICE)" = yes ]; then pkg_list "$fam" voice-packages.tsv; fi
  if [ "$(cfg BACKEND)" = vulkan ]; then gpu_packages "$fam" "$(cfg GPU_VENDOR)"; fi
}

step_packages() {
  pkg_cmd "$(os_family)" >/dev/null || { warn "unknown distro: install the packages listed in manifests/packages.tsv yourself"; return 0; }
  # shellcheck disable=SC2046
  pkg_ensure "COS" $(system_packages)
}

# gpu_packages FAMILY VENDOR: the Vulkan loader and driver for that GPU (manifests/gpu-packages.tsv); the NVIDIA
# driver itself is never installed here, because it has to match the kernel. On WSL2 the real GPU is exposed via
# DXG/Dozen (vulkan-dzn / mesa dozen), so prefer a WSL-specific row when present.
gpu_packages() {
  local fam=$1 vendor=${2:-none} pkgs
  if is_wsl; then
    pkgs=$(awk -F'\t' -v f="$fam" -v v="$vendor" '!/^#/ && $1 == "wsl-"f && $2 == v { print $3 }' "$ENCY_REPO/manifests/gpu-packages.tsv")
    [ -n "$pkgs" ] && { printf '%s\n' "$pkgs"; return 0; }
  fi
  awk -F'\t' -v f="$fam" -v v="$vendor" '!/^#/ && $1 == f && $2 == v { print $3 }' "$ENCY_REPO/manifests/gpu-packages.tsv"
}

# copy_tree SRC DEST: copy a repo folder into place without touching runtime data already there.
# --remove-destination replaces an existing symlink instead of writing through it (a shared AGENTS.md linked into
# the Pi folder must never be overwritten by the copy).
copy_tree() {
  run mkdir -p "$2"
  run cp -a --remove-destination "$1/." "$2/"
}

# legacy_cos_command CMD FILE: true if FILE is an old copy of one of COS's internal commands
legacy_cos_command() {
  case "$1" in
    qwen-server) grep -q '^# Local model server: llama-server on :9931' "$2" 2>/dev/null ;;
    book-search) grep -q '^"""Search the text copies of the user' "$2" 2>/dev/null ;;
    ccheck) grep -q '^# ccheck FILE.c' "$2" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

# install_cos_commands: symlink the public commands into $ENCY_BIN_DIR and remove old public copies of helpers that
# now live in $ENCY_APP_DIR/bin (qwen-server, book-search, ccheck)
install_cos_commands() {
  local app bin cmd f
  app=$(cos_app_dir); bin=$(cos_bin_dir)
  run mkdir -p "$bin"
  for cmd in $COS_PUBLIC_COMMANDS; do run ln -sfn "$app/bin/$cmd" "$bin/$cmd"; done
  for cmd in $COS_INTERNAL_COMMANDS; do
    f="$bin/$cmd"
    if [ -L "$f" ]; then
      case "$(readlink "$f" 2>/dev/null || true)" in "$app/bin/$cmd") run rm -f "$f" ;; esac
    elif [ -f "$f" ] && legacy_cos_command "$cmd" "$f"; then
      run rm -f "$f"; log "moved $cmd to $app/bin (removed old copy $f)"
    fi
  done
}

step_files() {
  copy_tree "$ENCY_REPO/cartridges" "$ENCY_HOME/.local/share/cartridges"
  adopt_pi_agent && release_pi_agent || return 1
  install_pi_agent                                                # auth.json and sessions/ are never in the repo
  run mkdir -p "$(cos_app_dir)/bin" "$(cos_bin_dir)"
  copy_tree "$ENCY_REPO/bin" "$(cos_app_dir)/bin"
  copy_tree "$ENCY_REPO/manifests" "$(cos_app_dir)/manifests"
  install_cos_commands
  [ "$(cfg VOICE)" = yes ] || remove_voice_files
  pi_models
  write_env
}

# seed_voice_settings: the voice extension's first settings (~/.config/cos/voice.json): replies spoken when
# chosen, in the default voice, and the wake word on when dictation is installed (it needs speech recognition).
# Only when there are none: later choices are made in Pi (/voice) and kept.
seed_voice_settings() {
  local f="$ENCY_HOME/.config/cos/voice.json"
  [ -e "$f" ] && return 0
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] first voice settings in $f"; return 0; }
  mkdir -p "$(dirname "$f")"
  printf '{\n  "speak": %s,\n  "preset": "%s",\n  "wake": %s\n}\n' "$(feature_json speak)" "$(voice_default_preset)" \
    "$(feature_json dictation)" >"$f"
}

# migrate_old_names: the project was called EncycloPIdia; move what an install under that name left behind to the
# new places, once (nothing is overwritten), and drop the old voice command
migrate_old_names() {
  local old new pair
  for pair in ".config/encyclopidia:.config/cos" ".local/state/encyclopidia:.local/state/cos" ".cache/encyclopidia:.cache/cos" \
              ".local/state/ency-voice:.local/state/cos-voice" ".local/share/ency-voice:.local/share/cos-voice"; do
    old="$ENCY_HOME/${pair%%:*}"; new="$ENCY_HOME/${pair#*:}"
    if [ -d "$old" ] && [ ! -e "$new" ]; then run mkdir -p "$(dirname "$new")" && run mv "$old" "$new" && log "moved $old to $new"; fi
  done
  if [ -f "$ENCY_HOME/.config/cos/env" ]; then run sed -i 's|/ency-voice|/cos-voice|g' "$ENCY_HOME/.config/cos/env"; fi
  if [ -e "$ENCY_HOME/.local/bin/ency-voice" ]; then run rm -f "$ENCY_HOME/.local/bin/ency-voice"; fi
  # the launcher is cos; an install put its Node on PATH as ~/.local/bin/node, where it could shadow the user's
  if [ -e "$ENCY_HOME/.local/bin/pi-local" ]; then run rm -f "$ENCY_HOME/.local/bin/pi-local"; fi
  case "$(readlink "$ENCY_HOME/.local/bin/node" 2>/dev/null || true)" in "$ENCY_HOME/.local/opt/node-v"*) run rm -f "$ENCY_HOME/.local/bin/node" ;; esac
  return 0
}

# adopt_pi_agent: an install that put COS into ~/.pi/agent moves into COS's own Pi folder: the whole folder is
# copied there once (rules, memory, sessions, keys, skills and extensions of the user's), so COS starts as it was
adopt_pi_agent() {
  local old="$ENCY_HOME/.pi/agent" new; new=$(cos_agent_dir)
  [ -f "$old/extensions/cartridges.ts" ] && [ ! -e "$new/settings.json" ] || return 0
  run mkdir -p "$new" && run cp -a "$old/." "$new/" || return 1
  log "COS now has its own Pi folder: $new (a copy of $old)"
}

# release_pi_agent: take COS out of ~/.pi/agent, so the user's own Pi is as it was without COS: COS's extensions,
# the cos block of AGENTS.md, the local models in models.json and settings.json that point at them. Everything
# else there (the user's rules, sessions, keys, other extensions) stays. The folder is first saved to
# ~/.cache/cos/pi-agent-before-cos.tar.gz.
release_pi_agent() {
  local old="$ENCY_HOME/.pi/agent" e found=""
  [ -d "$old" ] || return 0
  for e in "$ENCY_REPO"/pi-agent/extensions/*; do [ -e "$old/extensions/${e##*/}" ] && [ ! -L "$old/extensions/${e##*/}" ] && found=1; done
  grep -qs -e '<!-- cos:begin -->' -e '<!-- encyclopidia:begin -->' "$old/AGENTS.md" && found=1
  [ -n "$found" ] || return 0
  if [ "$ENCY_DRY_RUN" = 1 ]; then log "[dry-run] take COS out of $old"; return 0; fi
  mkdir -p "$ENCY_HOME/.cache/cos"
  [ -e "$ENCY_HOME/.cache/cos/pi-agent-before-cos.tar.gz" ] || tar -czf "$ENCY_HOME/.cache/cos/pi-agent-before-cos.tar.gz" -C "$old" . || return 1
  for e in "$ENCY_REPO"/pi-agent/extensions/*; do [ -L "$old/extensions/${e##*/}" ] || rm -rf "$old/extensions/${e##*/}"; done
  have python3 || { warn "python3 is missing: remove the cos block from $old/AGENTS.md by hand"; return 0; }
  python3 - "$old" <<'PY'
import json, os, re, sys
d = sys.argv[1]
f = os.path.join(d, "AGENTS.md")
if os.path.isfile(f):
    t = open(f).read()
    t = re.sub(r"<!-- (cos|encyclopidia):begin -->.*?<!-- \1:end -->\n?", "", t, flags=re.S).strip("\n")
    if t.strip():
        open(f, "w").write(t + "\n")
    else:
        os.remove(f)
f = os.path.join(d, "models.json")
if os.path.isfile(f):
    m = json.load(open(f))
    m.get("providers", {}).pop("local", None)
    json.dump(m, open(f, "w"), indent=2); open(f, "a").write("\n")
f = os.path.join(d, "settings.json")
if os.path.isfile(f):
    st = json.load(open(f))
    over = st.get("compaction", {}).get("modelOverrides", {})
    for k in [k for k in over if k.startswith("local/")]:
        del over[k]
    if not over:
        st.get("compaction", {}).pop("modelOverrides", None)
    if "compaction" in st and not st["compaction"]:
        del st["compaction"]
    if st.get("defaultProvider") == "local":
        st.pop("defaultProvider"); st.pop("defaultModel", None)
    json.dump(st, open(f, "w"), indent=2); open(f, "a").write("\n")
PY
  log "COS was taken out of $old (saved first: ~/.cache/cos/pi-agent-before-cos.tar.gz)"
}

# install_pi_agent: copy pi-agent/ into COS's Pi folder without losing what is the user's there. settings.json keeps the
# user's values (the repo's fill only missing keys). AGENTS.md is the repo's text between the cos:begin and
# cos:end markers, and the user's own text outside them, which is never replaced; this machine's generated
# library map and the user's own persona section (identity and response style) are kept. A file without the markers is backed up, and its lines that no version of the repo's copy
# has (git history) are kept below the block.
install_pi_agent() {
  local dir save="$ENCY_HOME/.cache/cos/pi-agent-user" f; dir=$(cos_agent_dir)
  if [ "$ENCY_DRY_RUN" = 1 ]; then copy_tree "$ENCY_REPO/pi-agent" "$dir"; log "[dry-run] keep your settings and AGENTS.md rules"; return 0; fi
  rm -rf "$save"; mkdir -p "$save"
  for f in settings.json AGENTS.md; do [ ! -e "$dir/$f" ] || cp -L "$dir/$f" "$save/$f"; done   # -L: a linked file is read, not written
  copy_tree "$ENCY_REPO/pi-agent" "$dir" || return 1
  have python3 || { warn "python3 is missing, so $dir/settings.json and AGENTS.md were replaced by COS's"; return 0; }
  python3 - "$ENCY_REPO/pi-agent" "$dir" "$save" <<'PY'
import difflib, json, os, subprocess, sys, time
repo, dest, save = sys.argv[1:]
BEGIN, END = "<!-- cos:begin -->", "<!-- cos:end -->"
LMB, LME = "<!-- library-map: generated by bin/library-map, do not edit -->", "<!-- /library-map -->"
PB, PE = "<!-- persona:", "<!-- /persona -->"      # identity and response style: the user's own version is kept

def merge(base, mine):
    out = dict(base)
    for k, v in mine.items():
        out[k] = merge(base[k], v) if isinstance(v, dict) and isinstance(base.get(k), dict) else v
    return out

old = os.path.join(save, "settings.json")
if os.path.exists(old):
    try:
        mine = json.load(open(old))
    except ValueError:
        mine = None
    if isinstance(mine, dict):
        new = os.path.join(dest, "settings.json")
        json.dump(merge(json.load(open(new)), mine), open(new, "w"), indent=2); open(new, "a").write("\n")

def section(t, start, end):
    return t[t.index(start):t.index(end) + len(end)] if start in t and end in t else ""

def lmap(t):
    return section(t, LMB, LME)

def without_map(t):
    m = lmap(t)
    return t.replace(m, "") if m else t

text = open(os.path.join(repo, "AGENTS.md")).read().strip("\n")
prev = open(os.path.join(save, "AGENTS.md")).read() if os.path.exists(os.path.join(save, "AGENTS.md")) else ""
prev = prev.replace("<!-- encyclopidia:begin -->", BEGIN).replace("<!-- encyclopidia:end -->", END)   # the earlier name
if lmap(prev) and lmap(text):
    text = text.replace(lmap(text), lmap(prev))
def repo_versions():
    """AGENTS.md as each commit of the repo had it (none outside a git checkout)"""
    try:
        log = subprocess.run(["git", "-C", repo, "log", "--format=%H", "--", "AGENTS.md"], capture_output=True, text=True).stdout.split()
        return [subprocess.run(["git", "-C", repo, "show", f"{h}:./AGENTS.md"], capture_output=True, text=True).stdout for h in log]
    except OSError:
        return []

mine_persona = section(prev, PB, PE)
# a persona that some version of COS shipped is not the user's: the repo's current one replaces it
if mine_persona and section(text, PB, PE) and mine_persona not in {section(v, PB, PE) for v in repo_versions()}:
    text = text.replace(section(text, PB, PE), mine_persona)
before = after = ""
if BEGIN in prev and END in prev:
    before, after = prev[:prev.index(BEGIN)], prev[prev.index(END) + len(END):].strip("\n")
elif prev.strip():
    backup = os.path.join(dest, "AGENTS.md.bak-" + time.strftime("%Y%m%d-%H%M%S"))
    open(backup, "w").write(prev)
    known = set(text.split("\n"))                 # lines of any version of the repo's file are not the user's
    try:
        log = subprocess.run(["git", "-C", repo, "log", "--format=%H", "--", "AGENTS.md"], capture_output=True, text=True).stdout.split()
        for h in log:
            known.update(subprocess.run(["git", "-C", repo, "show", f"{h}:./AGENTS.md"], capture_output=True, text=True).stdout.split("\n"))
    except OSError:
        pass
    r, o = without_map(text).split("\n"), without_map(prev).split("\n")
    ops = difflib.SequenceMatcher(a=r, b=o, autojunk=False).get_opcodes()
    mine = lambda lines: [l for l in lines if not l.strip() or l not in known]
    kept = ["\n".join(mine(o[j1:j2])).strip("\n") for tag, _, _, j1, j2 in ops if tag in ("insert", "replace")]
    after = "\n\n".join(k for k in kept if k.strip())
    if after:
        print(f"your own lines in AGENTS.md now sit below the COS block (old file: {backup})", file=sys.stderr)
out = before + BEGIN + "\n" + text + "\n" + END + "\n" + ("\n" + after + "\n" if after else "")
open(os.path.join(dest, "AGENTS.md"), "w").write(out)
PY
}

# remove_voice_files: voice off means Pi has no voice extension (no voice keys) and there is no cos-voice
remove_voice_files() {
  local ext bin appbin; ext="$(cos_agent_dir)/extensions/voice"; bin="$(cos_bin_dir)/cos-voice"; appbin="$(cos_internal_bin)/cos-voice"
  if [ -e "$ext" ] || [ -e "$bin" ] || [ -e "$appbin" ]; then
    run rm -rf "$ext" "$bin" "$appbin" || return 1; log "voice is off: no voice extension in Pi"
  fi
  return 0
}

write_env() {
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] write $ENCY_ENV"; return 0; }
  mkdir -p "$(dirname "$ENCY_ENV")"
  {
    printf '# written by COS install.sh\n'
    printf 'LLAMA_DIR="%s"\nLLAMA_DEVICE="%s"\nLOOKUP_BOOKS="%s"\nexport LLAMA_DIR LLAMA_DEVICE LOOKUP_BOOKS\n' \
      "$(llama_dir "$(llama_backend)")" "$(kv_get "$ENCY_STATE" llama_device)" "$(cfg DATA_DIR)"
    printf 'COS_PI="%s"\nCOS_NODE="%s"\nCOS_AGENT_DIR="%s"\nCOS_APP_DIR="%s"\nCOS_BIN_DIR="%s"\nexport COS_PI COS_NODE COS_AGENT_DIR COS_APP_DIR COS_BIN_DIR\n' \
      "$(cos_dir)/pi/bin/pi" "$(node_dir)/bin" "$(cos_agent_dir)" "$(cos_app_dir)" "$(cos_bin_dir)"
    if [ "$(cfg VOICE)" = yes ]; then
      local stt; stt=$(cfg VOICE_STT); [ "$(voice_feature dictation)" = yes ] || stt=none
      printf 'VOICE_STT="%s"\nVOICE_WHISPER_DIR="%s"\nVOICE_MODEL="%s"\nVOICE_VAD="%s"\nVOICE_PRESET="%s"\nVOICE_DOMAINS="%s"\n' \
        "${stt:-auto}" "$(whisper_dir)" "$(voice_model_path)" "$(models_dir)/whisper/$(voice_model_field vad 2)" \
        "$(voice_default_preset)" "$(voice_domains)"
      printf 'export VOICE_STT VOICE_WHISPER_DIR VOICE_MODEL VOICE_VAD VOICE_PRESET VOICE_DOMAINS\n'
    fi
  } >"$ENCY_ENV"
}

# voice_model_field ID COLUMN(1-based): from manifests/voice-models.tsv (id file url sha256 size_mib note)
voice_model_field() { awk -F'\t' -v id="$1" -v c="$2" '!/^#/ && $1 == id { print $c; exit }' "$ENCY_REPO/manifests/voice-models.tsv"; }
# voice_feature dictation|speak: yes or no. With VOICE=yes, a missing VOICE_DICTATION or VOICE_SPEAK means yes.
voice_feature() {
  local k v; [ "$1" = dictation ] && k=VOICE_DICTATION || k=VOICE_SPEAK
  [ "$(cfg VOICE)" = yes ] || { echo no; return; }
  v=$(cfg "$k"); echo "${v:-yes}"
}
# feature_json dictation|speak: the voice feature as a JSON true or false
feature_json() { [ "$(voice_feature "$1")" = yes ] && echo true || echo false; }
# voice_domains: the subjects dictation expects when the conversation gives no hint (manifests/voice-vocab/*.txt)
voice_domains() { local d; d=$(cfg VOICE_DOMAINS); echo "${d:-electronics embedded computing}"; }
# voice_default_preset: the chosen default voice, else the first chosen one, else robot
voice_default_preset() { local p; p=$(cfg VOICE_PRESET); [ -n "$p" ] || p=$(cfg VOICE_PRESETS); p=${p%% *}; echo "${p:-robot}"; }
# voice_model_path: where the chosen speech recognition model lives (default: base)
voice_model_path() { local id; id=$(cfg VOICE_MODEL); echo "$(models_dir)/whisper/$(voice_model_field "${id:-base}" 2)"; }

# Backends: cuda13 | cuda12 (prebuilt CUDA builds that bring their own CUDA runtime; they need only the NVIDIA
# driver) | cuda (built from source with the CUDA toolkit) | vulkan (NVIDIA, Intel, AMD) | cpu.

# gpu_backend KIND [CC]: the best llama.cpp build for a device from gpu_list. CUDA 13 needs a driver for CUDA 13 and
# compute capability 7.5 (Turing) or newer; CUDA 12 runs back to 5.0 (Maxwell). Everything else uses Vulkan.
gpu_backend() {
  local kind=$1 cc=${2:--} cu a; a=$(arch)
  case "$kind" in
    nvidia)
      if [ "$cc" != - ]; then
        cu=${ENCY_CUDA_MAJOR-$(nvidia_cuda_major)}; cu=${cu:-0}
        if [ "$cu" -ge 13 ] && ver_ge "$cc" 7.5 && llama_asset cuda13 "$a" >/dev/null; then echo cuda13; return; fi
        if [ "$cu" -ge 12 ] && ver_ge "$cc" 5.0 && llama_asset cuda12 "$a" >/dev/null; then echo cuda12; return; fi
        if have nvcc; then echo cuda; return; fi
      fi
      echo vulkan ;;
    igpu|arc|amd) echo vulkan ;;
    *) echo cpu ;;
  esac
}

# backend_label BACKEND: how the wizard names it
backend_label() {
  case "$1" in cuda13) echo "CUDA 13" ;; cuda12) echo "CUDA 12" ;; cuda) echo "CUDA, built here" ;; vulkan) echo Vulkan ;; *) echo CPU ;; esac
}

# llama_asset FLAVOR ARCH: "file sha256 runtime_file runtime_sha256" of the pinned prebuilt build in
# manifests/llama-assets.tsv; fails when there is none (and always on musl, where glibc builds cannot run)
llama_asset() {
  is_musl && return 1
  awk -F'\t' -v f="$1" -v a="$2" '!/^#/ && $1 == f && $2 == a { print $3, $4, $5, $6; found = 1; exit } END { exit !found }' \
    "$ENCY_REPO/manifests/llama-assets.tsv"
}

# backend_chain BACKEND: that backend, then what to fall back to when it cannot run here
backend_chain() { case "$1" in cuda*) echo "$1 vulkan cpu" ;; vulkan) echo "vulkan cpu" ;; *) echo cpu ;; esac; }

# llama_backend: the backend actually installed (step_llama may have fallen back), else the chosen one
llama_backend() { local b; b=$(kv_get "$ENCY_STATE" llama_backend); echo "${b:-$(cfg BACKEND)}"; }

# llama_runnable DIR: llama-server starts (no missing libraries)
llama_runnable() { LD_LIBRARY_PATH="$1" "$1/llama-server" --version >/dev/null 2>&1; }

# llama_install BACKEND: llama.cpp $LLAMA_TAG in llama_dir BACKEND: the pinned prebuilt build (checked by sha256)
# when there is one for this machine and it runs, else built from source
llama_install() {
  local be=$1 dir tmp a file sha rt rtsha d
  dir=$(llama_dir "$be"); tmp="$ENCY_HOME/.cache/cos"
  if [ -x "$dir/llama-server" ] && llama_runnable "$dir"; then log "ok: llama.cpp $LLAMA_TAG ($be)"; return 0; fi
  run mkdir -p "$tmp" "$dir" || return 1
  if a=$(llama_asset "$be" "$(arch)"); then
    read -r file sha rt rtsha <<<"$a"
    fetch "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_TAG/$file" "$tmp/$file" "$sha"
    [ "$rt" = - ] || fetch "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_TAG/$rt" "$tmp/$rt" "$rtsha"
    run rm -rf "$tmp/llama-x" || return 1
    run mkdir -p "$tmp/llama-x" || return 1
    run tar -xzf "$tmp/$file" -C "$tmp/llama-x" || return 1
    if [ "$rt" != - ]; then run tar -xzf "$tmp/$rt" -C "$tmp/llama-x" || return 1; fi
    [ "$ENCY_DRY_RUN" = 1 ] && return 0
    # the programs and the CUDA runtime unpack into folders of their own; both belong next to llama-server
    d=$(find "$tmp/llama-x" -name llama-server -type f | head -n1)
    for d in "$tmp/llama-x" "$tmp/llama-x"/*/ ${d:+"$(dirname "$d")"}; do find "$d" -maxdepth 1 ! -type d -exec cp -a {} "$dir/" \; ; done
    rm -rf "$tmp/llama-x"
    llama_runnable "$dir" && return 0
    warn "the prebuilt llama.cpp ($be) cannot run here (missing: $(LD_LIBRARY_PATH="$dir" ldd "$dir/llama-server" 2>/dev/null \
      | awk '/not found/ { printf "%s ", $1 }')); building it from source"
  fi
  llama_build "$be" "$dir"
}

# llama_build BACKEND DIR: build llama-server from source (CUDA needs nvcc; Vulkan needs the Vulkan headers and glslc)
llama_build() {
  local be=$1 dir=$2 src="$ENCY_HOME/.cache/cos/llama.cpp-$LLAMA_TAG" flag=""
  case "$be" in
    cuda*) have nvcc || { warn "building llama.cpp for CUDA needs the CUDA toolkit (nvcc)"; return 1; }; flag=-DGGML_CUDA=ON ;;
    vulkan) flag=-DGGML_VULKAN=ON ;;
  esac
  [ -d "$src" ] || run git clone --depth 1 --branch "$LLAMA_TAG" https://github.com/ggml-org/llama.cpp "$src" || return 1
  run cmake -S "$src" -B "$src/build-$be" -DCMAKE_BUILD_TYPE=Release -DLLAMA_BUILD_TESTS=OFF $flag || return 1
  run cmake --build "$src/build-$be" -j "$(cpu_cores)" --target llama-server llama-cli || return 1
  run cp -a "$src/build-$be/bin/." "$dir/" || return 1
  [ "$ENCY_DRY_RUN" = 1 ] || llama_runnable "$dir"
}

# llama_device DIR BACKEND VENDOR KIND: the llama.cpp device name (CUDA0, Vulkan1, ...) of the chosen GPU, from
# llama-server --list-devices; fails when llama.cpp cannot see it. A built-in GPU is the smallest match, a card the
# largest, so a laptop with both gets the one that was chosen.
llama_device() {
  local re small=0
  [ "$2" = cpu ] && return 0
  case "$3" in nvidia) re='NVIDIA|GeForce|Quadro|Tesla|RTX' ;; intel) re='Intel' ;; amd) re='AMD|Radeon' ;; *) re='.' ;; esac
  [ "$4" = igpu ] && small=1
  LD_LIBRARY_PATH="$1" "$1/llama-server" --list-devices 2>/dev/null | awk -v re="$re" -v small="$small" '
    /^ *[A-Za-z]+[0-9]+: / && $0 ~ re {
      d = $1; sub(/:$/, "", d); m = 0
      if (match($0, /\([0-9]+ MiB/)) m = substr($0, RSTART + 1, RLENGTH - 5) + 0
      if (best == "" || (small ? m < bm : m > bm)) { best = d; bm = m }
    }
    END { if (best == "") exit 1; print best }'
}

# step_llama: install the chosen backend and check that it sees the chosen GPU. If it cannot run or cannot see the
# GPU (no driver), fall back along backend_chain, and record what was installed so env and the server use it.
step_llama() {
  local be b dev
  be=$(cfg BACKEND)
  for b in $(backend_chain "$be"); do
    dev=""
    [ "$b" = "$be" ] || warn "trying llama.cpp with $(backend_label "$b") instead"
    llama_install "$b" || continue
    if [ "$ENCY_DRY_RUN" != 1 ] && ! dev=$(llama_device "$(llama_dir "$b")" "$b" "$(cfg GPU_VENDOR)" "$(cfg GPU_KIND)"); then
      warn "llama.cpp ($(backend_label "$b")) cannot see the GPU; check its driver (docs/INSTALL.md, GPU drivers)"
      if is_wsl; then
        warn "WSL2 GPU: ensure /dev/dxg exists, the Windows GPU driver is up to date, and a Vulkan ICD is installed (Arch: vulkan-dzn; Debian/Ubuntu: mesa-vulkan-drivers). Check with: vulkaninfo --summary"
      fi
      continue
    fi
    if [ "$ENCY_DRY_RUN" != 1 ]; then kv_set "$ENCY_STATE" llama_backend "$b"; kv_set "$ENCY_STATE" llama_device "$dev"; fi
    write_env
    log "llama.cpp $LLAMA_TAG: $(backend_label "$b")${dev:+ on $dev}"
    return 0
  done
  return 1
}

# slot_model SLOT: model id chosen for a picker slot ("" when skipped)
slot_model() { local m; m=$(cfg "SLOT_$1"); [ "$m" = skip ] && m=""; echo "$m"; }

step_models() {
  local md slot id vram f u s; md=$(models_dir); vram=$(cfg VRAM_MIB); vram=${vram:-0}
  run mkdir -p "$md/profiles" "$md/lookup"
  while IFS=$'\t' read -r f u s; do fetch "$u" "$md/lookup/$f" "$s"; done < <(grep -v '^#' "$ENCY_REPO/manifests/lookup-models.tsv")
  for slot in core fast abl uabl; do
    id=$(slot_model "$slot"); [ -n "$id" ] || { run rm -f "$md/profiles/$slot.conf"; continue; }
    fetch "$(cat_field "$id" 8)" "$md/$(cat_field "$id" 7)" "$(cat_field "$id" 9)"
    if [ "$ENCY_DRY_RUN" = 1 ]; then log "[dry-run] render profile $slot from $id"
    else render_profile "$id" "$slot" "$vram" "$md" >"$md/profiles/$slot.conf"; fi
  done
  pi_models
}

# pi_models: Pi's /model picker lists only the assistants that have a model, each with its profile's context size, and
# its default is the first of them. Each also gets compaction budgets sized to its window (see pi_budget). Leaves Pi's
# files alone until a profile exists.
pi_models() {
  local md slot pairs=() ctx dir; dir=$(cos_agent_dir)
  md=$(models_dir)
  for slot in core fast abl uabl; do
    [ -f "$md/profiles/$slot.conf" ] || continue
    ctx=$(awk '$1 == "ctx-size" { print $2; exit }' "$md/profiles/$slot.conf"); pairs+=("$slot=${ctx:-8192}")
  done
  [ ${#pairs[@]} -gt 0 ] || return 0
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] Pi models: ${pairs[*]}"; return 0; }
  [ -f "$dir/models.json" ] || return 0
  have python3 || { warn "python3 is missing, so Pi lists every assistant, even ones without a model"; return 0; }
  COS_AGENT_FILE="$ENCY_HOME/.config/cos/agent.json" python3 - "$ENCY_REPO/pi-agent/models.json" "$dir/models.json" "$dir/settings.json" "$PI_PROMPT_TOKENS" "${pairs[@]}" <<'PY'
import json, os, sys
src, out, settings, prompt, *pairs = sys.argv[1:]
ids = {"core": "qwen3.5-4b", "fast": "qwen3.5-4b-fast", "abl": "qwen3.5-4b-abl", "uabl": "qwen3.5-4b-uabl"}
want = {ids[s]: int(c) for s, c in (p.split("=", 1) for p in pairs)}
doc = json.load(open(src))
local = doc["providers"]["local"]
local["models"] = [m for m in local["models"] if m["id"] in want]
try:                                              # names given with /name in Pi (~/.config/cos/agent.json)
    names = json.load(open(os.path.expanduser(os.environ.get("COS_AGENT_FILE", "~/.config/cos/agent.json")))).get("names") or {}
except (OSError, ValueError, AttributeError):
    names = {}
for m in local["models"]:
    m["contextWindow"] = want[m["id"]]
    m["maxTokens"] = min(m.get("maxTokens", 8192), want[m["id"]] // 2)
    if isinstance(names.get(m["id"]), str) and names[m["id"]].strip() and " (" in m["name"]:
        m["name"] = names[m["id"]].strip() + m["name"][m["name"].index(" ("):]
json.dump(doc, open(out, "w"), indent=2, ensure_ascii=False); open(out, "a").write("\n")

def budget(ctx):
    """Pi asks for at most contextWindow - input - 4096 output tokens and compacts when fewer than reserveTokens are
    free: the reserve keeps up to 6144 tokens for an answer (thinking included) above that margin, and what a
    compaction keeps leaves the prompt, the summary and some turns well under the threshold."""
    reserve = max(2048, min(10240, ctx // 3))
    keep = max(1024, int(0.45 * (ctx - reserve - int(prompt))) // 1024 * 1024)
    return {"reserveTokens": reserve, "keepRecentTokens": keep}

try:
    st = json.load(open(settings))
except FileNotFoundError:
    st = {}
over = st.setdefault("compaction", {}).setdefault("modelOverrides", {})
for k in [k for k in over if k.startswith("local/") and k[6:] not in want]:
    del over[k]
for i, c in want.items():
    over[f"local/{i}"] = budget(c)
if st.get("defaultProvider") == "local" and st.get("defaultModel") not in want:
    st["defaultModel"] = local["models"][0]["id"]
json.dump(st, open(settings, "w"), indent=2); open(settings, "a").write("\n")
PY
}

# step_node_pi: Node and Pi for COS alone: Node in its own folder (on PATH only inside cos) and Pi in COS's own npm
# prefix, so neither replaces a node or pi the user has
step_node_pi() {
  local nd sha tarball; nd=$(node_dir) || die "no Node build for $(arch)"
  tarball="$ENCY_HOME/.cache/cos/${nd##*/}.tar.xz"
  case "$(arch)" in x86_64) sha=$NODE_SHA256_X64 ;; *) sha=$NODE_SHA256_ARM64 ;; esac
  if [ ! -x "$nd/bin/node" ]; then
    fetch "https://nodejs.org/dist/v$NODE_VERSION/${nd##*/}.tar.xz" "$tarball" "$sha"
    run mkdir -p "$ENCY_HOME/.local/opt"; run tar -xJf "$tarball" -C "$ENCY_HOME/.local/opt"
  fi
  pi_install "$nd" "$(cos_dir)/pi"
}

# pi_install NODE_DIR DIR: Pi and the exact packages of manifests/pi/package-lock.json into DIR, each checked against
# its sha512 in the lock; DIR/bin/pi starts it. Install scripts are skipped (Pi's packages need none). An install
# from before the lock (npm install -g) kept Pi in DIR/lib, which is removed.
pi_install() {
  local nd=$1 dir=$2
  run rm -rf "$dir/lib"; run mkdir -p "$dir/bin"
  run cp "$ENCY_REPO/manifests/pi/package.json" "$ENCY_REPO/manifests/pi/package-lock.json" "$dir/"
  run env PATH="$nd/bin:$PATH" npm ci --prefix "$dir" --omit=dev --ignore-scripts --no-audit --no-fund
  run ln -sfn ../node_modules/.bin/pi "$dir/bin/pi"
}

step_python() {
  local v="$ENCY_HOME/.local/share/cartridges/venv"
  python_ok python3 || die "the cartridges need Python $PYTHON_MIN or newer (python3 is $(python3 -V 2>&1))"
  [ -x "$v/bin/python" ] || run python3 -m venv "$v"
  # every package is pinned with its sha256 (manifests/requirements.txt), so pip installs nothing else
  run "$v/bin/pip" install -q --disable-pip-version-check --require-hashes -r "$ENCY_REPO/manifests/requirements.txt"
}

# python_ok PYTHON: that Python is PYTHON_MIN or newer
python_ok() {
  "$1" -c 'import sys; want = tuple(int(n) for n in sys.argv[1].split(".")); sys.exit(sys.version_info[:2] < want)' "$PYTHON_MIN" 2>/dev/null
}

step_kiwix() {
  local key dir prefix f
  for key in $(cfg KIWIX); do
    dir=$(awk -F'\t' -v k="$key" '$1 == k { print $2 }' "$ENCY_REPO/manifests/kiwix.tsv")
    prefix=$(awk -F'\t' -v k="$key" '$1 == k { print $3 }' "$ENCY_REPO/manifests/kiwix.tsv")
    [ -n "$dir" ] || { warn "unknown Kiwix key $key"; continue; }
    f=$(kiwix_latest "$dir" "$prefix"); [ -n "$f" ] || die "no $prefix dump found at $dir"
    fetch "$dir$f" "$(cfg DATA_DIR)/kiwix/$f" "$(kiwix_sha "$dir$f")"
  done
  [ -n "$(cfg KIWIX)" ] || [ -n "$(newest_zim "$(cfg DATA_DIR)/kiwix" "")" ] \
    || warn "no Kiwix archives chosen or found: the lookup can only search your books (re-run the wizard to add Wikipedia)"
}

# lookup_tools_ok: the compiled lookup tools are all in place
lookup_tools_ok() {
  local b
  for b in lkbuild lkdump lookupd lkbooks; do [ -x "$ENCY_HOME/.local/share/cartridges/lookup/bin/$b" ] || return 1; done
}
# lookup_libs_ok: the libzim and Xapian headers the lookup tools compile against are installed
lookup_libs_ok() { printf '#include <zim/archive.h>\n#include <xapian.h>\n' | "${CXX:-g++}" -std=c++17 -fsyntax-only -x c++ - >/dev/null 2>&1; }
# lookup_lib_packages FAMILY: the distro packages with those headers (from manifests/packages.tsv)
lookup_lib_packages() { pkg_list "$1" | tr ' ' '\n' | grep -E 'zim|xapian' | paste -sd' ' -; }

# newest_zim DIR PREFIX [DEPTH]: the newest PREFIX*.zim under DIR, DEPTH levels deep (default 1; links count).
# Kiwix names end in the dump's date, so the last name in sort order is the newest.
newest_zim() { find -H "$1" -maxdepth "${3:-1}" -xtype f -name "$2*.zim" -printf '%f\t%p\n' 2>/dev/null | LC_ALL=C sort | tail -n1 | cut -f2- || true; }

# lookup_report: what the lookup can search, with a warning for each missing piece (after every install run)
lookup_report() {
  local z k pre label f
  z="$(cfg DATA_DIR)/kiwix"
  lookup_tools_ok || warn "lookup: the search tools are not built (bin/lookupd is missing): re-run the installer"
  while IFS=$'\t' read -r k _ pre _ label; do
    [ "$k" != bk ] || continue
    f=$(newest_zim "$z" "$pre")
    [ -z "$f" ] || log "lookup: $label from $(basename "$f")"
  done < <(grep -v '^#' "$ENCY_REPO/cartridges/lookup/sources.tsv")
  [ -n "$(newest_zim "$z" wikipedia_en_all)" ] \
    || warn "lookup: no Wikipedia archive in $z: re-run the wizard and tick a Wikipedia download, or put a wikipedia_en_all_*.zim there"
}

# step_books: index the books in the data folder for Pi (kb_search, kb_page), every format books-index reads, offline;
# then the library map in AGENTS.md lists them. Later runs read only new or changed books: run books-index after
# adding books.
step_books() {
  local d; d=$(cfg DATA_DIR)
  if [ -z "$d" ] || [ ! -d "$d" ]; then log "no books folder (${d:-none chosen}): run books-index after adding books"; return 0; fi
  run env LOOKUP_BOOKS="$d" "$(cos_bin_dir)/books-index" || { warn "books-index failed; run it again later"; return 0; }
  [ ! -x "$ENCY_HOME/.local/share/cartridges/bin/library-map" ] || run "$ENCY_HOME/.local/share/cartridges/bin/library-map" || true
}

step_lookup() {
  local c="$ENCY_HOME/.local/share/cartridges/lookup" libs
  if ! lookup_libs_ok; then
    libs=$(lookup_lib_packages "$(os_family)")
    # shellcheck disable=SC2086
    pkg_ensure "the lookup tools" $libs || return 1
    if [ "$ENCY_DRY_RUN" != 1 ] && ! lookup_libs_ok; then
      case "$libs" in
        *zim*) die "the lookup tools cannot compile against libzim and Xapian: install their development packages ($libs) and a C++17 compiler, then re-run the installer" ;;
        *) warn "the lookup needs libzim 9, which this distribution does not package: install it from https://github.com/openzim/libzim and re-run the installer (everything else works without it)"
           return 0 ;;
      esac
    fi
  fi
  # install_all calls steps as `step_X || die`, which disables set -e inside the function;
  # check the build result explicitly or a missing libzim/xapian goes unnoticed.
  run make -C "$c/src" || die "lookup tools failed to build (see the compiler output above)"
  [ "$ENCY_DRY_RUN" = 1 ] || lookup_tools_ok || die "lookup build incomplete: a tool is missing from $c/bin (run make -C $c/src)"
  [ "$(cfg LOOKUP_BUILD)" = yes ] || { log "archive indexes not built yet: run 'cos-index' later (hours for Wikipedia)"; return 0; }
  run env LOOKUP_BOOKS="$(cfg DATA_DIR)" "$c/bin/lookup-build"
}

# step_voice: voice on = the presets and vocabulary in place (step_files installs the extension and cos-voice, and
# step_packages espeak-ng and sox), whisper.cpp built for
# the CPU (the GPU belongs to the model server) with its speech and VAD models, and the presets.
# Voice off = the extension and cos-voice removed, so Pi has no voice keys; downloaded models stay for a later yes.
step_voice() {
  local share="$ENCY_HOME/.local/share/cos-voice" dir src id file
  write_env                                    # VOICE_* settings follow the answers
  if [ "$(cfg VOICE)" != yes ]; then log "skipping voice (VOICE != yes)"; remove_voice_files; return; fi
  run mkdir -p "$share" || return 1              # the extension and cos-voice come with step_files
  seed_voice_settings
  voice_presets_file "$share/voices.tsv" || return 1
  run rm -rf "$share/vocab" "$share/vocab.txt" || return 1
  run cp -a "$ENCY_REPO/manifests/voice-vocab" "$share/vocab" || return 1
  if [ "$(voice_feature dictation)" != yes ]; then log "dictation not chosen (whisper.cpp not built)"; return 0; fi
  if [ "$(cfg VOICE_STT)" = superwhisper ]; then log "speech recognition: Superwhisper (whisper.cpp not built)"; return 0; fi
  dir=$(whisper_dir)
  if [ -x "$dir/whisper-cli" ]; then log "ok: whisper.cpp $WHISPER_TAG"
  else
    src="$ENCY_HOME/.cache/cos/whisper.cpp-$WHISPER_TAG"
    run mkdir -p "$(dirname "$src")" "$dir" || return 1
    [ -d "$src" ] || run git clone --depth 1 --branch "$WHISPER_TAG" https://github.com/ggml-org/whisper.cpp "$src" || return 1
    # static: one self-contained binary (a shared build would point back into the build folder)
    run cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DGGML_CUDA=OFF -DGGML_VULKAN=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON || return 1
    run cmake --build "$src/build" -j "$(cpu_cores)" --target whisper-cli || return 1
    run cp "$src/build/bin/whisper-cli" "$dir/whisper-cli" || return 1
  fi
  id=$(cfg VOICE_MODEL); id=${id:-base}; file=$(voice_model_field "$id" 2)
  if [ -z "$file" ] || [ "$id" = vad ]; then warn "unknown speech model '$id' (see manifests/voice-models.tsv)"; return 1; fi
  fetch "$(voice_model_field "$id" 3)" "$(voice_model_path)" "$(voice_model_field "$id" 4)"
  fetch "$(voice_model_field vad 3)" "$(models_dir)/whisper/$(voice_model_field vad 2)" "$(voice_model_field vad 4)"
}

# voice_presets_file DEST: voices.tsv with only the chosen presets (VOICE_PRESETS; empty = all), default included
voice_presets_file() {
  local want; want=" $(cfg VOICE_PRESETS) $(voice_default_preset) "
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] write $1 (voices:${want% })"; return 0; }
  if [ -z "$(cfg VOICE_PRESETS)" ]; then cp "$ENCY_REPO/manifests/voices.tsv" "$1"; return; fi
  awk -F'\t' -v w="$want" '/^#/ || index(w, " " $1 " ")' "$ENCY_REPO/manifests/voices.tsv" >"$1"
}

step_verify() {
  run env HOME="$ENCY_HOME" "$(cos_internal_bin)/qwen-server" start
  run curl -fsS "http://127.0.0.1:${QWEN_PORT:-9931}/health"
  if [ "$(cfg VOICE)" = yes ]; then
    run env HOME="$ENCY_HOME" "$(cos_bin_dir)/cos-voice" selftest \
      || warn "voice selftest failed: check espeak-ng and sox, then run cos-voice selftest"
  fi
}

install_all() {
  # bash variables are dynamically scoped: a step that assigns an undeclared s or step would rename the step being
  # recorded, so the loop variable has a name no step uses
  local _ency_step
  hw_snapshot
  for _ency_step in $STEPS; do
    if step_done "$_ency_step"; then log "== $_ency_step: already done"; continue; fi
    log "== $_ency_step"; "step_$_ency_step" || die "step $_ency_step failed (re-run install.sh to resume)"; mark_done "$_ency_step"
  done
  lookup_report
  log "COS is installed. Start it with: cos"
  path_setup
}

# path_line BIN: the shell line that adds BIN to PATH (reads well for the default ~/.local/bin)
path_line() {
  local bin=$1
  if [ "$bin" = "$ENCY_HOME/.local/bin" ] && [ "$ENCY_HOME" = "$HOME" ]; then
    printf '%s\n' 'export PATH="$HOME/.local/bin:$PATH"'
  else
    printf 'export PATH="%s:$PATH"\n' "$bin"
  fi
}

# path_rc_files: the startup file(s) for the login and interactive shell in $SHELL
path_rc_files() {
  case "${SHELL##*/}" in
    zsh) printf '%s\n' "$ENCY_HOME/.zshrc" ;;
    bash)
      printf '%s\n' "$ENCY_HOME/.bashrc"
      if [ -f "$ENCY_HOME/.bash_profile" ]; then printf '%s\n' "$ENCY_HOME/.bash_profile"
      elif [ -f "$ENCY_HOME/.bash_login" ]; then printf '%s\n' "$ENCY_HOME/.bash_login"
      else printf '%s\n' "$ENCY_HOME/.profile"; fi ;;
    *) printf '%s\n' "$ENCY_HOME/.profile" ;;
  esac
}

# path_setup: the public commands are symlinked into $ENCY_BIN_DIR (normally ~/.local/bin). When the shell does not
# look there yet, offer to add it to the shell's startup file(s) (asked only of a person at a terminal, or taken as
# yes with --yes); --no-modify-path tells it to only print the instructions.
path_setup() {
  local bin display line marker_b='# >>> COS initialize >>>' marker_e='# <<< COS initialize <<<'
  local f fdir files=() need=()
  bin=$(cos_bin_dir)
  line=$(path_line "$bin")
  display=$bin
  case "$bin" in "$ENCY_HOME"/*) display="~/${bin#"$ENCY_HOME"/}" ;; esac
  case ":$PATH:" in *":$bin:"*) return 0 ;; esac
  if [ "${ENCY_NO_MODIFY_PATH:-0}" = 1 ]; then
    log "to make cos available in new terminals, add $display to your PATH: $line"
    return 0
  fi
  if [ "$ENCY_DRY_RUN" = 1 ] || { [ "$ENCY_YES" != 1 ] && ! interactive; }; then
    log "to start COS, type $display/cos, or add this line to your shell startup file and open a new terminal: $line"
    return 0
  fi
  if [ "${SHELL##*/}" = fish ]; then
    fdir="$ENCY_HOME/.config/fish/conf.d"; f="$fdir/cos.fish"
    if grep -qsF "$bin" "$f"; then log "open a new terminal, then type cos ($display is added in $f)"; return 0; fi
    if ui_yesno "Your terminal does not look in $display, where cos is installed. Add it to $f so typing cos works in every new terminal?" y; then
      run mkdir -p "$fdir"
      printf '# COS: its commands are in %s\nfish_add_path -g "%s"\n' "$display" "$bin" >>"$f"
      log "added $display to $f (fish_add_path $display): open a new terminal, then type cos"
    else
      log "to start COS, type $display/cos, or add this line to your shell startup file and open a new terminal: $line"
    fi
    return 0
  fi
  mapfile -t files < <(path_rc_files)
  for f in "${files[@]}"; do grep -qsF "$marker_b" "$f" || need+=("$f"); done
  if [ ${#need[@]} -eq 0 ]; then log "open a new terminal, then type cos ($display is added in ${files[*]})"; return 0; fi
  if ui_yesno "Your terminal does not look in $display, where cos is installed. Add it to ${need[*]}, so that typing cos works in every new terminal?" y; then
    for f in "${need[@]}"; do
      run mkdir -p "$(dirname "$f")"
      if [ "$ENCY_DRY_RUN" != 1 ]; then
        printf '\n%s\n%s\n%s\n' "$marker_b" "$line" "$marker_e" >>"$f"
      fi
    done
    log "added $display to ${need[*]}: open a new terminal, then type cos"
  else
    log "to start COS, type $display/cos, or add this line to your shell startup file and open a new terminal: $line"
  fi
}
