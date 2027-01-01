# shellcheck shell=bash
# steps: each step_X is idempotent; install_all runs them in order and records progress in $ENCY_STATE.
# Layout:
#   ~/.local/share/cartridges  ~/.local/share/cos/{pi,agent}  ~/.local/bin  ~/.local/share/llm-models
#   ~/.local/opt/llama.cpp-TAG  ~/.local/opt/node-vVERSION-linux-ARCH
# COS runs its own Pi (cos/pi) on its own Pi folder (cos/agent, through PI_CODING_AGENT_DIR): a Pi of the user's,
# its pi command and its ~/.pi/agent, is neither used nor changed.
#   voice (optional): ~/.local/opt/whisper.cpp-TAG  ~/.local/share/llm-models/whisper  ~/.local/share/cos-voice
#   developer tools (optional): ~/.espressif (ESP-IDF and its tools, installed by Espressif's EIM)  ~/.cache/cos/eim-*
ENCY_HOME=${ENCY_HOME:-$HOME}
ENCY_STATE=${ENCY_STATE:-$ENCY_HOME/.local/state/cos/state}
ENCY_ENV=${ENCY_ENV:-$ENCY_HOME/.config/cos/env}
# tokens of the fixed prompt Pi sends before any message (tool schemas, rules, AGENTS.md): compaction budgets leave room for it
PI_PROMPT_TOKENS=8000
STEPS="packages files llama probe models node_pi python devtools books kiwix indexes lookup voice verify"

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
    packages) echo "done:$(cfg VOICE):$(cfg GPU_VENDOR):$(cfg BACKEND):$(cfg DEVTOOLS):$(tree_sum "$ENCY_REPO"/manifests/*packages.tsv)" ;;
    devtools) echo "done:$(cfg DEVTOOLS):$IDF_VERSION:$EIM_VERSION" ;;
    llama) echo "done:$LLAMA_TAG:$(cfg BACKEND):$(cfg GPU)" ;;
    # new hardware: measured again; a probe that measured nothing (offline, llama-bench failed) names the time, so the
    # next run tries again
    probe) local r=""; [ "${ENCY_NO_PROBE:-0}" = 1 ] || [ -n "$(kv_get "$ENCY_STATE" probe_cpu_tps)" ] || r=":unmeasured $(date +%s)"
           echo "done:${ENCY_NO_PROBE:-0}:$LLAMA_TAG:$(llama_backend):$(cfg GPU):$(cfg VRAM_MIB):$(ram_mib)$r" ;;
    models) echo "done:$(cfg VRAM_MIB):$(cfg SLOT_core):$(cfg SLOT_fast):$(cfg SLOT_abl):$(cfg SLOT_uabl):$(tree_sum "$ENCY_REPO/templates")" ;;   # a changed profile template re-renders the profiles
    voice) echo "done:$(cfg VOICE):$(cfg VOICE_DICTATION):$(cfg VOICE_SPEAK):$(cfg VOICE_PRESETS):$(cfg VOICE_PRESET):$(cfg VOICE_DOMAINS):$(cfg VOICE_MODEL):$(cfg VOICE_STT):$(tree_sum \
      "$ENCY_REPO"/manifests/voice*.tsv "$ENCY_REPO/manifests/voice-vocab"):$WHISPER_TAG" ;;
    books) echo "done:$(cfg DATA_DIR):$(tree_sum "$ENCY_REPO/cartridges/bin/library-map")" ;;   # a new map format reaches AGENTS.md
    kiwix) local z; z=$(cfg ZIM_DIR); echo "done:$(cfg DATA_DIR):$(cfg KIWIX)${z:+:$z}" ;;   # ZIM_DIR only when set: old stamps stay valid
    # done once every prebuilt index that fits an archive on disk is in place: while one is pending (its download
    # failed), the stamp changes with the time, so the next run tries again
    indexes) local p; p=$(indexes_pending); echo "done:$(index_dir):$(tree_sum "$ENCY_REPO/manifests/indexes.tsv")${p:+:pending $p$(date +%s)}" ;;
    node_pi) echo "done:$NODE_VERSION:$(tree_sum "$ENCY_REPO/manifests/pi"):$(cos_dir)/pi" ;;
    python) echo "done:$(tree_sum "$ENCY_REPO/manifests/requirements.txt")" ;;
    lookup) echo "done:$(cfg LOOKUP_BUILD):$(lookup_tools_ok && echo built || echo missing):$(tree_sum "$ENCY_REPO/cartridges/lookup/src")" ;;
    files) echo "done:$(cfg VOICE):$(desktop_wanted):$(cfg SLOT_core):$(cfg SLOT_fast):$(cfg SLOT_abl):$(cfg SLOT_uabl):$(cfg ZIM_DIR):$(cfg INDEX_DIR):$(tree_sum "$ENCY_REPO/cartridges" "$ENCY_REPO/pi-agent" "$ENCY_REPO/bin")" ;;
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

# system_packages: every distro package the chosen answers need (base, voice, Developer tools, and the Vulkan driver
# for the GPU)
system_packages() {
  local fam; fam=$(os_family)
  pkg_list "$fam"
  if [ "$(cfg VOICE)" = yes ]; then pkg_list "$fam" voice-packages.tsv; fi
  if [ "$(cfg DEVTOOLS)" = yes ]; then pkg_list "$fam" devtools-packages.tsv; fi
  if [ "$(cfg BACKEND)" = vulkan ]; then gpu_packages "$fam" "$(cfg GPU_VENDOR)"; fi
}

step_packages() {
  pkg_cmd "$(os_family)" >/dev/null || { warn "unknown distro: install the packages listed in manifests/packages.tsv yourself"; return 0; }
  # shellcheck disable=SC2046
  pkg_ensure "COS" $(system_packages) || return 1
  [ "$(cfg DEVTOOLS)" != yes ] || serial_join                  # right after the packages, while sudo still remembers
}

