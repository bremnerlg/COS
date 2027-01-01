# shellcheck shell=bash
# cos-doctor against a fake installed COS in the test's home folder. PATH holds only the test's stubs (and bash for
# them), so the tool checks see exactly the programs a test provides.

# doctor_zim FILE UUID [complete|partial]: a file with a Kiwix archive header (magic, uuid, checksum position);
# a complete one is as long as the header says, a partial one is cut short
doctor_zim() {
  python3 - "$1" "$2" "${3:-complete}" <<'PY'
import struct, sys
path, uid, kind = sys.argv[1], bytes.fromhex(sys.argv[2]), sys.argv[3]
checksum_pos = 4096
head = struct.pack("<IHH", 0x044D495A, 6, 3) + uid
head += b"\0" * (72 - len(head)) + struct.pack("<Q", checksum_pos)
body = head + b"\0" * (checksum_pos + 16 - len(head))
open(path, "wb").write(body if kind == "complete" else body[:1000])
PY
}

# doctor_setup: an installed COS on the CPU with one archive (Electronics SE) and its matching index, voice and
# desktop not chosen, the model server running, kb with one book and no ESP-IDF docs, and cos-train with no feedback
# (its status is $TMP/train-status.json)
doctor_setup() {
  local u=00112233445566778899aabbccddeeff
  unset XDG_STATE_HOME SEARXNG_URL
  mkdir -p "$HOME/.config/cos" "$HOME/.local/bin" "$HOME/.local/share/llm-models/profiles" \
    "$HOME/.local/share/cartridges/lookup" "$HOME/.local/share/cartridges/bin" "$TMP/opt/cpu/llama-test" "$TMP/kiwix" "$TMP/index/ee"
  printf 'LLAMA_DIR="%s"\nLLAMA_DEVICE="CPU"\nLOOKUP_ZIMS="%s"\nLOOKUP_INDEX="%s"\n' "$TMP/opt/cpu/llama-test" "$TMP/kiwix" "$TMP/index" \
    >"$HOME/.config/cos/env"
  (umask 077; echo testkey >"$HOME/.config/cos/server.key")
  printf 'VOICE=no\nDESKTOP=no\n' >"$HOME/.config/cos/answers.env"
  printf '#!/bin/sh\n' >"$TMP/opt/cpu/llama-test/llama-server"; chmod +x "$TMP/opt/cpu/llama-test/llama-server"
  printf 'n-gpu-layers 0\n' >"$HOME/.local/share/llm-models/profiles/core.conf"
  printf '#!/usr/bin/env bash\necho "running: core (:9931)"\n' >"$HOME/.local/bin/qwen-server"
  printf '# key\tkind\tprefix\tlanguage\tlabel\nee\tse\telectronics.stackexchange.com_en_all\ten\tElectronics SE\n' \
    >"$HOME/.local/share/cartridges/lookup/sources.tsv"
  cat >"$HOME/.local/share/cartridges/bin/kb" <<'SH'
#!/usr/bin/env bash
echo "book [] A book"
echo "card [c99] card:c99/x"
echo "idf  [embedded,c99] ESP-IDF v6.1 docs: ${KB_IDF:-0} documents (always searched)"
SH
  echo '{"feedback": 0, "rules_active": 0, "rules_proposed": 0, "venv": false, "jobs": {}, "deployed": []}' >"$TMP/train-status.json"
  printf '#!/usr/bin/env bash\necho "$(<"%s")"\n' "$TMP/train-status.json" >"$HOME/.local/bin/cos-train"   # PATH has no cat
  chmod +x "$HOME/.local/bin/qwen-server" "$HOME/.local/share/cartridges/bin/kb" "$HOME/.local/bin/cos-train"
  doctor_zim "$TMP/kiwix/electronics.stackexchange.com_en_all_2026-10.zim" "$u"
  echo "$u" >"$TMP/index/ee/zim.uuid"; : >"$TMP/index/ee/vec1.bin"
  ln -sf "$(command -v bash)" "$TMP/bin/bash"
}

