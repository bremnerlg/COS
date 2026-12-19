# shellcheck shell=bash
# esp-board with a fake ESP-IDF: an activation script that puts stub idf.py, python (for esptool) and addr2line on
# PATH, fake serial ports from ESP_BOARD_PORTS, and a pseudo-terminal that plays a board's serial output.

EB="$ENCY_REPO/cartridges/bin/esp-board"

# eb_setup: the fake ESP-IDF, one fake board (an ESP32-C3) and an ESP-IDF project in $TMP/proj
eb_setup() {
  mkdir -p "$TMP/idfbin" "$TMP/dev" "$TMP/proj/main"
  printf 'export PATH="%s:$PATH"\n' "$TMP/idfbin" >"$TMP/activate"
  export ESP_BOARD_ACTIVATE="$TMP/activate" ESP_BOARD_PORTS="$TMP/dev/ttyUSB*" EB_LOG="$TMP/idf.log"
  : >"$TMP/dev/ttyUSB0"
  echo 'cmake_minimum_required(VERSION 3.16)' >"$TMP/proj/CMakeLists.txt"
  printf 'CONFIG_IDF_TARGET="esp32c3"\n' >"$TMP/proj/sdkconfig"
  cat >"$TMP/idfbin/idf.py" <<'SH'
#!/usr/bin/env bash
echo "idf.py $*" >>"$EB_LOG"
case "$*" in
  build)
    [ -n "${EB_BUILD_FAIL:-}" ] && { echo "main.c:3:1: error: expected ';' before '}' token"; exit 2; }
    mkdir -p build; head -c 1234 /dev/zero >build/hello.bin
    printf '{"build_dir": "%s/build", "app_bin": "hello.bin", "app_elf": "hello.elf", "target": "esp32c3"}\n' "$PWD" >build/project_description.json
    echo "main.c:9:5: warning: unused variable 'x' [-Wunused-variable]"; echo "Project build complete." ;;
  set-target*) sed -i "s/CONFIG_IDF_TARGET=.*/CONFIG_IDF_TARGET=\"${2}\"/" sdkconfig ;;
  "-p "*" flash") echo "Hash of data verified." ;;
esac
SH
  cat >"$TMP/idfbin/python" <<'SH'
#!/usr/bin/env bash
case "$*" in *chip-id*) echo "Chip type:          ESP32-C3 (QFN32) (revision v0.4)"; echo "MAC:                aa:bb:cc:dd:ee:ff" ;; esac
SH
  cat >"$TMP/idfbin/xtensa-esp32-elf-addr2line" <<'SH'
#!/usr/bin/env bash
echo "addr2line $*" >>"$EB_LOG"; echo "0x400d1234: app_main at /proj/main/main.c:12"
SH
  chmod +x "$TMP/idfbin/"*
}

# eb_board LINES_FILE: a pseudo-terminal that writes LINES_FILE once the reader opens it; its device path goes to
# $TMP/pty and the writer keeps running in the background until the test ends
eb_board() {
  python3 - "$1" "$TMP/pty" <<'PY' &
import os, pty, sys, time
master, slave = pty.openpty()
open(sys.argv[2] + ".tmp", "w").write(os.ttyname(slave)); os.rename(sys.argv[2] + ".tmp", sys.argv[2])
time.sleep(0.5)
os.write(master, open(sys.argv[1], "rb").read().replace(b"\n", b"\r\n"))
time.sleep(5)
PY
  for _ in $(seq 50); do [ -f "$TMP/pty" ] && break; sleep 0.1; done
}

t_esp_board_build_prints_problems_and_image() {
  eb_setup
  out=$(python3 "$EB" build "$TMP/proj")
  has "$out" "warning: unused variable 'x'"; has "$out" "BUILD OK: build/hello.bin, 1234 bytes, target esp32c3"
  case "$out" in *"Project build complete"*) echo "build chatter was printed"; return 1 ;; esac
  out=$(python3 "$EB" build "$TMP/proj" --target esp32)
  has "$(cat "$TMP/idf.log")" "idf.py set-target esp32"
}