# serial_group: the group that owns USB serial ports here (a plugged-in board's port, else uucp on Arch, dialout on
# Debian, Fedora and openSUSE); empty when there is neither
serial_group() {
  local p
  for p in /dev/ttyUSB* /dev/ttyACM*; do [ -e "$p" ] && { stat -c %G "$p"; return; }; done
  for p in uucp dialout; do getent group "$p" >/dev/null && { echo "$p"; return; }; done
}

# serial_join: add the user to the serial-port group, so esp-board can flash and monitor ESP32 boards (the user ticked
# Developer tools, whose description says so). It takes effect at the next login.
serial_join() {
  local g u; g=$(serial_group); u=$(id -un)
  [ -n "$g" ] || { warn "no serial-port group (uucp or dialout) on this system: ESP32 boards need a udev rule instead"; return 0; }
  id -nG "$u" | tr ' ' '\n' | grep -qx "$g" && return 0
  local su=sudo; [ "${ENCY_UID:-$(id -u)}" != 0 ] || su=
  run $su usermod -aG "$g" "$u" || { warn "could not add $u to $g: run sudo usermod -aG $g $u"; return 0; }
  log "added $u to the $g group for ESP32 boards: log out and back in for it to take effect"
}

# gpu_packages FAMILY VENDOR: the Vulkan loader and driver for that GPU (manifests/gpu-packages.tsv); the NVIDIA
# driver itself is never installed here, because it has to match the kernel
gpu_packages() { awk -F'\t' -v f="$1" -v v="${2:-none}" '!/^#/ && $1 == f && $2 == v { print $3 }' "$ENCY_REPO/manifests/gpu-packages.tsv"; }

# copy_tree SRC DEST: copy a repo folder into place without touching runtime data already there.
# --remove-destination replaces an existing symlink instead of writing through it (a shared AGENTS.md linked into
# the Pi folder must never be overwritten by the copy).
copy_tree() {
  run mkdir -p "$2" || return 1
  run cp -a --remove-destination "$1/." "$2/" || return 1
}

# retire_old_cartridges: the language and domain cartridges became packs (cartridges/packs/<id>), the lookup
# cartridge became quick mode and the train mode became the /train command; the copy never deletes, so the old
# installed files go here (cards would be indexed twice, and a mode file would load). A casebook of verified solutions
# moves with its pack.
retire_old_cartridges() {
  local c="$ENCY_HOME/.local/share/cartridges" id
  for id in c99 asm-x86 asm-riscv asm-xtensa electronics; do
    [ -f "$c/$id/cartridge.json" ] || continue
    if [ -d "$c/$id/casebook" ]; then
      run mkdir -p "$c/packs/$id/casebook" || return 1
      run cp -a "$c/$id/casebook/." "$c/packs/$id/casebook/" || return 1
    fi
    run rm -rf "${c:?}/$id" || return 1
  done
  run rm -f "$c/lookup/cartridge.json" "$c/lookup/PROMPT.md" "$c/train/cartridge.json" "$c/train/PROMPT.md" || return 1
}

step_files() {
  copy_tree "$ENCY_REPO/cartridges" "$ENCY_HOME/.local/share/cartridges" || return 1
  retire_old_cartridges || return 1
  adopt_pi_agent && release_pi_agent || return 1
  install_pi_agent || return 1                                    # auth.json and sessions/ are never in the repo
  copy_tree "$ENCY_REPO/bin" "$ENCY_HOME/.local/bin" || return 1
  [ "$(cfg VOICE)" = yes ] || remove_voice_files || return 1
  if [ "$(desktop_wanted)" = yes ]; then install_desktop_panel || return 1; else remove_desktop_files || return 1; fi
  pi_models || return 1
  write_env || return 1
}

# seed_voice_settings: the voice extension's first settings (~/.config/cos/voice.json): replies spoken when
# chosen, in the default voice, and the wake word on when dictation is installed (it needs speech recognition).
# Only when there are none: later choices are made in Pi (/voice) and kept.
seed_voice_settings() {
  local f="$ENCY_HOME/.config/cos/voice.json"
  [ -e "$f" ] && return 0
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] first voice settings in $f"; return 0; }
  mkdir -p "$(dirname "$f")" || return 1
  printf '{\n  "speak": %s,\n  "preset": "%s",\n  "wake": %s\n}\n' "$(feature_json speak)" "$(voice_default_preset)" \
    "$(feature_json dictation)" >"$f" || return 1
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
  if [ "$ENCY_DRY_RUN" = 1 ]; then copy_tree "$ENCY_REPO/pi-agent" "$dir" || return 1; log "[dry-run] keep your settings and AGENTS.md rules"; return 0; fi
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
prev_map = lmap(prev)                                               # generated per machine: keep the old one across installs
if prev_map:
    text = text.replace(lmap(text), prev_map) if lmap(text) else text.rstrip("\n") + "\n\n" + prev_map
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

# on_omarchy: the omarchy command and Hyprland are here, so the desktop tools can work
on_omarchy() { have omarchy && have hyprctl; }

# desktop_wanted: yes or no for the desktop tools. An answers file without DESKTOP (or with "auto") gets them on an
# Omarchy desktop and not elsewhere.
desktop_wanted() {
  case "$(cfg DESKTOP)" in
    yes | no) cfg DESKTOP ;;
    *) on_omarchy && echo yes || echo no ;;
  esac
}

# remove_desktop_files: desktop control off means no desktop extension in Pi, no desktop cartridge, no cos-desktop,
# no panel and no panel key
remove_desktop_files() {
  local ext cart bin="$ENCY_HOME/.local/bin/cos-desktop" panel; panel=$(panel_dir)
  ext="$(cos_agent_dir)/extensions/desktop"; cart="$ENCY_HOME/.local/share/cartridges/desktop"
  if [ -e "$ext" ] || [ -e "$cart" ] || [ -e "$bin" ] || [ -e "$panel" ]; then
    run rm -rf "$ext" "$cart" "$bin" "$panel" || return 1; log "desktop control is off: no desktop tools in Pi"
  fi
  unbind_panel_key
}