# doctor_run: cos-doctor's output in $out and its exit code in $code
doctor_run() {
  local py; py=$(command -v python3)
  code=0; out=$(PATH="$TMP/bin" "$py" "$ENCY_REPO/bin/cos-doctor" "$@" 2>&1) || code=$?
}

# doctor_problem_lines: how many MISSING or BROKEN lines the output has (the exit code must equal it)
doctor_problem_lines() { printf '%s\n' "$out" | grep -cE '^(MISSING|BROKEN) ' || true; }

t_cos_doctor_follows_a_custom_server_key_path() {
  doctor_setup
  rm "$HOME/.config/cos/server.key"
  export COS_SERVER_KEY="$TMP/custom-server.key"
  (umask 077; echo testkey >"$COS_SERVER_KEY")
  doctor_run
  has "$out" "OK      server key"
  fails grep -q "server key.*none yet" <<<"$out"
}

t_cos_doctor_reports_working_parts_as_ok() {
  doctor_setup
  for t in gcc ngspice nasm cppcheck riscv64-linux-gnu-gcc qemu-riscv64; do stub "$t" 'exit 0'; done
  mkdir -p "$HOME/.espressif/v6.1/esp-idf/components" "$HOME/.espressif/tools/tools/qemu-xtensa/9/qemu/bin" \
    "$HOME/.espressif/tools/tools/qemu-riscv32/9/qemu/bin"
  : >"$HOME/.espressif/tools/activate_idf_v6.1.sh"
  : >"$HOME/.espressif/tools/tools/qemu-xtensa/9/qemu/bin/qemu-system-xtensa"
  : >"$HOME/.espressif/tools/tools/qemu-riscv32/9/qemu/bin/qemu-system-riscv32"
  export KB_IDF=1200; doctor_run
  has "$out" "OK      model server"; has "$out" "running: core (:9931)"
  has "$out" "cpu build"; has "$out" "n-gpu-layers 0"
  has "$out" "Electronics SE: electronics.stackexchange.com_en_all_2026-10.zim"
  has "$out" "1 books, 1 reference cards"; has "$out" "1200 documents"
  for part in "ngspice" "RISC-V 64" "ESP-IDF" "ESP32 QEMU"; do printf '%s\n' "$out" | grep -qE "^OK +$part " || { echo "$part not OK"; echo "$out"; return 1; }; done
  printf '%s\n' "$out" | grep -qE '^OFF +voice ' && printf '%s\n' "$out" | grep -qE '^OFF +desktop '
  eq "$code" "$(doctor_problem_lines)"
}

t_cos_doctor_missing_tools_point_to_developer_tools() {
  doctor_setup
  printf 'DEVTOOLS=yes\n' >>"$HOME/.config/cos/answers.env"
  doctor_run
  printf '%s\n' "$out" | grep -qE '^MISSING +ngspice ' && printf '%s\n' "$out" | grep -qE '^MISSING +ESP-IDF '
  printf '%s\n' "$out" | grep -qE '^MISSING +kb ESP-IDF docs '
  has "$out" "fix: run ./install.sh from the COS folder and tick Developer tools on the Options screen"
  [ "$code" -ge 6 ] || { echo "exit $code"; return 1; }
  eq "$code" "$(doctor_problem_lines)"
}

t_cos_doctor_reports_unchosen_optional_parts_as_off_not_problems() {
  doctor_setup
  printf 'LOOKUP_BOOKS="%s"\n' "$TMP/nobooks" >>"$HOME/.config/cos/env"
  rm -rf "$TMP/kiwix"
  cat >"$HOME/.local/share/cartridges/bin/kb" <<'SH'
#!/usr/bin/env bash
echo "card [c99] card:c99/x"
echo "idf  [embedded,c99] ESP-IDF v6.1 docs: 0 documents (always searched)"
SH
  chmod +x "$HOME/.local/share/cartridges/bin/kb"
  doctor_run
  eq "$code" 0
  eq "$(doctor_problem_lines)" 0
  for part in gcc ngspice nasm cppcheck "RISC-V 64" ESP-IDF "ESP32 QEMU" "kb ESP-IDF docs" archives "index bk" \
              "kb books" "books folder"; do
    printf '%s\n' "$out" | grep -qE "^OFF +$part " || { echo "$part is not OFF"; echo "$out"; return 1; }
  done
}

