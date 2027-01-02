t_paths_cfg_slot_model() { setup_cfg; has "$(models_dir)" .local/share/llm-models; has "$(llama_dir cpu)" "llama.cpp-$LLAMA_TAG/cpu/llama-$LLAMA_TAG"
  eq "$(cfg BACKEND)" cpu; eq "$(slot_model core)" qwen35-4b; eq "$(slot_model fast)" ""; }
t_step_done_mark_done() { setup_cfg; fails step_done files; mark_done files; step_done files; ENCY_DRY_RUN=1; mark_done llama; fails step_done llama; }
t_step_packages_installs_only_missing_packages() { setup_cfg; fake_root debian; stub sudo 'echo "$@" >>"$TMP/sudo"'; stub dpkg-query 'echo "install ok installed"'
  step_packages 2>/dev/null; [ ! -e "$TMP/sudo" ] || { echo "sudo with every package installed"; return 1; }
  stub dpkg-query '[ "$3" = cmake ] || echo "install ok installed"'; step_packages 2>/dev/null
  has "$(cat "$TMP/sudo")" "apt-get update"; has "$(cat "$TMP/sudo")" "apt-get install -y cmake"
  case "$(cat "$TMP/sudo")" in *build-essential*) echo "installed packages reinstalled"; return 1 ;; esac
  fake_root nixos; has "$(step_packages 2>&1)" "unknown distro"; }
t_copy_tree_and_step_files_keep_runtime_data() { setup_cfg; mkdir -p "$HOME/.local/share/cos/agent/sessions"; echo secret >"$HOME/.local/share/cos/agent/auth.json"
  step_files 2>/dev/null; [ -f "$HOME/.local/share/cos/agent/extensions/loop-guard.ts" ]; [ -x "$HOME/.local/bin/qwen-server" ]; [ -d "$HOME/.local/share/cartridges/lookup" ]
  eq "$(cat "$HOME/.local/share/cos/agent/auth.json")" secret; copy_tree "$TMP/data2" "$TMP/x" 2>/dev/null || true
  # a destination symlink is replaced, never written through (e.g. a linked ~/.agents/AGENTS.md)
  mkdir -p "$TMP/src2" "$TMP/dest2"; echo new >"$TMP/src2/AGENTS.md"; echo global >"$TMP/outside"
  ln -s "$TMP/outside" "$TMP/dest2/AGENTS.md"
  copy_tree "$TMP/src2" "$TMP/dest2" 2>/dev/null
  eq "$(cat "$TMP/outside")" global; [ ! -L "$TMP/dest2/AGENTS.md" ]; eq "$(cat "$TMP/dest2/AGENTS.md")" new
  has "$(cat "$ENCY_ENV")" "LOOKUP_BOOKS=\"$TMP/data\""; has "$(cat "$ENCY_ENV")" "/cpu/llama-$LLAMA_TAG"; ENCY_DRY_RUN=1; rm "$ENCY_ENV"; write_env 2>/dev/null; [ ! -f "$ENCY_ENV" ]; }
t_step_models_dry_and_real() { setup_cfg; mkdir -p "$TMP/seed"; for f in Qwen3.5-4B-UD-Q4_K_XL.gguf bekko-embedding-v1-a25m-Q8_0.gguf gte-reranker-modernbert-base-Q8_0.gguf multilingual-reranker-small-v1.2-Q8_0.gguf; do : >"$TMP/seed/$f"; done
  ENCY_SEED_DIR="$TMP/seed"; sha_ok() { return 0; }; step_models 2>/dev/null; has "$(cat "$(models_dir)/profiles/core.conf")" "model $(models_dir)/Qwen3.5-4B-UD-Q4_K_XL.gguf"
  [ ! -f "$(models_dir)/profiles/fast.conf" ]; ENCY_DRY_RUN=1; has "$(step_models 2>&1)" "render profile core"; }
t_step_node_pi() { setup_cfg; ENCY_DRY_RUN=1; arch() { echo x86_64; }; out=$(step_node_pi 2>&1); has "$out" "node-v$NODE_VERSION-linux-x64.tar.xz"; has "$out" "npm ci"
  # Pi goes into COS's own prefix, and no node is put on the user's PATH
  has "$out" "--prefix $(cos_dir)/pi"; case "$out" in *npm-global*|*.local/bin/node*) echo "shared prefix or node link"; return 1 ;; esac
  eq "$(node_dir)" "$HOME/.local/opt/node-v$NODE_VERSION-linux-x64"; has "$(step_stamp node_pi)" "$NODE_VERSION:$(tree_sum "$ENCY_REPO/manifests/pi"):$(cos_dir)/pi"
  arch() { echo aarch64; }; has "$(step_node_pi 2>&1)" linux-arm64; arch() { echo riscv64; }; fails step_node_pi; }

t_cos_runs_its_own_pi_on_its_own_folder() { setup_cfg; local h="$TMP/h" out; mkdir -p "$h/.local/share/cos/pi/bin" "$h/.config/cos"
  printf '#!/usr/bin/env bash\necho "dir=$PI_CODING_AGENT_DIR args=$* path=${PATH%%%%:*}"\n' >"$h/.local/share/cos/pi/bin/pi"; chmod +x "$h/.local/share/cos/pi/bin/pi"
  stub qwen-server 'echo started >>"$TMP/qs"'; stub pi 'echo "the user'"'"'s own pi"'
  # a PI_CODING_AGENT_DIR the user set for their own Pi is not the one COS runs on
  out=$(HOME="$h" PI_CODING_AGENT_DIR=/mine PATH="$TMP/bin:$PATH" "$ENCY_REPO/bin/cos" --model local/x)
  eq "$out" "dir=$h/.local/share/cos/agent args=--model local/x path=$h/.local/share/cartridges/bin"; eq "$(cat "$TMP/qs")" started
  # the env file written by install.sh names the places
  printf 'COS_PI="%s"\nCOS_AGENT_DIR="%s"\n' "$h/.local/share/cos/pi/bin/pi" "$TMP/agent" >"$h/.config/cos/env"
  has "$(HOME="$h" PATH="$TMP/bin:$PATH" "$ENCY_REPO/bin/cos")" "dir=$TMP/agent"
  # --version/--help do not start the model server
  local q0; q0=$(wc -l <"$TMP/qs")
  has "$(HOME="$h" PATH="$TMP/bin:$PATH" "$ENCY_REPO/bin/cos" --version)" "args=--version"
  has "$(HOME="$h" PATH="$TMP/bin:$PATH" "$ENCY_REPO/bin/cos" --help)" "args=--help"
  eq "$(wc -l <"$TMP/qs")" "$q0"
  # a model server that fails to start is reported, and Pi does not run
  stub qwen-server 'echo "model crashed: out of memory" >&2; exit 1'
  local code=0; out=$(HOME="$h" PATH="$TMP/bin:$PATH" "$ENCY_REPO/bin/cos" -p hi 2>&1) || code=$?
  eq "$code" 1; has "$out" "model crashed: out of memory"
  case "$out" in *args=*) echo "Pi ran after the model server failed to start"; return 1 ;; esac
  stub qwen-server 'echo started >>"$TMP/qs"'
  rm "$h/.local/share/cos/pi/bin/pi"; out=$(HOME="$h" PATH="$TMP/bin:$PATH" "$ENCY_REPO/bin/cos" 2>&1) && return 1; has "$out" "run install.sh"
  # write_env records them
  write_env; has "$(cat "$ENCY_ENV")" "COS_AGENT_DIR=\"$(cos_agent_dir)\""; has "$(cat "$ENCY_ENV")" "COS_PI=\"$(cos_dir)/pi/bin/pi\""
  has "$(cat "$ENCY_ENV")" "COS_NODE=\"$(node_dir)/bin\""; }