# the COS panel: an Omarchy shell plugin summoned with a key (cartridges/desktop/panel)
PANEL_ID=cos.assistant
PANEL_KEY="SUPER + ALT + A"
SELECTION_KEY="SUPER + ALT + E"   # ask about the selected text
SCREEN_KEY="SUPER + ALT + R"      # ask about the text in a screen region
PANEL_BEGIN="-- cos:begin (COS's installer manages this block)"
PANEL_END="-- cos:end"
panel_dir() { echo "$ENCY_HOME/.config/omarchy/plugins/$PANEL_ID"; }
hypr_bindings() { echo "$ENCY_HOME/.config/hypr/bindings.lua"; }

# install_desktop_panel: on an Omarchy desktop, the panel plugin, enabled, and its key. The shell keeps a plugin's
# code once loaded, so changed panel files mean a shell restart when one is running.
install_desktop_panel() {
  on_omarchy || return 0
  local dir src="$ENCY_REPO/cartridges/desktop/panel" changed=yes; dir=$(panel_dir)
  [ -d "$dir" ] && diff -rq "$src" "$dir" >/dev/null 2>&1 && changed=no
  copy_tree "$src" "$dir" || return 1
  bind_panel_key || return 1
  [ "$ENCY_DRY_RUN" = 1 ] && return 0
  # the shell summons only enabled plugins, and nothing enables this one later: say how when it cannot be done now
  if have omarchy-shell && omarchy-shell shell ping >/dev/null 2>&1; then
    omarchy-shell shell rescanPlugins >/dev/null 2>&1 || true
    if omarchy plugin enable "$PANEL_ID" >/dev/null 2>&1; then
      if [ "$changed" = yes ]; then omarchy restart shell >/dev/null 2>&1 || true; fi
      [ -f "$(hypr_bindings)" ] && log "COS panel: $PANEL_KEY (about the selection: $SELECTION_KEY, a screen region: $SCREEN_KEY)" \
        || warn "COS panel installed, but $(hypr_bindings) is missing, so $PANEL_KEY was not bound"
      return 0
    fi
    warn "could not enable the COS panel: run omarchy plugin enable $PANEL_ID"
  else
    warn "the Omarchy shell is not running: after logging in, run omarchy plugin enable $PANEL_ID for the COS panel ($PANEL_KEY)"
  fi
}

# reload_hypr: Hyprland reads its changed bindings
reload_hypr() { if have hyprctl; then hyprctl reload >/dev/null 2>&1 || true; fi; }

# panel_key_block: the marked block of the panel's keys: the panel, and the panel with the selected text or a screen
# region's text attached (cos-desktop grab)
panel_key_block() {
  local grab="$ENCY_HOME/.local/bin/cos-desktop grab"
  printf '%s\n' "$PANEL_BEGIN" \
    "o.bind(\"$PANEL_KEY\", \"COS assistant\", \"omarchy-shell shell summon $PANEL_ID '{}'\")" \
    "o.bind(\"$SELECTION_KEY\", \"Ask COS about the selection\", \"$grab selection\")" \
    "o.bind(\"$SCREEN_KEY\", \"Ask COS about a screen region\", \"$grab screen\")" \
    "$PANEL_END"
}

# bind_panel_key: the panel's keys, as a marked block in the user's Hyprland bindings (their other lines stay); a
# block from an earlier install that differs is replaced
bind_panel_key() {
  local f; f=$(hypr_bindings)
  [ -f "$f" ] || return 0
  [ "$(awk -v b="$PANEL_BEGIN" -v e="$PANEL_END" '$0 == b { on = 1 } on { print } on && $0 == e { exit }' "$f")" = "$(panel_key_block)" ] \
    && return 0
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] $PANEL_KEY, $SELECTION_KEY and $SCREEN_KEY for the COS panel in $f"; return 0; }
  if grep -qF -- "$PANEL_BEGIN" "$f"; then
    unbind_panel_key
    grep -qF -- "$PANEL_BEGIN" "$f" && return 0          # a block with no end line stays, and unbind said so
  fi
  printf '\n%s\n' "$(panel_key_block)" >>"$f"
  reload_hypr
}

# unbind_panel_key: the marked block out of the user's Hyprland bindings. A block whose end marker is gone is left as
# it is (with a warning), so no line of theirs is dropped; the file is rewritten in place, so a linked bindings file
# (dotfiles) stays a link.
unbind_panel_key() {
  local f tmp; f=$(hypr_bindings)
  [ -f "$f" ] && grep -qF -- "$PANEL_BEGIN" "$f" || return 0
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] remove the COS panel key from $f"; return 0; }
  tmp=$(mktemp) || return 1
  if ! awk -v b="$PANEL_BEGIN" -v e="$PANEL_END" '
      { l = $0; sub(/[ \t\r]+$/, "", l) }
      l == b { skip = 1; held = $0 "\n"; next }
      skip { held = held $0 "\n"; if (l == e) { skip = 0; held = "" }; next }
      { print }
      END { printf "%s", held; exit skip }' "$f" >"$tmp"; then
    rm -f "$tmp"; warn "the COS panel key block in $f has no end line ($PANEL_END): remove it by hand"; return 0
  fi
  cat "$tmp" >"$f"; rm -f "$tmp"
  reload_hypr
}

# remove_voice_files: voice off means Pi has no voice extension (no voice keys) and there is no cos-voice
remove_voice_files() {
  local ext bin="$ENCY_HOME/.local/bin/cos-voice"; ext="$(cos_agent_dir)/extensions/voice"
  if [ -e "$ext" ] || [ -e "$bin" ]; then run rm -rf "$ext" "$bin" || return 1; log "voice is off: no voice extension in Pi"; fi
  return 0
}

# cos_tier: how fast the model's device is, for the agent's per-request limits (COS_TIER): gpu, igpu (graphics built
# into the CPU, sharing its memory) or cpu. On igpu and cpu the agent halves its thinking budgets and cuts web output
# shorter: they generate about five times slower than a 4 GB discrete card.
cos_tier() {
  [ "$(cfg BACKEND)" = cpu ] && { echo cpu; return; }
  case "$(cfg GPU_KIND)" in igpu) echo igpu ;; cpu | "") echo cpu ;; *) echo gpu ;; esac
}

