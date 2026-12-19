# shellcheck shell=bash
# assertions and stubs for tests/run.sh
eq()  { [ "$1" = "$2" ] || { echo "expected [$2] got [$1]"; return 1; }; }
has() { case "$1" in *"$2"*) ;; *) echo "[$1] does not contain [$2]"; return 1 ;; esac; }
fails() { if ( "$@" ) >/dev/null 2>&1; then echo "expected failure: $*"; return 1; fi; }
# stub NAME 'shell body': fake command on PATH
stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" >"$TMP/bin/$1"; chmod +x "$TMP/bin/$1"; }
# hide NAME: make a real command invisible (PATH shadow that reports "not found")
hide() { stub "$1" 'exit 127'; eval "have() { [ \"\$1\" = $1 ] && return 1; command -v \"\$1\" >/dev/null 2>&1; }"; }
fake_root() { export ENCY_ROOT="$TMP/root"; mkdir -p "$ENCY_ROOT/etc" "$ENCY_ROOT/proc"; printf 'ID=%s\nID_LIKE="%s"\n' "$1" "${2:-}" >"$ENCY_ROOT/etc/os-release"; }
# fake_gpu ADDR nvidia|intel|amd|0xVENDOR [MIB]: a graphics device in the fake sysfs (fake_root first). MIB is the
# amdgpu VRAM for amd, else the size of the device's largest memory window (resizable BAR)
fake_gpu() { local d="$ENCY_ROOT/sys/bus/pci/devices/$1"; mkdir -p "$d"; echo "${GPU_CLASS:-0x030000}" >"$d/class"
  case "$2" in nvidia) echo 0x10de ;; intel) echo 0x8086 ;; amd) echo 0x1002 ;; *) echo "$2" ;; esac >"$d/vendor"
  [ -n "${3:-}" ] || return 0
  if [ "$2" = amd ]; then echo $(($3 * 1048576)) >"$d/mem_info_vram_total"
  else printf '0x00000000a0000000 0x00000000a0ffffff 0x40200\n0x%016x 0x%016x 0x14220c\n0x0000000000000000 0x0000000000000000 0x0\n' \
         $((0x4000000000)) $((0x4000000000 + $3 * 1048576 - 1)) >"$d/resource"; fi; }
# fake_smi BUS VRAM CC CUDA_MAJOR: an nvidia-smi whose driver runs one GPU at BUS (as 01:00.0)
fake_smi() { stub nvidia-smi "case \"\$*\" in *--query-gpu=pci.bus_id*) echo \"00000000:$1, $2, $3, NVIDIA Test GPU\" ;;
  *) echo \"| NVIDIA-SMI 600.1   Driver Version: 600.1   CUDA Version: $4.0 |\" ;; esac"; }
# fake_llama DIR [DEVICE_LINES]: a llama-server that runs and lists those devices
fake_llama() { mkdir -p "$1"; printf '#!/usr/bin/env bash\ncase "$1" in --version) echo "version: 1";; --list-devices) printf "Available devices:\\n%%s\\n" "%s";; esac\n' "${2:-}" >"$1/llama-server"
  chmod +x "$1/llama-server"; }
# laptop: 16 GB RAM, an NVIDIA RTX with 4 GB (CUDA 13 driver) and the CPU's built-in Intel graphics
laptop() { fake_root debian; printf 'MemTotal: 16000000 kB\n' >"$ENCY_ROOT/proc/meminfo"; printf 'processor\t: 0\n%.0s' 1 2 3 4 5 6 7 8 >"$ENCY_ROOT/proc/cpuinfo"
  fake_gpu 0000:00:02.0 intel; fake_gpu 0000:01:00.0 nvidia; fake_smi 01:00.0 4096 8.6 13
  stub lspci 'echo "00:02.0 VGA compatible controller: Intel Corporation UHD Graphics (rev 05)"'; arch() { echo x86_64; }; }
# setup_cfg: a minimal answers file (CPU, Normal only, Electronics Stack Exchange) and private install paths
setup_cfg() { ENCY_CONFIG="$TMP/answers.env"; export ENCY_HOME="$HOME" ENCY_STATE="$TMP/state" ENCY_ENV="$TMP/env"
  for kv in "DATA_DIR=$TMP/data" VRAM_MIB=4096 BACKEND=cpu SLOT_core=qwen35-4b SLOT_fast=skip SLOT_abl=skip SLOT_uabl=skip "KIWIX=ee" LOOKUP_BUILD=no; do
    kv_set "$ENCY_CONFIG" "${kv%%=*}" "${kv#*=}"; done; }
# pi_json FILE EXPR: a value from a JSON file (python3 expression over d)
pi_json() { python3 -c 'import json,sys; d = json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$1" "$2"; }
# no test reaches the live desktop: the running Omarchy shell (and so any restart of it) is out of reach
stub omarchy-shell 'exit 1'