# an install that had put COS into ~/.pi/agent: COS's extensions, the cos block, the local models, the user's own things
old_pi_agent() { local a="$HOME/.pi/agent"; mkdir -p "$a/extensions/persona" "$a/sessions" "$a/skills"
  : >"$a/extensions/cartridges.ts"; : >"$a/extensions/persona/index.ts"; echo mine >"$a/extensions/mine.ts"
  ln -s "$TMP" "$a/extensions/voice"                                         # a link of the user's, though named like COS's
  echo hi >"$a/sessions/s1.jsonl"; echo '{"k":1}' >"$a/auth.json"; echo "fact" >"$a/memory.md"
  printf '<!-- cos:begin -->\nCOS rules\n<!-- cos:end -->\n\nAddress me as Sir.\n' >"$a/AGENTS.md"
  printf '{"providers": {"local": {"models": []}, "openai": {"apiKey": "x"}}}\n' >"$a/models.json"
  printf '{"defaultProvider": "local", "defaultModel": "qwen3.5-4b", "theme": "dark", "compaction": {"modelOverrides": {"local/qwen3.5-4b": {"reserveTokens": 1}}}}\n' >"$a/settings.json"; }

t_adopt_pi_agent_copies_an_earlier_cos_setup_once() { setup_cfg; local n; n=$(cos_agent_dir); old_pi_agent
  adopt_pi_agent 2>/dev/null
  eq "$(cat "$n/sessions/s1.jsonl")" hi; eq "$(cat "$n/memory.md")" fact; has "$(cat "$n/AGENTS.md")" "Address me as Sir."
  [ -f "$n/extensions/cartridges.ts" ]; [ -L "$n/extensions/voice" ]
  # once: COS's folder, once it has settings, is never replaced
  echo changed >"$n/memory.md"; adopt_pi_agent 2>/dev/null; eq "$(cat "$n/memory.md")" changed
  # a Pi folder COS was never in is not copied
  rm -rf "$n" "$HOME/.pi/agent/extensions/cartridges.ts"; adopt_pi_agent 2>/dev/null; [ ! -e "$n" ]; }

t_release_pi_agent_leaves_the_users_pi_without_cos() { setup_cfg; local a="$HOME/.pi/agent" b="$HOME/.cache/cos/pi-agent-before-cos.tar.gz"; old_pi_agent
  release_pi_agent 2>/dev/null
  [ ! -e "$a/extensions/cartridges.ts" ]; [ ! -e "$a/extensions/persona" ]; eq "$(cat "$a/extensions/mine.ts")" mine; [ -L "$a/extensions/voice" ]
  eq "$(cat "$a/AGENTS.md")" "Address me as Sir."; eq "$(cat "$a/sessions/s1.jsonl")" hi; eq "$(cat "$a/memory.md")" fact
  eq "$(python3 -c 'import json,sys; print(sorted(json.load(open(sys.argv[1]))["providers"]))' "$a/models.json")" "['openai']"
  eq "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])))' "$a/settings.json")" "{'theme': 'dark'}"
  # saved first, and the saved copy has what was taken out
  tar -tzf "$b" | grep -q "extensions/cartridges.ts"
  # again: nothing of COS is left, so nothing changes; an AGENTS.md that was only the cos block goes
  release_pi_agent 2>/dev/null; eq "$(cat "$a/AGENTS.md")" "Address me as Sir."
  printf '<!-- encyclopidia:begin -->\nold\n<!-- encyclopidia:end -->\n' >"$a/AGENTS.md"; release_pi_agent 2>/dev/null; [ ! -e "$a/AGENTS.md" ]
  ENCY_DRY_RUN=1; old_pi_agent; has "$(release_pi_agent 2>&1)" "[dry-run] take COS out"; [ -e "$a/extensions/cartridges.ts" ]; }
t_step_python() { setup_cfg; ENCY_DRY_RUN=1; local py; py=$(venv_python_cmd); python_ok "$py"
  out=$(step_python 2>&1); has "$out" "$py -m venv"; has "$out" "--require-hashes -r"
  PYTHON_MIN=99.0; fails python_ok python3; fails venv_python_cmd; has "$(step_python 2>&1)" "Python 99.0 or newer"; }

# the lock pins the Pi that versions.env names, and installs into DIR with DIR/bin/pi starting it; a Pi from before
# the lock (DIR/lib) goes
t_pi_install_uses_the_lock() { setup_cfg; local d="$TMP/cospi" n="$TMP/node"
  eq "$(pi_json "$ENCY_REPO/manifests/pi/package.json" 'd["dependencies"]["@earendil-works/pi-coding-agent"]')" "$PI_VERSION"
  eq "$(pi_json "$ENCY_REPO/manifests/pi/package-lock.json" 'd["packages"]["node_modules/@earendil-works/pi-coding-agent"]["version"]')" "$PI_VERSION"
  eq "$(pi_json "$ENCY_REPO/manifests/pi/package-lock.json" 'all(v.get("integrity", "").startswith("sha512-") for k, v in d["packages"].items() if k)')" True
  mkdir -p "$n/bin" "$d/lib/node_modules"; printf '#!/bin/sh
echo "$*" >"%s/npm.args"
' "$TMP" >"$n/bin/npm"; chmod +x "$n/bin/npm"
  pi_install "$n" "$d"
  has "$(cat "$TMP/npm.args")" "ci --prefix $d --omit=dev --ignore-scripts"; [ ! -e "$d/lib" ]
  cmp -s "$d/package-lock.json" "$ENCY_REPO/manifests/pi/package-lock.json"; eq "$(readlink "$d/bin/pi")" ../node_modules/.bin/pi; }