# zim_dir: the folder of the Kiwix archives (downloads go there too): ZIM_DIR from the answers, an absolute path, by
# default kiwix/ in the data folder
zim_dir() { local d; d=$(cfg ZIM_DIR); echo "${d:-$(cfg DATA_DIR)/kiwix}"; }
# index_dir: the folder of the lookup's published indexes: INDEX_DIR from the answers, an absolute path, by default
# index/ in the data folder
index_dir() { local d; d=$(cfg INDEX_DIR); echo "${d:-$(cfg DATA_DIR)/index}"; }

write_env() {
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] write $ENCY_ENV"; return 0; }
  mkdir -p "$(dirname "$ENCY_ENV")" || return 1
  {
    printf '# written by COS install.sh\n'
    printf 'LLAMA_DIR="%s"\nLLAMA_DEVICE="%s"\nLOOKUP_BOOKS="%s"\nLOOKUP_ZIMS="%s"\nLOOKUP_INDEX="%s"\n' \
      "$(llama_dir "$(llama_backend)")" "$(kv_get "$ENCY_STATE" llama_device)" "$(cfg DATA_DIR)" "$(zim_dir)" "$(index_dir)"
    printf 'export LLAMA_DIR LLAMA_DEVICE LOOKUP_BOOKS LOOKUP_ZIMS LOOKUP_INDEX\n'
    printf 'COS_PI="%s"\nCOS_NODE="%s"\nCOS_AGENT_DIR="%s"\nCOS_TIER="%s"\nexport COS_PI COS_NODE COS_AGENT_DIR COS_TIER\n' \
      "$(cos_dir)/pi/bin/pi" "$(node_dir)/bin" "$(cos_agent_dir)" "$(cos_tier)"
    if [ "$(cfg VOICE)" = yes ]; then
      local stt; stt=$(cfg VOICE_STT); [ "$(voice_feature dictation)" = yes ] || stt=none
      printf 'VOICE_STT="%s"\nVOICE_WHISPER_DIR="%s"\nVOICE_MODEL="%s"\nVOICE_VAD="%s"\nVOICE_PRESET="%s"\nVOICE_DOMAINS="%s"\n' \
        "${stt:-auto}" "$(whisper_dir)" "$(voice_model_path)" "$(models_dir)/whisper/$(voice_model_field vad 2)" \
        "$(voice_default_preset)" "$(voice_domains)"
      printf 'export VOICE_STT VOICE_WHISPER_DIR VOICE_MODEL VOICE_VAD VOICE_PRESET VOICE_DOMAINS\n'
    fi
  } >"$ENCY_ENV" || return 1
  return 0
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
    fetch "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_TAG/$file" "$tmp/$file" "$sha" || return 1
    [ "$rt" = - ] || fetch "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_TAG/$rt" "$tmp/$rt" "$rtsha" || return 1
    run rm -rf "$tmp/llama-x" || return 1
    run mkdir -p "$tmp/llama-x" || return 1
    run tar -xzf "$tmp/$file" -C "$tmp/llama-x" || return 1
    if [ "$rt" != - ]; then run tar -xzf "$tmp/$rt" -C "$tmp/llama-x" || return 1; fi
    [ "$ENCY_DRY_RUN" = 1 ] && return 0
    # the programs and the CUDA runtime unpack into folders of their own; both belong next to llama-server
    d=$(find "$tmp/llama-x" -name llama-server -type f | head -n1)
    for d in "$tmp/llama-x" "$tmp/llama-x"/*/ ${d:+"$(dirname "$d")"}; do
      [ -d "$d" ] || continue
      find "$d" -maxdepth 1 ! -type d -exec cp -a {} "$dir/" \; || return 1
    done
    rm -rf "$tmp/llama-x" || return 1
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
      continue
    fi
    if [ "$ENCY_DRY_RUN" != 1 ]; then kv_set "$ENCY_STATE" llama_backend "$b"; kv_set "$ENCY_STATE" llama_device "$dev"; fi
    write_env || return 1
    log "llama.cpp $LLAMA_TAG: $(backend_label "$b")${dev:+ on $dev}"
    return 0
  done
  return 1
}

# probe_run LLAMA_DIR MODEL DEVICE: the tokens a second llama-bench generates with MODEL on DEVICE ("none": the CPU),
# PROBE_TOKENS tokens twice; "" when it cannot run (no llama-bench, no memory left on the device)
probe_run() {
  local ngl=99; [ "$3" = none ] && ngl=0
  [ -x "$1/llama-bench" ] || return 0
  LD_LIBRARY_PATH="$1" timeout 300 "$1/llama-bench" -m "$2" -p 0 -n "$PROBE_TOKENS" -r 2 -ngl "$ngl" -dev "$3" \
    -t "$(physical_cores)" -o jsonl 2>/dev/null | sed -n 's/.*"avg_ts": *\([0-9][0-9]*\).*/\1/p' | tail -1
}

# step_probe: measure this machine's generation speed, for the models step's defaults (default_for, est_tps): the
# probe model (PROBE_MODEL, a small catalogue row) runs on the GPU the server will use and on the CPU. Offline, with
# --no-probe, or when a run fails, nothing is recorded and the defaults come from the detected hardware alone.
step_probe() {
  local md f dev dir g="" c=""
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] speed probe: llama-bench $(cat_field "$PROBE_MODEL" 7) on the GPU and the CPU"; return 0; }
  kv_set "$ENCY_STATE" probe_gpu_tps ""; kv_set "$ENCY_STATE" probe_cpu_tps ""
  if [ "${ENCY_NO_PROBE:-0}" = 1 ]; then log "speed probe skipped (--no-probe): models are chosen from the detected hardware"; return 0; fi
  md=$(models_dir); f="$md/$(cat_field "$PROBE_MODEL" 7)"
  fetch "$(cat_field "$PROBE_MODEL" 8)" "$f" "$(cat_field "$PROBE_MODEL" 9)" \
    || { warn "speed probe: could not download its model, so models are chosen from the detected hardware"; return 0; }
  dir=$(llama_dir "$(llama_backend)"); dev=$(kv_get "$ENCY_STATE" llama_device)
  if [ -n "$dev" ] && [ "$(llama_backend)" != cpu ]; then
    g=$(probe_run "$dir" "$f" "$dev")
    [ -n "$g" ] || { warn "speed probe: llama-bench could not run on $dev (is its memory in use?), so models are chosen from the detected hardware"; return 0; }
  fi
  c=$(probe_run "$dir" "$f" none)
  [ -n "$c" ] || { warn "speed probe: llama-bench could not run on the CPU, so models are chosen from the detected hardware"; return 0; }
  kv_set "$ENCY_STATE" probe_gpu_tps "${g:-0}"; kv_set "$ENCY_STATE" probe_cpu_tps "$c"
  log "speed probe on this machine: ${g:+$dev $g tok/s, }CPU $c tok/s ($(cat_field "$PROBE_MODEL" 3))"
}