t_cos_doctor_json_output_reports_rows_and_only_required_problems() {
  doctor_setup
  doctor_run --json
  python3 - "$code" "$out" <<'PY'
import json, sys
code, raw = int(sys.argv[1]), sys.argv[2]
r = json.loads(raw)
assert r["ok"] is True and r["problems"] == 0 and code == 0, r
assert any(x["status"] == "OFF" and x["part"] == "voice" and x["required"] is False for x in r["rows"]), r
assert all(x["required"] == (x["status"] in ("MISSING", "BROKEN")) for x in r["rows"]), r
PY
  rm "$TMP/index/ee/zim.uuid"
  doctor_run --json
  python3 - "$code" "$out" <<'PY'
import json, sys
code, raw = int(sys.argv[1]), sys.argv[2]
r = json.loads(raw)
assert r["ok"] is False and r["problems"] == 1 and code == 1, r
bad = [x for x in r["rows"] if x["required"]]
assert len(bad) == 1 and bad[0]["part"] == "index ee" and bad[0]["status"] == "MISSING", bad
assert bad[0]["fix"] == "cos-index archives ee", bad
PY
}

t_cos_doctor_index_for_another_archive_is_broken() {
  doctor_setup
  echo ffeeddccbbaa99887766554433221100 >"$TMP/index/ee/zim.uuid"
  doctor_run
  has "$out" "the index belongs to another archive than electronics.stackexchange.com_en_all_2026-10.zim"
  has "$out" "fix: cos-index archives ee"
  rm "$TMP/index/ee/zim.uuid"; doctor_run
  has "$out" "no index for electronics.stackexchange.com_en_all_2026-10.zim"
}

t_cos_doctor_index_without_vectors_is_missing() {
  doctor_setup
  rm "$TMP/index/ee/vec1.bin"
  doctor_run
  has "$out" "has no vectors (meaning search is off; words still work)"
}

t_cos_doctor_finds_stray_archives() {
  doctor_setup
  mkdir -p "$HOME/Documents/projects/cos" "$HOME/Downloads"
  doctor_zim "$HOME/Documents/projects/cos/stackoverflow.com_en_all_2026-07.zim.part" 0123456789abcdef0123456789abcdef
  doctor_zim "$HOME/Downloads/wikipedia_en_all_nopic_2026-06.zim.part" 0123456789abcdef0123456789abcdef partial
  doctor_run
  has "$out" "~/Documents/projects/cos/stackoverflow.com_en_all_2026-07.zim.part is a complete archive outside the archive folder"
  has "$out" "$TMP/kiwix/stackoverflow.com_en_all_2026-07.zim'"
  has "$out" "~/Downloads/wikipedia_en_all_nopic_2026-06.zim.part is an unfinished download (24.3%)"
  has "$out" "fix: rm '$HOME/Downloads/wikipedia_en_all_nopic_2026-06.zim.part'"
  case "$out" in *"kiwix/electronics"*"stray"*) echo "an archive in the archive folder was reported"; return 1 ;; esac
}

t_cos_doctor_skips_a_link_to_a_missing_archive() {
  doctor_setup
  mkdir -p "$HOME/Downloads"
  ln -s "$TMP/gone.zim" "$HOME/Downloads/old.zim"
  doctor_run
  has "$out" "not checked (cos-doctor --online checks it)"          # the checks after it still ran
  case "$out" in *"old.zim"*) echo "a link to nothing was reported as an archive"; return 1 ;; esac
}

t_cos_doctor_gpu_device_with_cpu_profile_is_broken() {
  doctor_setup
  sed -i 's/LLAMA_DEVICE="CPU"/LLAMA_DEVICE="CUDA0"/' "$HOME/.config/cos/env"
  doctor_run
  has "$out" "core: n-gpu-layers 0 although the device is CUDA0"
}

t_cos_doctor_nvidia_card_on_a_cpu_build_is_broken() {
  doctor_setup
  stub nvidia-smi 'echo "NVIDIA Test GPU, 100 MiB, 4096 MiB"'
  doctor_run
  has "$out" "NVIDIA Test GPU, 100 MiB, 4096 MiB, but the model runs on the cpu build"
  has "$out" "choose the NVIDIA (CUDA) build"
}