# every Python package is pinned to one version with at least one sha256
t_requirements_are_pinned_with_hashes() {
  eq "$(grep -cE '^[A-Za-z0-9_.-]+==[^ ]+ \\$' "$ENCY_REPO/manifests/requirements.txt")" "$(grep -cE '^[A-Za-z0-9_.-]+' "$ENCY_REPO/manifests/requirements.txt")"
  eq "$(awk '/^[A-Za-z0-9_.-]+==/ { if (p && !h) bad++; p = 1; h = 0 } /--hash=sha256:[0-9a-f]{64}/ { h = 1 } END { if (p && !h) bad++; print bad + 0 }' "$ENCY_REPO/manifests/requirements.txt")" 0; }
t_step_kiwix() { setup_cfg; ENCY_DRY_RUN=1; kiwix_listing() { :; }; kiwix_latest() { echo "${2}_2026-10.zim"; }; kiwix_sha() { echo "sha-of-$1"; }
  fetch() { echo "fetch $*"; }; out=$(step_kiwix 2>&1); has "$out" "electronics.stackexchange.com_en_all_2026-10.zim"
  has "$out" "sha-of-https://download.kiwix.org/zim/stack_exchange/electronics.stackexchange.com_en_all_2026-10.zim"
  case "$out" in *"no Kiwix archives"*) echo "warned with archives chosen"; return 1 ;; esac
  kv_set "$ENCY_CONFIG" KIWIX ""; has "$(step_kiwix 2>&1)" "no Kiwix archives chosen or found"
  mkdir -p "$TMP/data/kiwix"; touch "$TMP/data/kiwix/x.zim"
  case "$(step_kiwix 2>&1)" in *"no Kiwix archives"*) echo "warned with an archive present"; return 1 ;; esac
  kv_set "$ENCY_CONFIG" KIWIX "bogus"; has "$(step_kiwix 2>&1)" "unknown Kiwix key"; kv_set "$ENCY_CONFIG" KIWIX ee; kiwix_latest() { :; }; fails step_kiwix; }
t_kiwix_sha_reads_the_published_checksum() {
  stub curl 'case "$*" in *.sha256*) echo "$(printf %064d 7)  x.zim";; esac'; eq "$(kiwix_sha https://h/x.zim)" "$(printf %064d 7)"
  stub curl 'echo "<html>not found</html>"'; eq "$(kiwix_sha https://h/x.zim)" ""; }
t_step_lookup_and_verify() { setup_cfg; ENCY_DRY_RUN=1; lookup_libs_ok() { :; }; out=$(step_lookup 2>&1); has "$out" "make -C"
  kv_set "$ENCY_CONFIG" LOOKUP_BUILD yes; has "$(step_lookup 2>&1)" "lookup-build all"; has "$(step_verify 2>&1)" "qwen-server start"; }
t_step_verify_fails_when_the_server_or_health_check_fails() { setup_cfg; ENCY_DRY_RUN=0; mkdir -p "$HOME/.local/bin"
  printf '#!/bin/sh\necho "server exited; see log"\nexit 1\n' >"$HOME/.local/bin/qwen-server"; chmod +x "$HOME/.local/bin/qwen-server"
  local code=0 out; out=$(step_verify 2>&1) || code=$?; eq "$code" 1; has "$out" "server exited; see log"
  printf '#!/bin/sh\nexit 0\n' >"$HOME/.local/bin/qwen-server"; stub curl 'exit 22'
  fails step_verify
  stub curl 'exit 0'; step_verify 2>/dev/null; }