# slot_model SLOT: model id chosen for a picker slot ("" when skipped)
slot_model() { local m; m=$(cfg "SLOT_$1"); [ "$m" = skip ] && m=""; echo "$m"; }

step_models() {
  local md slot id vram f u s; md=$(models_dir); vram=$(cfg VRAM_MIB); vram=${vram:-0}
  run mkdir -p "$md/profiles" "$md/lookup" || return 1
  run cp "$ENCY_REPO/templates/chat/qwen3.5.jinja" "$md/profiles/qwen3.5.jinja" || return 1    # the profiles' chat template
  while IFS=$'\t' read -r f u s; do fetch "$u" "$md/lookup/$f" "$s" || return 1; done < <(grep -v '^#' "$ENCY_REPO/manifests/lookup-models.tsv")
  for slot in core fast abl uabl; do
    id=$(slot_model "$slot"); [ -n "$id" ] || { run rm -f "$md/profiles/$slot.conf" || return 1; continue; }
    fetch "$(cat_field "$id" 8)" "$md/$(cat_field "$id" 7)" "$(cat_field "$id" 9)" || return 1
    if [ "$ENCY_DRY_RUN" = 1 ]; then log "[dry-run] render profile $slot from $id"
    else render_profile "$id" "$slot" "$vram" "$md" >"$md/profiles/$slot.conf" || return 1; fi
  done
  pi_models || return 1
}