t_cos_doctor_checks_chosen_voice_and_desktop() {
  doctor_setup
  printf 'VOICE=yes\n' >"$HOME/.config/cos/answers.env"
  printf '#!/usr/bin/env bash\necho "FAIL: recognized 2 of 9 words"\nexit 1\n' >"$HOME/.local/bin/cos-voice"
  printf '#!/usr/bin/env bash\necho "{\\"ok\\": true, \\"observation\\": \\"volume 40%%\\"}"\n' >"$HOME/.local/bin/cos-desktop"
  chmod +x "$HOME/.local/bin/cos-voice" "$HOME/.local/bin/cos-desktop"
  doctor_run
  printf '%s\n' "$out" | grep -qE '^BROKEN +voice +FAIL: recognized 2 of 9 words'
  printf '%s\n' "$out" | grep -qE '^OK +desktop +volume 40%'
}

t_cos_doctor_reports_books_read_from_elsewhere() {
  doctor_setup
  mkdir -p "$TMP/books/Pdfs" "$HOME/.local/share/llm-models/books-text"
  : >"$TMP/books/Pdfs/a.pdf"
  printf 'LOOKUP_BOOKS="%s"\n' "$TMP/books" >>"$HOME/.config/cos/env"
  printf 'Pdfs - a.txt\t%s\t1\t1\n' "$TMP/books/Pdfs/a.pdf" >"$HOME/.local/share/llm-models/books-text/.sources.tsv"
  doctor_run
  has "$out" "1 of 1 indexed books read from here"
  printf 'shared - b.txt\t%s\t1\t1\n' "$TMP/books/shared/b.pdf" >>"$HOME/.local/share/llm-models/books-text/.sources.tsv"
  doctor_run
  has "$out" "1 of 2 indexed books are no longer where they were read"; has "$out" "fix: cos-index books"
  rm -r "$TMP/books"; doctor_run
  has "$out" "does not exist (LOOKUP_BOOKS in ~/.config/cos/env)"
}

t_cos_doctor_checks_the_server_key() {
  doctor_setup
  rm "$HOME/.config/cos/server.key"
  doctor_run; has "$out" "MISSING server key       none yet: web pages in a browser can use the model server"
  echo testkey >"$HOME/.config/cos/server.key"; chmod 644 "$HOME/.config/cos/server.key"
  doctor_run; has "$out" "BROKEN  server key       $HOME/.config/cos/server.key can be read by other users"
  chmod 600 "$HOME/.config/cos/server.key"
  mkdir -p "$HOME/.local/state/qwen-server"; sleep 30 & local server=$!     # a server started without the key
  echo "$server" >"$HOME/.local/state/qwen-server/pid"
  doctor_run; has "$out" "MISSING server key       the running model server was started without it"
  kill "$server"
}

t_cos_doctor_reports_training_and_a_tuned_assistant_that_no_longer_fits() {
  doctor_setup
  doctor_run
  has "$out" "OK      training"; has "$out" "0 feedback records, 0 active rules"
  has "$out" "OFF     trainer"                                             # made on the first local job, not a problem
  echo '{"feedback": 7, "waiting": 2, "rules_active": 2, "rules_proposed": 1, "venv": true, "jobs": {"trained": 1},
    "deployed": [{"id": "a", "name": "COS (tuned: terse)", "ok": true, "why": ""},
                 {"id": "b", "name": "COS (tuned: old)", "ok": false, "why": "the slot'"'"'s model changed"}]}' >"$TMP/train-status.json"
  doctor_run
  has "$out" "7 feedback records, 2 active rules, 1 proposed, 2 rated questions without examples yet (/train synthesize)"
  has "$out" "OK      trainer"
  has "$out" "COS (tuned: terse)"
  has "$out" "COS (tuned: old): the slot's model changed"
  has "$out" "fix: cos-train rollback"
  eq "$code" "$(doctor_problem_lines)"
  rm "$HOME/.local/bin/cos-train"; doctor_run
  has "$out" "cos-train is not installed"
}