t_step_lookup_build_failure_is_fatal() { setup_cfg; local d="$HOME/.local/share/cartridges/lookup"; lookup_libs_ok() { :; }
  mkdir -p "$d/src" "$d/bin"; printf 'all:\n\t@false\n' >"$d/src/Makefile"; fails step_lookup
  printf 'all:\n\t@true\n' >"$d/src/Makefile"; fails step_lookup; touch "$d/bin"/{lkbuild,lkdump,lookupd,lkbooks}; chmod +x "$d/bin"/*
  step_lookup 2>/dev/null; }
t_install_all_resumes() { setup_cfg; lookup_tools_ok() { :; }; for s in $STEPS; do eval "step_$s() { echo $s >>\"\$TMP/ran\"; }"; done; step_kiwix() { return 1; }
  step_probe() { echo probe >>"$TMP/ran"; kv_set "$ENCY_STATE" probe_cpu_tps 30; }   # measured, so its stamp holds no time
  fails install_all; has "$(cat "$TMP/ran")" python; fails step_done kiwix; step_kiwix() { echo kiwix >>"$TMP/ran2"; }; : >"$TMP/ran"; install_all 2>/dev/null
  eq "$(cat "$TMP/ran" | tr '\n' ' ')" "indexes lookup voice verify "; eq "$(cat "$TMP/ran2")" kiwix; }
t_install_all_honors_errexit_inside_a_step() { setup_cfg; lookup_tools_ok() { :; }; for st in $STEPS; do eval "step_$st() { :; }"; done
  step_kiwix() { false; echo continued >"$TMP/continued"; }
  local code=0 out; set +e; out=$(install_all 2>&1); code=$?; set -e
  eq "$code" 1; has "$out" "step kiwix failed"; [ ! -e "$TMP/continued" ]; fails step_done kiwix; }
t_install_all_records_each_step_by_name() { setup_cfg; lookup_tools_ok() { :; }; for st in $STEPS; do eval "step_$st() { :; }"; done
  step_models() { s=clobbered; step=clobbered; f=x; u=x; }; step_probe() { kv_set "$ENCY_STATE" probe_cpu_tps 30; }   # measured
  install_all 2>/dev/null
  for st in $STEPS; do step_done "$st" || { echo "step $st not recorded"; return 1; }; done
  ! grep -q '^step_=' "$ENCY_STATE"; ! grep -q clobbered "$ENCY_STATE"; }
t_files_step_reruns_when_repo_files_change() { local r="$TMP/repo" a b
  mkdir -p "$r/bin" "$r/pi-agent" "$r/cartridges"; echo one >"$r/bin/tool"; a=$(tree_sum "$r/bin" "$r/pi-agent")
  eq "$(tree_sum "$r/bin" "$r/pi-agent")" "$a"; echo two >"$r/bin/tool"; b=$(tree_sum "$r/bin" "$r/pi-agent"); [ "$a" != "$b" ]
  echo x >"$r/pi-agent/new"; [ "$(tree_sum "$r/bin" "$r/pi-agent")" != "$b" ]
  setup_cfg; ENCY_REPO="$r" mark_done files; ENCY_REPO="$r" step_done files; echo three >"$r/bin/tool"; ENCY_REPO="$r" fails step_done files; }

t_lookup_rebuilds_missing_tools_and_installs_the_libraries() { setup_cfg; local d="$HOME/.local/share/cartridges/lookup/bin"
  # a stamp from a build that never finished does not count: the step runs again until the tools exist
  has "$(step_stamp lookup)" ":missing:"; mkdir -p "$d"; touch "$d"/{lkbuild,lkdump,lookupd,lkbooks}; chmod +x "$d"/*
  lookup_tools_ok; has "$(step_stamp lookup)" ":built:"; rm "$d/lookupd"; fails lookup_tools_ok
  eq "$(lookup_lib_packages arch)" "libzim xapian-core"; eq "$(lookup_lib_packages debian)" "libzim-dev libxapian-dev"
  stub g++ 'cat >/dev/null; exit 1'; fails lookup_libs_ok; stub g++ 'cat >"$TMP/compiled"; exit 0'; lookup_libs_ok; has "$(cat "$TMP/compiled")" "zim/archive.h"
  # missing headers: the step installs the libraries itself; still broken after that, it stops and says why
  stub g++ 'exit 1'; fake_root arch; stub pacman 'shift; printf "%s\n" "$@"; exit 127'; stub sudo 'echo "$@" >>"$TMP/sudo"'
  local out; out=$( (step_lookup) 2>&1) && return 1
  has "$(cat "$TMP/sudo")" "pacman -S --needed --noconfirm libzim xapian-core"; has "$out" "cannot compile against libzim and Xapian"
  ENCY_DRY_RUN=1; has "$(step_lookup 2>&1)" "[dry-run] sudo pacman -S --needed --noconfirm libzim xapian-core"
  # a distribution with no libzim package (Rocky): a warning, and the rest of the install goes on
  ENCY_DRY_RUN=0; fake_root rocky "rhel centos fedora"; stub rpm 'exit 0'; out=$(step_lookup 2>&1) || { echo "$out"; return 1; }
  has "$out" "does not package"; }

t_lookup_report_names_sources_and_missing_wikipedia() { setup_cfg; local out z="$TMP/data/kiwix"
  out=$(set -e; lookup_report 2>&1; echo finished); has "$out" finished; has "$out" "lookupd is missing"; has "$out" "no Wikipedia archive in $z"
  mkdir -p "$z"; touch "$z/wikipedia_en_all_nopic_2026-06.zim" "$z/electronics.stackexchange.com_en_all_2026-10.zim"
  out=$(lookup_report 2>&1); has "$out" "Wikipedia from wikipedia_en_all_nopic_2026-06.zim"; has "$out" "Electronics SE from electronics"
  case "$out" in *"no Wikipedia"*) echo "warned with Wikipedia present"; return 1 ;; esac; }

t_newest_zim_and_ticked() { local z="$TMP/z"; mkdir -p "$z/sub"
  touch "$z/wikipedia_en_all_nopic_2026-02.zim" "$z/sub/wikipedia_en_all_maxi_2026-08.zim" "$z/other.zim"
  ln -s "$z/wikipedia_en_all_nopic_2026-02.zim" "$z/wikipedia_en_all_nopic_2026-06.zim"
  eq "$(newest_zim "$z" wikipedia_en_all)" "$z/wikipedia_en_all_nopic_2026-06.zim"            # a link counts
  eq "$(newest_zim "$z" wikipedia_en_all 2)" "$z/wikipedia_en_all_nopic_2026-06.zim"
  eq "$(newest_zim "$z" stackoverflow.com_)" ""; eq "$(newest_zim "$TMP/none" x)" ""
  ticked "dictation speak" speak; fails ticked "dictation speak" spea; fails ticked "" x; }
t_install_pi_agent_keeps_user_settings_and_rules() { setup_cfg; local a="$HOME/.local/share/cos/agent"; mkdir -p "$a"
  printf '{"defaultModel": "qwen3.5-4b-uabl", "theme": "dark"}\n' >"$a/settings.json"
  # the user's lines after the persona section of an unmarked file (lines inside it count as the persona)
  { sed -n '1,/<!-- \/persona -->/p' "$ENCY_REPO/pi-agent/AGENTS.md"; printf '\n# Personality\nAddress the user as Sir.\n\n'
    sed -n '/<!-- \/persona -->/,$p' "$ENCY_REPO/pi-agent/AGENTS.md" | tail -n +2; } >"$a/AGENTS.md"
  install_pi_agent 2>/dev/null
  eq "$(pi_json "$a/settings.json" 'd["defaultModel"]')" qwen3.5-4b-uabl; eq "$(pi_json "$a/settings.json" 'd["theme"]')" dark
  eq "$(pi_json "$a/settings.json" 'd["defaultThinkingLevel"]')" medium                  # the repo fills what is missing
  ls "$a"/AGENTS.md.bak-* >/dev/null                                                       # the unmarked file was backed up
  eq "$(sed -n '1p' "$a/AGENTS.md")" "<!-- cos:begin -->"
  eq "$(sed -n '/<!-- cos:end -->/,$p' "$a/AGENTS.md" | grep -c 'Address the user as Sir')" 1
  eq "$(sed -n '/cos:begin/,/cos:end/p' "$a/AGENTS.md" | grep -c 'Sir')" 0
  # a second install keeps the user's text exactly, and this machine's generated library map
  python3 - "$a/AGENTS.md" <<'PY'
import sys
p = sys.argv[1]; t = open(p).read()
block = "\n<!-- library-map: generated by bin/library-map, do not edit -->\n# Library\n- lookup sources: MAP OF THIS MACHINE\n<!-- /library-map -->\n"
open(p, "w").write(t.replace("<!-- cos:end -->", block + "<!-- cos:end -->"))
PY
  printf 'One more rule.\n' >>"$a/AGENTS.md"
  install_pi_agent 2>/dev/null
  has "$(cat "$a/AGENTS.md")" "MAP OF THIS MACHINE"; eq "$(tail -1 "$a/AGENTS.md")" "One more rule."
  eq "$(grep -c 'Address the user as Sir' "$a/AGENTS.md")" 1; eq "$(ls "$a"/AGENTS.md.bak-* | wc -l)" 1
  ENCY_DRY_RUN=1; has "$(install_pi_agent 2>&1)" "keep your settings"; }
t_install_pi_agent_keeps_the_users_persona() { setup_cfg; local a="$HOME/.local/share/cos/agent"; mkdir -p "$a"
  install_pi_agent 2>/dev/null; has "$(cat "$a/AGENTS.md")" "You are the assistant in COS, on this computer."
  [ "$(grep -c '<!-- library-map' "$a/AGENTS.md")" = 0 ]                                     # generated per machine, never shipped
  python3 - "$a/AGENTS.md" <<'PY'
import sys
f = sys.argv[1]; t = open(f).read()
a, b = t.index("<!-- persona:"), t.index("<!-- /persona -->")
open(f, "w").write(t[:a] + "<!-- persona: mine -->\n# Identity\nYou are AM. Address me as Sir.\n" + t[b:])
PY
  install_pi_agent 2>/dev/null
  has "$(cat "$a/AGENTS.md")" "You are AM. Address me as Sir."
  eq "$(grep -c 'You are the assistant in COS, on this computer.' "$a/AGENTS.md")" 0; eq "$(grep -c '<!-- persona:' "$a/AGENTS.md")" 1
  has "$(cat "$a/AGENTS.md")" "Build and calculate with tools"; }
t_install_pi_agent_ignores_lines_of_older_repo_versions() { setup_cfg; local a="$HOME/.local/share/cos/agent" first; mkdir -p "$a"
  first=$(git -C "$ENCY_REPO" log --reverse --format=%H -- pi-agent/AGENTS.md 2>/dev/null || true); first=${first%%$'\n'*}   # no pipe: head would SIGPIPE git
  [ -n "$first" ] || { echo "skipped: repository history is not available" >&2; return 0; }
  { git -C "$ENCY_REPO" show "$first:pi-agent/AGENTS.md"; printf '\nMy own rule.\n'; } >"$a/AGENTS.md"
  install_pi_agent 2>/dev/null
  eq "$(sed -n '/<!-- cos:end -->/,$p' "$a/AGENTS.md" | grep -v '^$' | tail -n +2)" "My own rule."; }
t_migrate_old_names_moves_once_and_keeps_new() { setup_cfg; local h=$ENCY_HOME
  mkdir -p "$h/.config/encyclopidia" "$h/.local/state/ency-voice" "$h/.local/bin"; echo old >"$h/.config/encyclopidia/answers.env"
  printf 'VOICE_X="%s"\n' "$h/.local/share/ency-voice/vocab" >"$h/.config/encyclopidia/env"; : >"$h/.local/bin/ency-voice"
  mkdir -p "$h/.local/state/cos"; echo new >"$h/.local/state/cos/state"; mkdir -p "$h/.local/state/encyclopidia"
  migrate_old_names 2>/dev/null
  eq "$(cat "$h/.config/cos/answers.env")" old; [ ! -e "$h/.config/encyclopidia" ]; [ -d "$h/.local/state/cos-voice" ]
  has "$(cat "$h/.config/cos/env")" "/cos-voice/vocab"; [ ! -e "$h/.local/bin/ency-voice" ]
  eq "$(cat "$h/.local/state/cos/state")" new; [ -d "$h/.local/state/encyclopidia" ]      # an existing new place is never overwritten
  migrate_old_names 2>/dev/null; eq "$(cat "$h/.config/cos/answers.env")" old
  # the old launcher and an old link to COS's Node go; a node link of the user's stays
  : >"$h/.local/bin/pi-local"; ln -s "$h/.local/opt/node-v1-linux-x64/bin/node" "$h/.local/bin/node"; migrate_old_names 2>/dev/null
  [ ! -e "$h/.local/bin/pi-local" ]; [ ! -L "$h/.local/bin/node" ]
  ln -s /usr/bin/node "$h/.local/bin/node"; migrate_old_names 2>/dev/null; [ -L "$h/.local/bin/node" ]; }
t_install_pi_agent_reads_the_old_markers() { setup_cfg; local a="$HOME/.local/share/cos/agent"; mkdir -p "$a"
  printf '<!-- encyclopidia:begin -->\nold block\n<!-- encyclopidia:end -->\n\nMy rule.\n' >"$a/AGENTS.md"
  install_pi_agent 2>/dev/null; eq "$(sed -n '1p' "$a/AGENTS.md")" "<!-- cos:begin -->"; eq "$(tail -1 "$a/AGENTS.md")" "My rule."
  case "$(cat "$a/AGENTS.md")" in *encyclopidia*|*"old block"*) echo "old block kept"; return 1 ;; esac; ! ls "$a"/AGENTS.md.bak-* >/dev/null 2>&1; }
t_step_books_indexes_the_data_folder() { setup_cfg; local b="$HOME/.local/bin"; mkdir -p "$b" "$TMP/data"
  printf '#!/usr/bin/env bash\necho "$LOOKUP_BOOKS" >"%s"\n' "$TMP/seen" >"$b/books-index"; chmod +x "$b/books-index"
  step_books 2>/dev/null; eq "$(cat "$TMP/seen")" "$TMP/data"
  ENCY_DRY_RUN=1; has "$(step_books 2>&1)" "books-index"; ENCY_DRY_RUN=0
  kv_set "$ENCY_CONFIG" DATA_DIR "$TMP/nothing"; has "$(step_books 2>&1)" "no books folder"; }

t_path_setup_puts_local_bin_on_the_path_once() { setup_cfg; local out
  # already on PATH: nothing to do
  out=$(PATH="$HOME/.local/bin:/usr/bin:/bin" SHELL=/bin/bash path_setup 2>&1); eq "$out" ""; [ ! -e "$HOME/.bashrc" ]
  # with --yes the line goes into the shell's startup file, once
  ENCY_YES=1; PATH=/usr/bin:/bin SHELL=/bin/bash path_setup 2>/dev/null; PATH=/usr/bin:/bin SHELL=/bin/bash path_setup 2>/dev/null
  eq "$(grep -cF 'export PATH="$HOME/.local/bin:$PATH"' "$HOME/.bashrc")" 1
  PATH=/usr/bin:/bin SHELL=/usr/bin/zsh path_setup 2>/dev/null; grep -qF '.local/bin' "$HOME/.zshrc"
  has "$(PATH=/usr/bin:/bin SHELL=/usr/bin/fish path_setup 2>&1)" "fish_add_path ~/.local/bin"
  # unattended (--config, no terminal) or a dry run: only how to do it, no file is changed
  ENCY_YES=0; out=$(PATH=/usr/bin:/bin SHELL=/bin/sh path_setup 2>&1 </dev/null); has "$out" "~/.local/bin/cos"; [ ! -e "$HOME/.profile" ]
  ENCY_YES=1 ENCY_DRY_RUN=1; out=$(PATH=/usr/bin:/bin SHELL=/bin/sh path_setup 2>&1); [ ! -e "$HOME/.profile" ]; ENCY_YES=0 ENCY_DRY_RUN=0; }
t_desktop_wanted_on_omarchy_and_remove_desktop_files() { setup_cfg
  local ext="$HOME/.local/share/cos/agent/extensions/desktop" cart="$HOME/.local/share/cartridges/desktop" bin="$HOME/.local/bin/cos-desktop"
  stub omarchy 'exit 0'; stub hyprctl 'exit 0'
  on_omarchy; eq "$(desktop_wanted)" yes                                   # no answer: on an Omarchy desktop
  step_files 2>/dev/null; [ -f "$ext/index.ts" ]; [ -d "$cart" ]; [ -x "$bin" ]
  kv_set "$ENCY_CONFIG" DESKTOP no; eq "$(desktop_wanted)" no
  step_files 2>/dev/null; [ ! -e "$ext" ]; [ ! -e "$cart" ]; [ ! -e "$bin" ]; [ -x "$HOME/.local/bin/qwen-server" ]
  kv_set "$ENCY_CONFIG" DESKTOP auto; hide omarchy; fails on_omarchy; eq "$(desktop_wanted)" no   # elsewhere: off
  kv_set "$ENCY_CONFIG" DESKTOP yes; eq "$(desktop_wanted)" yes
  mkdir -p "$ext"; ENCY_DRY_RUN=1; has "$(remove_desktop_files 2>&1)" "rm -rf"; [ -d "$ext" ]; }
t_desktop_panel_install_key_and_removal() { setup_cfg
  local dir b; dir=$(panel_dir); b=$(hypr_bindings)
  eq "$dir" "$HOME/.config/omarchy/plugins/cos.assistant"; eq "$b" "$HOME/.config/hypr/bindings.lua"
  mkdir -p "$(dirname "$b")"; printf -- '-- my own bindings\no.bind("SUPER + X", "Mine", "true")\n' >"$b"
  stub omarchy 'echo "omarchy $*" >>"$TMP/omarchy.log"'; stub hyprctl 'echo "hyprctl $*" >>"$TMP/hyprctl.log"'
  has "$(install_desktop_panel 2>&1)" "omarchy plugin enable cos.assistant"   # no live shell: says how to enable it
  [ -f "$dir/manifest.json" ]; [ -f "$dir/Panel.qml" ]; has "$(cat "$dir/manifest.json")" '"id": "cos.assistant"'
  eq "$(grep -c 'SUPER + ALT + A' "$b")" 1; has "$(cat "$b")" 'o.bind("SUPER + X", "Mine", "true")'
  has "$(cat "$TMP/hyprctl.log")" "hyprctl reload"; rm "$TMP/hyprctl.log"; reload_hypr; eq "$(cat "$TMP/hyprctl.log")" "hyprctl reload"
  [ ! -e "$TMP/omarchy.log" ]                                  # no live shell (stubbed): nothing enabled or restarted
  install_desktop_panel 2>/dev/null; bind_panel_key; eq "$(grep -c 'SUPER + ALT + A' "$b")" 1   # the key is added once
  unbind_panel_key; eq "$(grep -c 'SUPER + ALT + A' "$b")" 0; bind_panel_key; eq "$(grep -c 'SUPER + ALT + A' "$b")" 1
  has "$(cat "$b")" "o.bind(\"SUPER + ALT + E\", \"Ask COS about the selection\", \"$HOME/.local/bin/cos-desktop grab selection\")"
  has "$(cat "$b")" "o.bind(\"SUPER + ALT + R\", \"Ask COS about a screen region\", \"$HOME/.local/bin/cos-desktop grab screen\")"
  unbind_panel_key; printf -- '%s\no.bind("SUPER + ALT + A", "COS assistant", "old")\n%s\n' "$PANEL_BEGIN" "$PANEL_END" >>"$b"
  bind_panel_key; eq "$(grep -c 'SUPER + ALT + [AER]"' "$b")" 3; fails grep -q '"old"' "$b"    # an earlier block is replaced
  eq "$(panel_key_block | head -1)" "$PANEL_BEGIN"; eq "$(panel_key_block | tail -1)" "$PANEL_END"
  has "$(cat "$b")" 'o.bind("SUPER + X", "Mine", "true")'
  stub omarchy-shell 'exit 0'
  rm -f "$TMP/omarchy.log"; echo "// edit" >>"$dir/Panel.qml"; install_desktop_panel 2>/dev/null   # changed: restart
  has "$(cat "$TMP/omarchy.log")" "omarchy plugin enable cos.assistant"; has "$(cat "$TMP/omarchy.log")" "omarchy restart shell"
  rm -f "$TMP/omarchy.log"; install_desktop_panel 2>/dev/null; fails grep -q "restart shell" "$TMP/omarchy.log"   # unchanged
  remove_desktop_files 2>/dev/null; [ ! -e "$dir" ]; eq "$(grep -c 'cos:' "$b")" 0; has "$(cat "$b")" 'o.bind("SUPER + X", "Mine", "true")'
  hide omarchy; rm -rf "$dir"; install_desktop_panel 2>/dev/null; [ ! -e "$dir" ]; }              # not Omarchy: no panel
t_books_step_reruns_when_the_library_map_changes() { setup_cfg; local real=$ENCY_REPO
  mkdir -p "$TMP/repo/cartridges/bin"; cp "$real/cartridges/bin/library-map" "$TMP/repo/cartridges/bin/"; ENCY_REPO="$TMP/repo"
  mark_done books; step_done books; echo "# changed" >>"$ENCY_REPO/cartridges/bin/library-map"; fails step_done books; ENCY_REPO=$real; }
t_unbind_panel_key_keeps_a_linked_file_and_lines_after_a_broken_block() { setup_cfg
  local b real="$HOME/dotfiles/bindings.lua"; b=$(hypr_bindings)
  stub hyprctl 'exit 0'; mkdir -p "$(dirname "$b")" "$(dirname "$real")"
  printf -- '-- mine\n' >"$real"; ln -s "$real" "$b"
  bind_panel_key; unbind_panel_key; [ -L "$b" ]; eq "$(grep -c 'SUPER + ALT + A' "$real")" 0   # a link stays a link
  printf -- '%s\no.bind("SUPER + ALT + A", "COS assistant", "x")\no.bind("SUPER + Y", "Later", "true")\n' "$PANEL_BEGIN" >>"$real"
  unbind_panel_key 2>/dev/null; has "$(cat "$real")" 'o.bind("SUPER + Y", "Later", "true")'     # no end line: kept
  printf -- '%s  \n' "$PANEL_END" >>"$real"; unbind_panel_key                                   # trailing blanks: still the end
  eq "$(grep -c 'cos:' "$real")" 0; fails grep -q 'SUPER + Y' "$real"; has "$(cat "$real")" "-- mine"; }
t_retire_old_cartridges_keeps_casebooks() { setup_cfg; local c="$HOME/.local/share/cartridges"
  mkdir -p "$c/c99/casebook" "$c/c99/cards" "$c/asm-x86" "$c/lookup" "$c/packs/c99"; echo '{}' >"$c/c99/cartridge.json"; echo '{}' >"$c/asm-x86/cartridge.json"
  echo solved >"$c/c99/casebook/one.md"; echo '{}' >"$c/lookup/cartridge.json"; echo keep >"$c/lookup/sources.tsv"
  mkdir -p "$c/train/ct"; echo '{}' >"$c/train/cartridge.json"; echo mode >"$c/train/PROMPT.md"; echo code >"$c/train/ct/cli.py"
  retire_old_cartridges
  [ ! -e "$c/c99" ]; [ ! -e "$c/asm-x86" ]; eq "$(cat "$c/packs/c99/casebook/one.md")" solved
  [ ! -e "$c/lookup/cartridge.json" ]; [ -f "$c/lookup/sources.tsv" ]
  [ ! -e "$c/train/cartridge.json" ]; [ ! -e "$c/train/PROMPT.md" ]; [ -f "$c/train/ct/cli.py" ]; }   # the mode goes, cos-train stays
t_step_files_installs_the_short_system_prompt() { setup_cfg; local a="$HOME/.local/share/cos/agent"
  step_files 2>/dev/null; cmp -s "$ENCY_REPO/pi-agent/SYSTEM.md" "$a/SYSTEM.md"
  [ "$(wc -c <"$a/SYSTEM.md")" -le 1500 ]; }   # it replaces Pi's preamble, tool list, rules and docs (~5.2K chars)
t_cos_tier_from_the_chosen_device() { setup_cfg
  kv_set "$ENCY_CONFIG" BACKEND cpu; kv_set "$ENCY_CONFIG" GPU_KIND nvidia; eq "$(cos_tier)" cpu
  kv_set "$ENCY_CONFIG" BACKEND vulkan; kv_set "$ENCY_CONFIG" GPU_KIND igpu; eq "$(cos_tier)" igpu
  kv_set "$ENCY_CONFIG" BACKEND cuda13; kv_set "$ENCY_CONFIG" GPU_KIND nvidia; eq "$(cos_tier)" gpu
  write_env; has "$(cat "$ENCY_ENV")" 'COS_TIER="gpu"'; }
t_models_step_reruns_when_a_profile_template_changes() { local r="$TMP/repo"
  mkdir -p "$r/templates/chat" "$r/manifests"; cp "$ENCY_REPO/manifests/models.tsv" "$r/manifests/"; echo one >"$r/templates/chat/qwen3.5.jinja"
  setup_cfg; ENCY_REPO="$r" mark_done models; ENCY_REPO="$r" step_done models
  echo two >"$r/templates/chat/qwen3.5.jinja"; ENCY_REPO="$r" fails step_done models; }
t_zim_dir_and_index_dir_default_to_the_data_folder() { setup_cfg
  eq "$(zim_dir)" "$TMP/data/kiwix"; eq "$(index_dir)" "$TMP/data/index"
  kv_set "$ENCY_CONFIG" ZIM_DIR "$TMP/zims"; kv_set "$ENCY_CONFIG" INDEX_DIR "$TMP/idx"
  eq "$(zim_dir)" "$TMP/zims"; eq "$(index_dir)" "$TMP/idx"
  # write_env passes both to the lookup, and the files step (which writes the env file) reruns when they change
  write_env; . "$ENCY_ENV"; eq "$LOOKUP_ZIMS" "$TMP/zims"; eq "$LOOKUP_INDEX" "$TMP/idx"; eq "$LOOKUP_BOOKS" "$TMP/data"
  has "$(step_stamp files)" ":$TMP/zims:$TMP/idx:"; }
t_kiwix_downloads_go_to_zim_dir_and_old_stamps_stay_valid() { setup_cfg; ENCY_DRY_RUN=1
  kiwix_latest() { echo "${2}_2026-10.zim"; }; kiwix_sha() { echo sha; }; fetch() { echo "fetch $2"; }
  eq "$(step_stamp kiwix)" "done:$TMP/data:ee"                  # unset ZIM_DIR leaves the stamp as it was
  kv_set "$ENCY_CONFIG" ZIM_DIR "$TMP/zims"
  has "$(step_kiwix 2>&1)" "fetch $TMP/zims/electronics.stackexchange.com_en_all_2026-10.zim"
  eq "$(step_stamp kiwix)" "done:$TMP/data:ee:$TMP/zims"; }
t_system_packages_add_developer_tools_when_chosen() { setup_cfg; fake_root arch
  case " $(system_packages | tr '\n' ' ') " in *" ngspice "*) echo "developer packages without DEVTOOLS"; return 1 ;; esac
  kv_set "$ENCY_CONFIG" DEVTOOLS yes; out=" $(system_packages | tr '\n' ' ') "
  has "$out" " riscv64-linux-gnu-gcc "; has "$out" " ngspice "; has "$out" " sdl2-compat "
  fake_root rocky fedora; eq "$(pkg_list fedora devtools-packages.tsv)" ""; }      # RHEL rebuilds: none
t_serial_join_adds_the_user_to_the_serial_group_once() { setup_cfg
  stub getent '[ "$2" = dialout ] && echo "dialout:x:20:"'; stub sudo 'echo "$@" >>"$TMP/sudo"'
  serial_group_of_test=$(serial_group); [ -e /dev/ttyUSB0 ] || [ -e /dev/ttyACM0 ] || eq "$serial_group_of_test" dialout
  stub id 'case "$1" in -un) echo tester ;; -nG) echo "tester wheel" ;; -u) echo 1000 ;; esac'
  [ -e /dev/ttyUSB0 ] || [ -e /dev/ttyACM0 ] || { serial_join 2>/dev/null; eq "$(cat "$TMP/sudo")" "usermod -aG dialout tester"; }
  stub id 'case "$1" in -un) echo tester ;; -nG) echo "tester dialout" ;; -u) echo 1000 ;; esac'; rm -f "$TMP/sudo"
  [ -e /dev/ttyUSB0 ] || [ -e /dev/ttyACM0 ] || { serial_join 2>/dev/null; [ ! -e "$TMP/sudo" ]; }
  stub getent 'exit 2'; [ -e /dev/ttyUSB0 ] || [ -e /dev/ttyACM0 ] || has "$(serial_join 2>&1)" "no serial-port group"; }
t_step_devtools_installs_esp_idf_with_the_pinned_installer() { setup_cfg; fake_root arch; arch() { echo x86_64; }; ENCY_DRY_RUN=1
  has "$(step_devtools 2>&1)" "skipping Developer tools"
  kv_set "$ENCY_CONFIG" DEVTOOLS yes; out=$(step_devtools 2>&1)
  has "$out" "releases/download/v$EIM_VERSION/eim-cli-linux-x64-v$EIM_VERSION.zip"
  has "$out" "eim_v$EIM_VERSION install -i v$IDF_VERSION -t esp32,esp32s3,esp32c3,esp32c6 -p $HOME/.espressif -n true"
  has "$out" "idf_tools.py\" install qemu-xtensa qemu-riscv32"
  eq "$(idf_activate)" "$HOME/.espressif/tools/activate_idf_v$IDF_VERSION.sh"
  mkdir -p "$HOME/.espressif/tools/tools/qemu-xtensa/9/qemu/bin" "$HOME/.espressif/tools/tools/qemu-riscv32/9/qemu/bin"
  : >"$(idf_activate)"; : >"$HOME/.espressif/tools/tools/qemu-xtensa/9/qemu/bin/qemu-system-xtensa"
  : >"$HOME/.espressif/tools/tools/qemu-riscv32/9/qemu/bin/qemu-system-riscv32"
  out=$(step_devtools 2>&1); has "$out" "ok: ESP-IDF v$IDF_VERSION"
  case "$out" in *eim-cli*|*idf_tools.py*) echo "installed again: $out"; return 1 ;; esac
  arch() { echo riscv64; }; rm "$(idf_activate)"; fails eim_install
  fake_root alpine; has "$(step_devtools 2>&1)" "not packaged for this distribution"; }

t_step_probe_measures_this_machine_with_llama_bench() { setup_cfg; local d out
  fetch() { mkdir -p "$(dirname "$2")"; : >"$2"; }
  d=$(llama_dir cuda13); mkdir -p "$d"; kv_set "$ENCY_STATE" llama_backend cuda13; kv_set "$ENCY_STATE" llama_device CUDA0
  # a fake llama-bench: 250 tok/s on the GPU, 31.6 on the CPU (-dev none), one JSON line per run, as the real one prints
  printf '#!/bin/sh\necho "$*" >>"%s/bench"\ncase "$*" in *"-dev none"*) t=31.6 ;; *) t=250.2 ;; esac\necho "{\\"n_gen\\": 64, \\"avg_ts\\": $t}"\n' "$TMP" >"$d/llama-bench"
  chmod +x "$d/llama-bench"
  out=$(step_probe 2>&1); has "$out" "CUDA0 250 tok/s, CPU 31 tok/s"
  eq "$(probe_result)" "250 31"
  has "$(sed -n 1p "$TMP/bench")" "-ngl 99 -dev CUDA0"; has "$(sed -n 2p "$TMP/bench")" "-ngl 0 -dev none"
  has "$(cat "$TMP/bench")" "-m $(models_dir)/qwen3.5-0.8b/Qwen3.5-0.8B-IQ4_XS.gguf"
  has "$(step_stamp probe)" "done:0:$LLAMA_TAG:cuda13:"; case "$(step_stamp probe)" in *unmeasured*) echo "measured, but retried"; return 1 ;; esac
  # the GPU run fails (its memory in use): nothing recorded, so the defaults come from the detected hardware
  printf '#!/bin/sh\ncase "$*" in *"-dev none"*) echo "{\\"avg_ts\\": 30}" ;; *) exit 1 ;; esac\n' >"$d/llama-bench"
  out=$(step_probe 2>&1); has "$out" "could not run on CUDA0"; eq "$(probe_result)" ""
  # a CPU-only machine: the CPU run alone
  kv_set "$ENCY_STATE" llama_backend cpu; d=$(llama_dir cpu); mkdir -p "$d"; printf '#!/bin/sh\necho "{\\"avg_ts\\": 18.9}"\n' >"$d/llama-bench"; chmod +x "$d/llama-bench"
  step_probe >/dev/null 2>&1; eq "$(probe_result)" "0 18"
  # offline, --no-probe and a dry run: nothing measured
  fetch() { return 1; }; has "$(step_probe 2>&1)" "could not download"; eq "$(probe_result)" ""
  has "$(step_stamp probe)" ":unmeasured "                       # measured nothing: the next run tries again
  ENCY_NO_PROBE=1; has "$(step_probe 2>&1)" "--no-probe"; has "$(step_stamp probe)" "done:1:"; ENCY_NO_PROBE=0
  ENCY_DRY_RUN=1; has "$(step_probe 2>&1)" "[dry-run] speed probe"
  rm -f "$d/llama-bench"; ENCY_DRY_RUN=0; fetch() { :; }; eq "$(probe_run "$d" /m none)" ""; }