# pi_models: Pi's /model picker lists only the assistants that have a model, each with its profile's context size, and
# its default (when the one set has no model) is Skynet, else the first of them. Each also gets compaction budgets sized to its window (see pi_budget). The tuned
# assistants cos-train deployed (deployed.json in the training folder) are kept, each beside the assistant it was
# trained for. Leaves Pi's files alone until a profile exists.
pi_models() {
  local md slot pairs=() ctx dir; dir=$(cos_agent_dir)
  md=$(models_dir)
  for slot in core fast abl uabl; do
    [ -f "$md/profiles/$slot.conf" ] || continue
    ctx=""; [ ! -f "$md/profiles/$slot.local.conf" ] \
      || ctx=$(awk '$1 == "ctx-size" { print $2; exit }' "$md/profiles/$slot.local.conf")   # Options' change first
    [ -n "$ctx" ] || ctx=$(awk '$1 == "ctx-size" { print $2; exit }' "$md/profiles/$slot.conf"); pairs+=("$slot=${ctx:-8192}")
  done
  [ ${#pairs[@]} -gt 0 ] || return 0
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] Pi models: ${pairs[*]}"; return 0; }
  [ -f "$dir/models.json" ] || return 0
  have python3 || { warn "python3 is missing, so Pi lists every assistant, even ones without a model"; return 0; }
  COS_AGENT_FILE="$ENCY_HOME/.config/cos/agent.json" COS_DEPLOYED_FILE="$ENCY_HOME/.local/share/cos/training/deployed.json" \
    python3 - "$ENCY_REPO/pi-agent/models.json" "$dir/models.json" "$dir/settings.json" "$PI_PROMPT_TOKENS" "$md/profiles" "${pairs[@]}" <<'PY'
import json, os, sys
src, out, settings, prompt, profiles, *pairs = sys.argv[1:]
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
try:                                              # tuned assistants deployed by cos-train
    deployed = json.load(open(os.environ.get("COS_DEPLOYED_FILE", ""))).get("entries") or []
except (OSError, ValueError, AttributeError):
    deployed = []
for e in deployed:
    base = next((m for m in local["models"] if m["id"] == ids.get(e.get("slot"))), None)
    if base and isinstance(e.get("id"), str) and e["id"] not in want:
        window = want[base["id"]]
        profile = str(e.get("profile") or "")                       # a tuned profile caps ctx-size to leave VRAM headroom
        if profile and os.path.basename(profile) == profile:
            try:
                for line in open(os.path.join(profiles, f"{profile}.conf"), encoding="utf8"):
                    key, sep, val = line.strip().partition(" ")
                    if key == "ctx-size" and sep:
                        try: window = min(window, int(val.strip()))
                        except ValueError: pass
            except OSError:
                pass
        local["models"].append({**base, "id": e["id"], "name": e.get("name") or e["id"], "contextWindow": window})
        want[e["id"]] = window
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
if st.get("defaultProvider") == "local" and st.get("defaultModel") not in want:    # Skynet when installed, else the first
    st["defaultModel"] = ids["uabl"] if ids["uabl"] in want else local["models"][0]["id"]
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
    fetch "https://nodejs.org/dist/v$NODE_VERSION/${nd##*/}.tar.xz" "$tarball" "$sha" || return 1
    run mkdir -p "$ENCY_HOME/.local/opt" || return 1
    run tar -xJf "$tarball" -C "$ENCY_HOME/.local/opt" || return 1
  fi
  pi_install "$nd" "$(cos_dir)/pi" || return 1
}

# pi_install NODE_DIR DIR: Pi and the exact packages of manifests/pi/package-lock.json into DIR, each checked against
# its sha512 in the lock; DIR/bin/pi starts it. Install scripts are skipped (Pi's packages need none). An install
# from before the lock (npm install -g) kept Pi in DIR/lib, which is removed.
pi_install() {
  local nd=$1 dir=$2
  run rm -rf "$dir/lib" || return 1
  run mkdir -p "$dir/bin" || return 1
  run cp "$ENCY_REPO/manifests/pi/package.json" "$ENCY_REPO/manifests/pi/package-lock.json" "$dir/" || return 1
  run env PATH="$nd/bin:$PATH" npm ci --prefix "$dir" --omit=dev --ignore-scripts --no-audit --no-fund || return 1
  run ln -sfn ../node_modules/.bin/pi "$dir/bin/pi" || return 1
}

step_python() {
  local v="$ENCY_HOME/.local/share/cartridges/venv"
  python_ok python3 || die "the cartridges need Python $PYTHON_MIN or newer (python3 is $(python3 -V 2>&1))"
  if [ ! -x "$v/bin/python" ]; then run python3 -m venv "$v" || return 1; fi
  # every package is pinned with its sha256 (manifests/requirements.txt), so pip installs nothing else
  run "$v/bin/pip" install -q --disable-pip-version-check --require-hashes -r "$ENCY_REPO/manifests/requirements.txt" || return 1
}

# python_ok PYTHON: that Python is PYTHON_MIN or newer
python_ok() {
  "$1" -c 'import sys; want = tuple(int(n) for n in sys.argv[1].split(".")); sys.exit(sys.version_info[:2] < want)' "$PYTHON_MIN" 2>/dev/null
}

# step_kiwix: each chosen archive downloaded (kiwix_pick: the dump a prebuilt lookup index exists for, else the newest)
step_kiwix() {
  local key dir prefix f
  for key in $(cfg KIWIX); do
    dir=$(awk -F'\t' -v k="$key" '$1 == k { print $2 }' "$ENCY_REPO/manifests/kiwix.tsv")
    prefix=$(awk -F'\t' -v k="$key" '$1 == k { print $3 }' "$ENCY_REPO/manifests/kiwix.tsv")
    [ -n "$dir" ] || { warn "unknown Kiwix key $key"; continue; }
    f=$(kiwix_pick "$dir" "$prefix"); [ -n "$f" ] || die "no $prefix dump found at $dir"
    fetch "$dir$f" "$(zim_dir)/$f" "$(kiwix_sha "$dir$f")" || return 1
  done
  [ -n "$(cfg KIWIX)" ] || [ -n "$(newest_zim "$(zim_dir)" "")" ] \
    || warn "no Kiwix archives chosen or found: the lookup can only search your books (re-run the wizard to add Wikipedia)"
}

# zim_uuid FILE: the archive's UUID, as hex (16 bytes at offset 8 of every ZIM header; lookup-build and lookupd read it too)
zim_uuid() { od -An -v -tx1 -j8 -N16 "$1" 2>/dev/null | tr -d ' \n'; }

# index_current DIR UUID: DIR holds a whole published lookup index of the archive with that UUID, vectors included
# (lookup-build publishes an archive's keywords before it embeds them, so a published index can have no vectors yet)
index_current() { [ -f "$1/manifest.json" ] && [ -s "$1/vec1.bin" ] && [ -s "$1/ids.u32" ] && [ "$(cat "$1/zim.uuid" 2>/dev/null)" = "$2" ]; }

# lookup_archives: "KEY<TAB>ARCHIVE" for each archive the lookup will search: of each source but the books, the newest
# file of its prefix in the Kiwix folder, as lookupd picks it
lookup_archives() {
  local z key kind pre f
  z=$(zim_dir)
  while IFS=$'\t' read -r key kind pre _; do
    [ "$kind" != bk ] || continue
    f=$(newest_zim "$z" "$pre"); [ -z "$f" ] || printf '%s\t%s\n' "$key" "$f"
  done < <(grep -v '^#' "$ENCY_REPO/cartridges/lookup/sources.tsv")
}

# index_rows: "KEY<TAB>ARCHIVE<TAB>UUID<TAB>ASSET<TAB>SHA256" for each archive the lookup will search that
# manifests/indexes.tsv has a prebuilt index for
index_rows() {
  local key f
  while IFS=$'\t' read -r key f; do
    awk -F'\t' -v k="$key" -v a="$(basename "$f")" -v p="$f" 'BEGIN { OFS = "\t" } $1 == k && $2 == a { print k, p, $3, $4, $5 }' \
      "$ENCY_REPO/manifests/indexes.tsv"
  done < <(lookup_archives)
}

# indexes_missing: the keys, each followed by a space, of the archives the lookup will search that have no whole index
indexes_missing() {
  local key f
  while IFS=$'\t' read -r key f; do index_current "$(index_dir)/$key" "$(zim_uuid "$f")" || printf '%s ' "$key"; done < <(lookup_archives)
}

# indexes_pending: the keys whose prebuilt index fits the archive on disk but is not in the index folder yet
indexes_pending() {
  local key f uuid
  while IFS=$'\t' read -r key f uuid _; do
    index_current "$(index_dir)/$key" "$uuid" || [ "$(zim_uuid "$f")" != "$uuid" ] || printf '%s ' "$key"
  done < <(index_rows)
}

# step_indexes: each prebuilt index of index_rows not in the index folder yet, downloaded from INDEX_URL (versions.env)
# with its sha256 checked and put in place, so cos-index only builds what is left. An archive whose UUID differs from
# the one its index was made for keeps what it has; an index that cannot be downloaded is left to the next run (its
# stamp names what is pending), and the lookup searches that archive by its own full-text index meanwhile.
step_indexes() {
  local idx cache key f uuid asset sha
  idx=$(index_dir); cache="$ENCY_HOME/.cache/cos/indexes"
  while IFS=$'\t' read -r key f uuid asset sha; do
    if index_current "$idx/$key" "$uuid"; then log "ok: lookup index for $(basename "$f")"; continue; fi
    if [ "$ENCY_DRY_RUN" != 1 ] && [ "$(zim_uuid "$f")" != "$uuid" ]; then
      warn "$(basename "$f") is not the file its prebuilt lookup index was made for: 'cos-index' builds one"; continue
    fi
    # fetch dies on a failed download or a wrong checksum: in a subshell, that stops only this index
    if ! (fetch "$INDEX_URL/$asset" "$cache/$asset" "$sha") || ! install_index "$cache/$asset" "$idx" "$key" "$uuid"; then
      warn "the prebuilt lookup index for $(basename "$f") is not installed: the next installer run tries again (or run 'cos-index')"
      continue
    fi
    run rm -f "$cache/$asset" || return 1
    [ "$ENCY_DRY_RUN" = 1 ] || log "lookup index for $(basename "$f") installed (prebuilt)"
  done < <(index_rows)
}

# install_index TARBALL INDEX_DIR KEY UUID: a packed index (lookup-build pack) unpacked beside INDEX_DIR/KEY, checked
# (only regular files under KEY/, and its zim.uuid is UUID), then put in its place whole, so an index of another archive
# version never mixes with it. A lookupd that has the old files open is stopped; the next lookup starts it again.
install_index() {
  local tgz=$1 idx=$2 key=$3 uuid=$4 tmp
  if [ "$ENCY_DRY_RUN" = 1 ]; then log "[dry-run] unpack $(basename "$tgz") into $idx/$key"; return 0; fi
  tmp="$idx/.install-$key"
  rm -rf "$tmp" && mkdir -p "$tmp" || return 1
  tar -xzf "$tgz" -C "$tmp" || { rm -rf "$tmp"; warn "cannot unpack $(basename "$tgz")"; return 1; }
  if [ -n "$(find "$tmp" -mindepth 1 ! -path "$tmp/$key" ! -path "$tmp/$key/*" | head -n1)" ] \
    || [ -n "$(find "$tmp/$key" -mindepth 1 ! -type f 2>/dev/null | head -n1)" ] || ! index_current "$tmp/$key" "$uuid"; then
    rm -rf "$tmp"; warn "$(basename "$tgz") is not an index of the archive $uuid"; return 1
  fi
  rm -rf "$idx/$key.old"
  if [ -e "$idx/$key" ]; then mv "$idx/$key" "$idx/$key.old" || return 1; fi
  mv "$tmp/$key" "$idx/$key" || { [ ! -e "$idx/$key.old" ] || mv "$idx/$key.old" "$idx/$key"; rm -rf "$tmp"; return 1; }
  rm -rf "$idx/$key.old" "$tmp"
  pkill -x lookupd 2>/dev/null || true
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
  z=$(zim_dir)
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
# idf_activate: ESP-IDF's environment script, which EIM writes and esp-board, asm-run and kb read
idf_activate() { echo "$ENCY_HOME/.espressif/tools/activate_idf_v$IDF_VERSION.sh"; }

# eim_install: Espressif's installer EIM (CLI), pinned and checked by sha256; prints the path of its program
eim_install() {
  local a sha dir="$ENCY_HOME/.cache/cos/eim-v$EIM_VERSION"
  case "$(arch)" in x86_64) a=x64; sha=$EIM_SHA256_X64 ;; aarch64) a=aarch64; sha=$EIM_SHA256_ARM64 ;; *) die "ESP-IDF's installer has no build for $(arch)" ;; esac
  fetch "https://github.com/espressif/idf-im-ui/releases/download/v$EIM_VERSION/eim-cli-linux-$a-v$EIM_VERSION.zip" "$dir/eim.zip" "$sha" >&2 || return 1
  [ -x "$dir/bin/eim_v$EIM_VERSION" ] || run unzip -oq "$dir/eim.zip" -d "$dir/bin" >&2 || return 1
  echo "$dir/bin/eim_v$EIM_VERSION"
}

# step_devtools: with DEVTOOLS=yes, ESP-IDF v$IDF_VERSION for the ESP32, ESP32-S3, ESP32-C3 and ESP32-C6 (about 3 GB,
# through EIM), Espressif's QEMU for Xtensa and RISC-V, then kb indexes the ESP-IDF docs. The distro packages and the
# serial-port group come with the packages step. Nothing is removed when DEVTOOLS is no.
step_devtools() {
  local act eim cart="$ENCY_HOME/.local/share/cartridges/bin"
  if [ "$(cfg DEVTOOLS)" != yes ]; then log "skipping Developer tools (DEVTOOLS != yes)"; return 0; fi
  [ -n "$(pkg_list "$(os_family)" devtools-packages.tsv)" ] || { warn "Developer tools are not packaged for this distribution"; return 0; }
  act=$(idf_activate)
  if [ -f "$act" ]; then log "ok: ESP-IDF v$IDF_VERSION"
  else
    eim=$(eim_install) || return 1
    log "installing ESP-IDF v$IDF_VERSION with Espressif's installer (about 3 GB; this takes a while)"
    run "$eim" install -i "v$IDF_VERSION" -t esp32,esp32s3,esp32c3,esp32c6 -p "$ENCY_HOME/.espressif" -n true \
      --do-not-track true --cleanup true || return 1
  fi
  if ! compgen -G "$ENCY_HOME/.espressif/tools/tools/qemu-riscv32/*/qemu/bin/qemu-system-riscv32" >/dev/null ||
     ! compgen -G "$ENCY_HOME/.espressif/tools/tools/qemu-xtensa/*/qemu/bin/qemu-system-xtensa" >/dev/null; then
    run bash -c '. "$1" >/dev/null && python "$IDF_PATH/tools/idf_tools.py" install qemu-xtensa qemu-riscv32' _ "$act" || return 1
  fi
  [ ! -x "$cart/kb" ] || run "$cart/kb" build || warn "kb build failed: run ~/.local/share/cartridges/bin/kb build later"
  [ ! -x "$cart/library-map" ] || run "$cart/library-map" || true
}

step_books() {
  local d; d=$(cfg DATA_DIR)
  if [ -z "$d" ] || [ ! -d "$d" ]; then log "no books folder (${d:-none chosen}): run books-index after adding books"; return 0; fi
  run env LOOKUP_BOOKS="$d" "$ENCY_HOME/.local/bin/books-index" || { warn "books-index failed; run it again later"; return 0; }
  [ ! -x "$ENCY_HOME/.local/share/cartridges/bin/library-map" ] || run "$ENCY_HOME/.local/share/cartridges/bin/library-map" || true
}

# step_lookup: the lookup's tools built against libzim and Xapian (their packages installed first when missing). With
# "Build the search indexes" (LOOKUP_BUILD=yes), lookup-build then builds every index that is missing: the archives'
# that came without a prebuilt one, and the books'. A failed build is a warning: cos-index finishes it later.
step_lookup() {
  local c="$ENCY_HOME/.local/share/cartridges/lookup" libs m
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
  if [ "$(cfg LOOKUP_BUILD)" != yes ]; then
    m=$(indexes_missing)
    [ -z "$m" ] || log "no lookup index yet for ${m% }: run 'cos-index' later (hours for a Wikipedia)"
    return 0
  fi
  run env LOOKUP_BOOKS="$(cfg DATA_DIR)" LOOKUP_ZIMS="$(zim_dir)" LOOKUP_INDEX="$(index_dir)" "$c/bin/lookup-build" all \
    || warn "not every lookup index was built (see above): run 'cos-index' to finish them"
}

# step_voice: voice on = the presets and vocabulary in place (step_files installs the extension and cos-voice, and
# step_packages espeak-ng and sox), whisper.cpp built for
# the CPU (the GPU belongs to the model server) with its speech and VAD models, and the presets.
# Voice off = the extension and cos-voice removed, so Pi has no voice keys; downloaded models stay for a later yes.
step_voice() {
  local share="$ENCY_HOME/.local/share/cos-voice" dir src id file
  write_env || return 1                          # VOICE_* settings follow the answers
  if [ "$(cfg VOICE)" != yes ]; then log "skipping voice (VOICE != yes)"; remove_voice_files || return 1; return 0; fi
  run mkdir -p "$share" || return 1              # the extension and cos-voice come with step_files
  seed_voice_settings || return 1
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
  fetch "$(voice_model_field "$id" 3)" "$(voice_model_path)" "$(voice_model_field "$id" 4)" || return 1
  fetch "$(voice_model_field vad 3)" "$(models_dir)/whisper/$(voice_model_field vad 2)" "$(voice_model_field vad 4)" || return 1
}

# voice_presets_file DEST: voices.tsv with only the chosen presets (VOICE_PRESETS; empty = all), default included
voice_presets_file() {
  local want; want=" $(cfg VOICE_PRESETS) $(voice_default_preset) "
  [ "$ENCY_DRY_RUN" = 1 ] && { log "[dry-run] write $1 (voices:${want% })"; return 0; }
  if [ -z "$(cfg VOICE_PRESETS)" ]; then cp "$ENCY_REPO/manifests/voices.tsv" "$1"; return; fi
  awk -F'\t' -v w="$want" '/^#/ || index(w, " " $1 " ")' "$ENCY_REPO/manifests/voices.tsv" >"$1"
}

step_verify() {
  run env HOME="$ENCY_HOME" "$ENCY_HOME/.local/bin/qwen-server" start || return 1
  run curl -fsS "http://127.0.0.1:${QWEN_PORT:-9931}/health" || return 1
  if [ "$(cfg VOICE)" = yes ]; then
    run env HOME="$ENCY_HOME" "$ENCY_HOME/.local/bin/cos-voice" selftest \
      || warn "voice selftest failed: check espeak-ng and sox, then run cos-voice selftest"
  fi
  return 0
}

install_all() {
  # bash variables are dynamically scoped: a step that assigns an undeclared s or step would rename the step being
  # recorded, so the loop variable has a name no step uses
  local _ency_step _ency_rc
  hw_snapshot
  for _ency_step in $STEPS; do
    if step_done "$_ency_step"; then log "== $_ency_step: already done"; continue; fi
    log "== $_ency_step"
    # call the step in a subshell that enables errexit: this function itself may run under `if`/`||`, where bash ignores
    # errexit inside a function. Steps also check their commands explicitly, and a failed step is never marked done.
    set +e
    ( trap - ERR; set -e; "step_$_ency_step" )
    _ency_rc=$?
    set -e
    [ "$_ency_rc" -eq 0 ] || die "step $_ency_step failed (re-run install.sh to resume)"
    mark_done "$_ency_step"
  done
  lookup_report
  log "COS is installed. Start it with: cos (or take the tour: cos tour)"
  path_setup
}

# path_setup: cos and the other commands are in ~/.local/bin. When the shell does not look there yet, offer to add it
# to the shell's startup file (asked only of a person at a terminal, or taken as yes with --yes); otherwise say how.
path_setup() {
  local bin="$ENCY_HOME/.local/bin" rc line='export PATH="$HOME/.local/bin:$PATH"'
  case ":$PATH:" in *":$bin:"*) return 0 ;; esac
  case "${SHELL##*/}" in
    zsh) rc="$ENCY_HOME/.zshrc" ;;
    bash) rc="$ENCY_HOME/.bashrc" ;;
    fish) log "your terminal does not look in ~/.local/bin yet: run  fish_add_path ~/.local/bin  then type cos"; return 0 ;;
    *) rc="$ENCY_HOME/.profile" ;;
  esac
  if grep -qsF "$line" "$rc"; then log "open a new terminal, then type cos (~/.local/bin is added in $rc)"; return 0; fi
  if [ "$ENCY_DRY_RUN" != 1 ] && { [ "$ENCY_YES" = 1 ] || interactive; } && ui_yesno \
       "Your terminal does not look in ~/.local/bin, where cos is installed. Add it to $rc, so that typing cos works in every new terminal?" y; then
    printf '\n# COS: its commands are in ~/.local/bin\n%s\n' "$line" >>"$rc"
    log "added ~/.local/bin to $rc: open a new terminal, then type cos"
  else
    log "to start COS, type ~/.local/bin/cos, or add this line to $rc and open a new terminal: $line"
  fi
}