t_esp_board_build_failure_shows_the_error() {
  eb_setup
  code=0; out=$(EB_BUILD_FAIL=1 python3 "$EB" build "$TMP/proj") || code=$?
  eq "$code" 1; has "$out" "error: expected ';'"; has "$out" "BUILD FAILED (exit 2)"
  code=0; out=$(python3 "$EB" build "$TMP") || code=$?
  eq "$code" 1; has "$out" "is not an ESP-IDF project"
}

t_esp_board_describe_then_flash() {
  eb_setup
  code=0; out=$(python3 "$EB" describe "$TMP/proj") || code=$?
  eq "$code" 1; has "$out" "is not built yet"
  python3 "$EB" build "$TMP/proj" >/dev/null
  out=$(python3 "$EB" describe "$TMP/proj")
  eq "$out" "flash hello.bin (1234 bytes, built for esp32c3) from $TMP/proj to ESP32-C3 (MAC aa:bb:cc:dd:ee:ff) on $TMP/dev/ttyUSB0"
  out=$(python3 "$EB" flash "$TMP/proj")
  has "$out" "FLASHED hello.bin (1234 bytes) to $TMP/dev/ttyUSB0"; has "$(cat "$TMP/idf.log")" "idf.py -p $TMP/dev/ttyUSB0 flash"
}

t_esp_board_chooses_the_one_board() {
  eb_setup
  rm "$TMP/dev/ttyUSB0"
  code=0; out=$(python3 "$EB" flash "$TMP/proj") || code=$?
  eq "$code" 1; has "$out" "no board found"
  : >"$TMP/dev/ttyUSB0"; : >"$TMP/dev/ttyUSB1"
  code=0; out=$(python3 "$EB" flash "$TMP/proj") || code=$?
  has "$out" "several boards are connected ($TMP/dev/ttyUSB0, $TMP/dev/ttyUSB1): say which with --port"
  out=$(python3 "$EB" ports)
  has "$out" "$TMP/dev/ttyUSB0: ESP32-C3, MAC aa:bb:cc:dd:ee:ff"
}

t_esp_board_monitor_stops_after_a_crash_and_decodes_it() {
  eb_setup
  printf 'ESP-ROM:esp32 boot\nHello world!\nGuru Meditation Error: Core  0 panic'"'"'ed (LoadProhibited).\n\nBacktrace: 0x400d1234:0x3ffb1230 0x400d5678:0x3ffb1250\n\nRebooting...\nESP-ROM:esp32 boot again\n' >"$TMP/crash.txt"
  printf '\x7fELF\x01\x01\x01\0\0\0\0\0\0\0\0\0\x02\0\x5e\0' >"$TMP/app.elf"         # e_machine 94: Xtensa
  eb_board "$TMP/crash.txt"
  out=$(python3 "$EB" monitor --port "$(cat "$TMP/pty")" --seconds 4 --elf "$TMP/app.elf")
  has "$out" "Hello world!"; has "$out" "--- monitor stopped: the board crashed and rebooted"
  has "$out" "0x400d1234: app_main at /proj/main/main.c:12"
  has "$(cat "$TMP/idf.log")" "-e $TMP/app.elf 0x400d1234 0x400d5678"
}

t_esp_board_monitor_stops_at_the_pattern() {
  eb_setup
  printf 'boot\nI (312) app: sensor ready\nI (900) app: reading 21.5 C\n' >"$TMP/ok.txt"
  eb_board "$TMP/ok.txt"
  out=$(python3 "$EB" monitor --port "$(cat "$TMP/pty")" --seconds 4 --until 'reading [0-9.]+ C')
  has "$out" "sensor ready"; has "$out" "--- monitor stopped: saw 'reading [0-9.]+ C'"
  case "$out" in *"decoded backtrace"*) echo "decoded a backtrace that was not there"; return 1 ;; esac
}

t_esp_board_without_esp_idf_says_how_to_install() {
  eb_setup
  export ESP_BOARD_ACTIVATE="$TMP/missing.sh"
  code=0; out=$(python3 "$EB" build "$TMP/proj") || code=$?
  eq "$code" 1; has "$out" "ESP-IDF v6.1 is not installed"; has "$out" "tick Developer tools"
}
