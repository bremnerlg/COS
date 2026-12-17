# hardware: graphics detection from a fake sysfs, the llama.cpp backend for each GPU, the device llama.cpp sees,
# fallback when a backend cannot run, "auto" answers, Pi's model list, and the wizard screens

t_gpu_list_order_nvidia_then_vram_then_kind() { laptop; fake_gpu 0000:03:00.0 amd 8192; fake_gpu 0000:04:00.0 intel 16384
  GPU_CLASS=0x020000 fake_gpu 0000:05:00.0 intel; fake_gpu 0000:06:00.0 0x1af4
  eq "$(gpu_list | cut -f1,3,4 | tr '\t\n' ', ')" "0000:01:00.0,nvidia,4096 0000:04:00.0,arc,16384 0000:03:00.0,amd,8192 0000:00:02.0,igpu,0 "
  has "$(gpu_list | head -n1)" "8.6	NVIDIA Test GPU"; has "$(gpu_list | tail -n1)" "Intel Corporation UHD Graphics"
  # without the NVIDIA driver the card has no known VRAM and comes last; equal VRAM: built-in, then Arc, then AMD
  stub nvidia-smi 'exit 9'; eq "$(gpu_list | cut -f3 | tr '\n' ' ')" "arc amd igpu nvidia "
  rm -rf "$ENCY_ROOT/sys"; fake_gpu 0000:07:00.0 amd; fake_gpu 0000:00:02.0 intel; fake_gpu 0000:08:00.0 intel
  stub lspci 'echo "07:00.0 VGA compatible controller: AMD Navi 32"'; eq "$(gpu_list | cut -f3 | tr '\n' ' ')" "igpu arc amd "
  # AMD APUs share RAM: a small carve-out, or a known APU name when amdgpu reports nothing
  rm -rf "$ENCY_ROOT/sys"; fake_gpu 0000:c4:00.0 amd 512; eq "$(gpu_list | cut -f3,4)" "igpu	0"
  rm -rf "$ENCY_ROOT/sys"; fake_gpu 0000:c4:00.0 amd; stub lspci 'echo "c4:00.0 Display controller: AMD Phoenix1 (rev c4)"'
  eq "$(gpu_list | cut -f3,6)" "igpu	AMD Phoenix1"; rm -rf "$ENCY_ROOT/sys"; eq "$(gpu_list)" ""; }

t_pci_bar_mib_nvidia_info_and_cuda_major() { laptop; fake_gpu 0000:04:00.0 intel 16384; eq "$(pci_bar_mib "$ENCY_ROOT/sys/bus/pci/devices/0000:04:00.0")" 16384
  eq "$(pci_bar_mib "$ENCY_ROOT/sys/bus/pci/devices/0000:00:02.0")" 0; eq "$(pci_name 00:02.0)" "Intel Corporation UHD Graphics"
  eq "$(nvidia_info)" "01:00.0	4096	8.6	NVIDIA Test GPU"; eq "$(nvidia_cuda_major)" 13
  stub nvidia-smi 'echo "| NVIDIA-SMI 620.85.02   KMD Version: 620.85.02   CUDA UMD Version: 13.5 |"'; eq "$(nvidia_cuda_major)" 13
  hide nvidia-smi; eq "$(nvidia_info)" ""; eq "$(nvidia_cuda_major)" ""; }

t_gpu_budget_and_memory_label() { eq "$(gpu_budget igpu 0 16000)" 8000; eq "$(gpu_budget igpu 0 6000)" 1904; eq "$(gpu_budget igpu 0 3000)" 0
  eq "$(gpu_budget nvidia 4096 16000)" 4096; eq "$(gpu_budget arc "" 16000)" 0
  eq "$(gpu_memory_label nvidia 4096)" "4.0 GB VRAM"; eq "$(gpu_memory_label nvidia 0)" "no NVIDIA driver"
  eq "$(gpu_memory_label arc 0)" "VRAM unknown"; eq "$(gpu_memory_label igpu 0)" "built in, shares RAM"; }

t_gpu_backend_for_each_device() { laptop; hide nvcc
  eq "$(gpu_backend nvidia 8.6)" cuda13; eq "$(gpu_backend nvidia 6.1)" cuda12          # Pascal: CUDA 13 dropped it
  fake_smi 01:00.0 4096 8.6 12; eq "$(gpu_backend nvidia 8.6)" cuda12
  fake_smi 01:00.0 4096 8.6 11; eq "$(gpu_backend nvidia 8.6)" vulkan
  stub nvcc 'exit 0'; have() { command -v "$1" >/dev/null 2>&1; }; eq "$(gpu_backend nvidia 8.6)" cuda; eq "$(gpu_backend nvidia -)" vulkan
  for k in igpu arc amd; do eq "$(gpu_backend $k)" vulkan; done; eq "$(gpu_backend cpu)" cpu
  arch() { echo aarch64; }; fake_smi 01:00.0 4096 8.7 12; hide nvcc; eq "$(gpu_backend nvidia 8.7)" vulkan   # no CUDA 12 arm64 build
  fake_smi 01:00.0 4096 8.7 13; eq "$(gpu_backend nvidia 8.7)" cuda13
  arch() { echo x86_64; }; fails is_musl; mkdir -p "$ENCY_ROOT/lib"; : >"$ENCY_ROOT/lib/ld-musl-x86_64.so.1"; is_musl
  eq "$(gpu_backend nvidia 8.6)" vulkan; fails llama_asset cpu x86_64; }

t_llama_asset_chain_and_labels() { laptop; has "$(llama_asset cuda13 x86_64)" "cudart-llama-$LLAMA_TAG-bin-ubuntu-cuda-13.5-x64.tar.gz"
  read -r f sha rt _ <<<"$(llama_asset cpu x86_64)"; eq "$f" "llama-$LLAMA_TAG-bin-ubuntu-x64.tar.gz"; eq "${#sha}" 64; eq "$rt" -
  fails llama_asset cuda12 aarch64; fails llama_asset rocm x86_64
  eq "$(backend_chain cuda13)" "cuda13 vulkan cpu"; eq "$(backend_chain vulkan)" "vulkan cpu"; eq "$(backend_chain cpu)" cpu
  eq "$(backend_label cuda13)" "CUDA 13"; eq "$(backend_label cuda)" "CUDA, built here"; eq "$(backend_label vulkan)" Vulkan; eq "$(backend_label x)" CPU; }

t_llama_device_picks_the_chosen_gpu() { local d="$TMP/l"
  fake_llama "$d" "  Vulkan0: Intel(R) UHD Graphics (CML GT2) (11856 MiB, 8917 MiB free)
  Vulkan1: NVIDIA GeForce RTX 3050 Laptop GPU (4096 MiB, 590 MiB free)"
  eq "$(llama_device "$d" vulkan nvidia nvidia)" Vulkan1; eq "$(llama_device "$d" vulkan intel igpu)" Vulkan0; fails llama_device "$d" vulkan amd amd
  eq "$(llama_device "$d" cpu none cpu)" ""; eq "$(llama_device "$d" vulkan "" "")" Vulkan0
  fake_llama "$d" "  Vulkan0: Intel(R) Arc(TM) A770 Graphics (DG2) (16032 MiB, 15000 MiB free)
  Vulkan1: Intel(R) Arc(TM) Graphics (MTL) (7000 MiB, 6000 MiB free)"
  eq "$(llama_device "$d" vulkan intel arc)" Vulkan0; eq "$(llama_device "$d" vulkan intel igpu)" Vulkan1
  fake_llama "$d" "  CUDA0: NVIDIA GeForce RTX 3050 Laptop GPU (3790 MiB, 3667 MiB free)"; eq "$(llama_device "$d" cuda13 nvidia nvidia)" CUDA0
  fake_llama "$d" ""; fails llama_device "$d" vulkan nvidia nvidia; }

# llama_curl: a curl that "downloads" a release tarball: llama-b1/llama-server, or the CUDA runtime in a folder of its own
llama_curl() { stub curl 'for a; do [ "${p:-}" = -o ] && o=$a; p=$a; done; w="$TMP/rel$$"; rm -rf "$w"; mkdir -p "$w/llama-b1" "$w/cudart"
  case "$o" in *cudart*) : >"$w/cudart/libcudart.so.13"; (cd "$w" && tar -czf "$o" cudart) ;;
    *) printf "#!/usr/bin/env bash\nexit ${SERVER_RC:-0}\n" >"$w/llama-b1/llama-server"; chmod +x "$w/llama-b1/llama-server"; (cd "$w" && tar -czf "$o" llama-b1) ;; esac'; }

t_llama_install_prebuilt_runtime_and_source_fallback() { export ENCY_HOME="$HOME"; arch() { echo x86_64; }; llama_curl; hide nvcc
  llama_asset() { echo "a.tar.gz - cudart-b.tar.gz -"; }
  llama_install cuda13 2>/dev/null; d=$(llama_dir cuda13); [ -x "$d/llama-server" ]; [ -f "$d/libcudart.so.13" ]; llama_runnable "$d"
  has "$(llama_install cuda13 2>&1)" "ok: llama.cpp"
  # a prebuilt build that cannot run here is replaced by a source build; CUDA needs nvcc for that
  export SERVER_RC=127; rm -rf "$HOME/.cache/cos"; d=$(llama_dir cuda12)
  out=$(llama_install cuda12 2>&1) && { echo "expected failure"; return 1; }
  has "$out" "cannot run here"; has "$out" "needs the CUDA toolkit"; fails llama_runnable "$d"; unset SERVER_RC
  ENCY_DRY_RUN=1; llama_asset() { return 1; }; out=$(llama_install vulkan 2>&1); has "$out" "git clone --depth 1 --branch $LLAMA_TAG"
  has "$out" -DGGML_VULKAN=ON; has "$(llama_build cpu "$TMP/x" 2>&1)" "--target llama-server"
  stub nvcc 'exit 0'; have() { command -v "$1" >/dev/null 2>&1; }; has "$(llama_build cuda "$TMP/x" 2>&1)" -DGGML_CUDA=ON; }

t_step_llama_records_backend_device_and_falls_back() { setup_cfg; laptop
  for kv in GPU=0000:01:00.0 GPU_VENDOR=nvidia GPU_KIND=nvidia BACKEND=cuda13; do kv_set "$ENCY_CONFIG" "${kv%%=*}" "${kv#*=}"; done
  # CUDA 13 does not install and Vulkan sees only the built-in GPU (no NVIDIA Vulkan driver): the CPU build is used
  llama_install() { case "$1" in cuda13) return 1 ;; vulkan) fake_llama "$(llama_dir vulkan)" "  Vulkan0: Intel(R) UHD Graphics (100 MiB, 1 MiB free)" ;;
    *) fake_llama "$(llama_dir cpu)" ;; esac; }
  out=$(step_llama 2>&1); has "$out" "trying llama.cpp with Vulkan instead"; has "$out" "cannot see the GPU"; eq "$(llama_backend)" cpu
  has "$(cat "$ENCY_ENV")" "/cpu/llama-$LLAMA_TAG"
  llama_install() { fake_llama "$(llama_dir "$1")" "  CUDA0: NVIDIA GeForce RTX 3050 Laptop GPU (3790 MiB, 3667 MiB free)"; }
  step_llama 2>/dev/null; eq "$(llama_backend)" cuda13; . "$ENCY_ENV"; eq "$LLAMA_DEVICE" CUDA0; has "$LLAMA_DIR" "/cuda13/llama-$LLAMA_TAG"
  llama_install() { return 1; }; fails step_llama; ENCY_DRY_RUN=1; llama_install() { :; }; step_llama 2>/dev/null; }

t_cfg_auto_resolves_per_machine() { setup_cfg; laptop
  for k in GPU GPU_VENDOR GPU_KIND BACKEND VRAM_MIB SLOT_core SLOT_abl; do kv_set "$ENCY_CONFIG" $k auto; done
  # hw_snapshot probes once: later answers come from the snapshot, not from the devices
  ( hw_snapshot; stub nvidia-smi 'exit 1'; eq "$(cfg GPU)" 0000:01:00.0; eq "$(cfg BACKEND)" cuda13 ) || return 1; fake_smi 01:00.0 4096 8.6 13
  eq "$(cfg GPU)" 0000:01:00.0; eq "$(cfg GPU_VENDOR)" nvidia; eq "$(cfg GPU_KIND)" nvidia; eq "$(cfg BACKEND)" cuda13
  eq "$(cfg VRAM_MIB)" 4096; eq "$(cfg SLOT_core)" qwen35-4b; eq "$(slot_model abl)" qwen35-4b-heretic; eq "$(cfg_auto OTHER)" auto
  rm -rf "$ENCY_ROOT/sys"; eq "$(cfg GPU)" cpu; eq "$(cfg BACKEND)" cpu; eq "$(cfg VRAM_MIB)" 0; eq "$(cfg GPU_KIND)" cpu
  fake_gpu 0000:00:02.0 intel; eq "$(cfg BACKEND)" vulkan; eq "$(cfg VRAM_MIB)" 7812; }

t_stamps_redo_steps_when_hardware_or_models_change() { setup_cfg; for s in packages llama models; do mark_done $s; step_done $s; done
  kv_set "$ENCY_CONFIG" BACKEND vulkan; fails step_done llama; fails step_done packages
  kv_set "$ENCY_CONFIG" SLOT_fast qwen35-4b-mtp; fails step_done models; mark_done models; kv_set "$ENCY_CONFIG" VRAM_MIB 8192; fails step_done models; }

t_gpu_packages_and_system_packages_for_vulkan() { fake_root debian; eq "$(gpu_packages arch intel)" "vulkan-icd-loader vulkan-intel"; eq "$(gpu_packages debian nvidia)" libvulkan1
  eq "$(gpu_packages fedora amd)" "vulkan-loader mesa-vulkan-drivers"; eq "$(gpu_packages arch none)" ""; eq "$(gpu_packages arch)" ""
  for f in debian fedora arch suse alpine; do for v in nvidia intel amd; do [ -n "$(gpu_packages $f $v)" ] || { echo "no $f $v"; return 1; }; done; done
  setup_cfg; fake_root debian; stub sudo 'echo "$@" >>"$TMP/sudo"'; stub dpkg-query 'exit 1'; kv_set "$ENCY_CONFIG" BACKEND vulkan
  kv_set "$ENCY_CONFIG" GPU_VENDOR amd; has "$(system_packages | paste -sd' ' -)" "libzim-dev"; step_packages 2>/dev/null; has "$(cat "$TMP/sudo")" "libzim-dev"; has "$(cat "$TMP/sudo")" mesa-vulkan-drivers
  kv_set "$ENCY_CONFIG" BACKEND cuda13; : >"$TMP/sudo"; step_packages 2>/dev/null; case "$(cat "$TMP/sudo")" in *vulkan*) echo "Vulkan packages for CUDA"; return 1 ;; esac; }


t_pi_models_lists_only_chosen_assistants() { setup_cfg; local a="$HOME/.local/share/cos/agent" p; p=$(models_dir)/profiles
  mkdir -p "$a" "$p"; cp "$ENCY_REPO/pi-agent/models.json" "$ENCY_REPO/pi-agent/settings.json" "$a/"
  pi_models; cmp -s "$a/models.json" "$ENCY_REPO/pi-agent/models.json"                       # no profiles yet: untouched
  printf 'model x\nctx-size 8192\n' >"$p/fast.conf"; printf 'model y\nctx-size 24576\n' >"$p/abl.conf"
  ENCY_DRY_RUN=1; has "$(pi_models 2>&1)" "Pi models: fast=8192 abl=24576"; ENCY_DRY_RUN=0; pi_models
  eq "$(pi_json "$a/models.json" '" ".join("%s:%s:%s" % (m["id"], m["contextWindow"], m["maxTokens"]) for m in d["providers"]["local"]["models"])')" \
     "qwen3.5-4b-fast:8192:4096 qwen3.5-4b-abl:24576:8192"
  eq "$(pi_json "$a/settings.json" 'd["defaultModel"]')" qwen3.5-4b-fast
  printf 'ctx-size 24576\n' >"$p/core.conf"; pi_models; eq "$(pi_json "$a/settings.json" 'd["defaultModel"]')" qwen3.5-4b-fast
  hide python3; has "$(pi_models 2>&1)" "python3 is missing"; }

t_hw_report_lists_devices_best_first() { laptop; out=$(hw_report); has "$out" "System: debian"; has "$out" "8 cores"
  has "$out" "1. NVIDIA Test GPU: 4.0 GB VRAM, CUDA 13"; has "$out" "2. Intel Corporation UHD Graphics: built in, shares RAM, Vulkan"
  rm -rf "$ENCY_ROOT/sys"; has "$(hw_report)" "none found: the model runs on the CPU"; }

t_ask_hardware_choices() { laptop; ENCY_CONFIG="$TMP/a.env"; : >"$ENCY_CONFIG"; ENCY_YES=1; ask_hardware
  eq "$(cfg GPU)" 0000:01:00.0; eq "$(cfg GPU_NAME)" "NVIDIA Test GPU"; eq "$(cfg BACKEND)" cuda13; eq "$(cfg VRAM_MIB)" 4096; eq "$(cfg GPU_VENDOR)" nvidia
  ENCY_YES=0; ENCY_PLAIN=1
  menu=$(echo 0000:00:02.0 | ask_hardware 2>&1 >/dev/null); has "$menu" "CPU only: 8 cores"; eq "$(cfg GPU_KIND)" igpu; eq "$(cfg BACKEND)" vulkan; eq "$(cfg VRAM_MIB)" 7812
  echo cpu | ask_hardware 2>/dev/null; eq "$(cfg BACKEND)" cpu; eq "$(cfg VRAM_MIB)" 0; eq "$(cfg GPU_KIND)" cpu
  fake_gpu 0000:04:00.0 intel; printf '0000:04:00.0\n12288\n' | ask_hardware 2>/dev/null; eq "$(cfg GPU_KIND)" arc; eq "$(cfg VRAM_MIB)" 12288
  printf '0000:04:00.0\nlots\n' | ask_hardware 2>/dev/null; eq "$(cfg VRAM_MIB)" 0
  stub nvidia-smi 'exit 9'; out=$(echo 0000:01:00.0 | ask_hardware 2>&1); has "$out" "NVIDIA driver is not running"; eq "$(cfg BACKEND)" vulkan; }

t_ask_models_assistant_checklist() { laptop; ENCY_CONFIG="$TMP/a.env"; : >"$ENCY_CONFIG"; kv_set "$ENCY_CONFIG" VRAM_MIB 4096; ENCY_YES=1; ask_models
  eq "$(cfg SLOT_core)" qwen35-4b; eq "$(cfg SLOT_fast)" qwen35-4b-mtp; eq "$(cfg SLOT_abl)" qwen35-4b-heretic
  eq "$(cfg SLOT_uabl)" qwen35-4b-heretic-zuzett; eq "$(slot_name fast)" "Normal (fast)"; eq "$(slot_name uabl)" Ultra-abliterated
  ENCY_YES=0; ENCY_PLAIN=1; menu=$(printf 'n\nn\ny\nn\nn\n' | ask_models 2>&1 >/dev/null); eq "$(cfg SLOT_core)" skip; eq "$(cfg SLOT_abl)" qwen35-4b-heretic
  has "$menu" "Normal: Qwen3.5-4B UD-Q4_K_XL"; has "$menu" "fits GPU"
  # nothing ticked: asked again, then Normal; customised: the menu offers every model that can run
  printf 'n\nn\nn\nn\n%.0s' 1 2 3 | ask_models >/dev/null 2>&1; eq "$(cfg SLOT_core)" qwen35-4b
  printf 'y\nn\nn\nn\ny\nqwen35-9b\n' | ask_models >/dev/null 2>&1; eq "$(cfg SLOT_core)" qwen35-9b; eq "$(cfg SLOT_fast)" skip; }

t_ask_library_and_options() { laptop; ENCY_CONFIG="$TMP/a.env"; : >"$ENCY_CONFIG"; ENCY_YES=1; ENCY_DATA_DEFAULT="$TMP/data"; ask_library
  eq "$(cfg DATA_DIR)" "$TMP/data"; eq "$(cfg KIWIX)" "wpn ee"; eq "$(cfg KIWIX_DIR)" ""; ask_options; eq "$(cfg LOOKUP_BUILD)" no
  ENCY_YES=0; ENCY_PLAIN=1; printf 'y\n' | ask_options >/dev/null 2>&1; eq "$(cfg LOOKUP_BUILD)" yes; }

t_answers_summary_and_wizard_screens() { laptop; ENCY_YES=1; ENCY_CONFIG="$TMP/a.env"; wizard 2>/dev/null
  stub pacman 'shift; printf "%s\n" "$@" | grep -x cmake; exit 127'; stub dpkg-query 'exit 1'; out=$(answers_summary)
  has "$out" "Model runs on: NVIDIA Test GPU (CUDA 13, 4.0 GB for the model)"; has "$out" "Normal: Qwen3.5-4B UD-Q4_K_XL"; has "$out" "Voice: no"; has "$out" "Search indexes now: no"
  case "$(os_family)" in debian) has "$out" "to install with sudo: build-essential cmake" ;; arch) has "$out" "to install with sudo: cmake" ;; esac
  has "$out" "Ultra-abliterated: "                                                      # every assistant is ticked
  kv_set "$ENCY_CONFIG" SLOT_abl skip; kv_set "$ENCY_CONFIG" SLOT_uabl skip
  case "$(answers_summary)" in *Abliterated*) echo "unticked assistant in the summary"; return 1 ;; esac
  kv_set "$ENCY_CONFIG" VOICE yes; kv_set "$ENCY_CONFIG" VOICE_PRESETS "robot hal"; has "$(answers_summary)" "default voice robot"; }
t_pi_models_writes_compaction_budgets_per_window() { setup_cfg; local a="$HOME/.local/share/cos/agent" p; p=$(models_dir)/profiles
  mkdir -p "$a" "$p"; cp "$ENCY_REPO/pi-agent/models.json" "$a/"; printf '{"theme": "dark", "defaultProvider": "local"}\n' >"$a/settings.json"
  printf 'ctx-size 8192\n' >"$p/core.conf"; printf 'ctx-size 24576\n' >"$p/fast.conf"; printf 'ctx-size 32768\n' >"$p/abl.conf"; printf 'ctx-size 40960\n' >"$p/uabl.conf"
  pi_models
  local o='d["compaction"]["modelOverrides"]'
  eq "$(pi_json "$a/settings.json" "' '.join('%s:%d:%d' % (k, v['reserveTokens'], v['keepRecentTokens']) for k, v in sorted($o.items()))")" \
     "local/qwen3.5-4b:2730:1024 local/qwen3.5-4b-abl:10240:6144 local/qwen3.5-4b-fast:8192:3072 local/qwen3.5-4b-uabl:10240:9216"
  eq "$(pi_json "$a/settings.json" 'd["theme"]')" dark                                    # the user's own settings stay
  # what compaction keeps leaves the prompt, a summary and room for turns under the threshold
  pi_json "$a/settings.json" "all(v['keepRecentTokens'] + $PI_PROMPT_TOKENS + 1500 < c - v['reserveTokens'] for c, v in zip([32768, 24576, 40960], [$o['local/qwen3.5-4b-abl'], $o['local/qwen3.5-4b-fast'], $o['local/qwen3.5-4b-uabl']]))" | grep -qx True
  rm "$p/core.conf"; pi_models; eq "$(pi_json "$a/settings.json" "'local/qwen3.5-4b' in $o")" False; }
t_pi_models_shows_each_models_name() { setup_cfg; local a="$HOME/.local/share/cos/agent" p; p=$(models_dir)/profiles
  mkdir -p "$a" "$p" "$HOME/.config/cos"; cp "$ENCY_REPO/pi-agent/models.json" "$ENCY_REPO/pi-agent/settings.json" "$a/"
  printf 'ctx-size 24576\n' >"$p/core.conf"; printf 'ctx-size 24576\n' >"$p/uabl.conf"
  printf '{"names": {"qwen3.5-4b-uabl": "Mother"}}\n' >"$HOME/.config/cos/agent.json"; pi_models
  eq "$(pi_json "$a/models.json" '" | ".join(m["name"] for m in d["providers"]["local"]["models"])')" "C3P0 (Normal) | Mother (Ultra-abliterated)"; }

t_wsl_vulkan_gpu_detected() { fake_root arch; mkdir -p "$ENCY_ROOT/dev" "$ENCY_ROOT/proc"
  : >"$ENCY_ROOT/dev/dxg"; printf 'Linux version 6.6.0-microsoft-standard-WSL2\n' >"$ENCY_ROOT/proc/version"
  # Microsoft DXG adapters (0x1414) are present but not a real GPU vendor for COS
  GPU_VENDOR=0x1414 GPU_CLASS=0x030200 fake_gpu 2855:00:00.0 1414
  stub vulkaninfo 'cat <<'"'"'EOF'"'"'
GPU0:
	apiVersion         = 1.2.363
	driverVersion      = 26.3.1
	vendorID           = 0x8086
	deviceID           = 0x64a0
	deviceType         = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU
	deviceName         = Microsoft Direct3D12 (Intel(R) Arc(TM) 140V GPU (16GB))
	driverID           = DRIVER_ID_MESA_DOZEN
	driverName         = Dozen
	driverInfo         = Mesa 26.3.1
EOF'
  is_wsl
  eq "$(gpu_list | cut -f1,2,3,4)" "wsl:dxg0	intel	igpu	0"
  has "$(gpu_list | cut -f6)" "Intel(R) Arc(TM) 140V GPU (16GB) (WSL/DXG)"
  eq "$(gpu_backend igpu)" vulkan
  eq "$(gpu_budget igpu 0 16000)" 8000
  # llama.cpp sees the Dozen device name
  local d="$TMP/lwsl"; fake_llama "$d" "  Vulkan0: Microsoft Direct3D12 (Intel(R) Arc(TM) 140V GPU (16GB)) (16384 MiB, 16000 MiB free)"
  eq "$(llama_device "$d" vulkan intel igpu)" Vulkan0
}

t_wsl_vulkan_gpus_parses_devices_and_skips_software() { fake_root arch; mkdir -p "$ENCY_ROOT/dev" "$ENCY_ROOT/proc"
  : >"$ENCY_ROOT/dev/dxg"; printf 'Linux version 6.6.0-microsoft-standard-WSL2\n' >"$ENCY_ROOT/proc/version"
  stub vulkaninfo 'cat <<'"'"'EOF'"'"'
GPU0:
	vendorID           = 0x8086
	deviceType         = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU
	deviceName         = Microsoft Direct3D12 (Intel Arc iGPU)
	driverName         = Dozen
GPU1:
	vendorID           = 0x1002
	deviceType         = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU
	deviceName         = Microsoft Direct3D12 (AMD Radeon RX)
	driverName         = Dozen
GPU2:
	vendorID           = 0x8086
	deviceType         = PHYSICAL_DEVICE_TYPE_CPU
	deviceName         = llvmpipe (LLVM 20)
	driverName         = llvmpipe
EOF'
  eq "$(wsl_vulkan_gpus | wc -l)" 2
  eq "$(wsl_vulkan_gpus | cut -f2,3,4,5)" "$(printf 'wsl:dxg0\tintel\tigpu\t0\nwsl:dxg1\tamd\tamd\t0')"
  has "$(wsl_vulkan_gpus | cut -f7)" "Intel Arc iGPU (WSL/DXG)"
  # _wsl_vulkan_flush rejects Microsoft's basic adapter and software rasterizers
  eq "$(_wsl_vulkan_flush 0x1414 PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU 'Microsoft Basic Render Driver' Dozen 0)" ""
  eq "$(_wsl_vulkan_flush 0x8086 PHYSICAL_DEVICE_TYPE_CPU llvmpipe llvmpipe 0)" ""
}

t_wsl_no_vulkan_falls_back_to_cpu() { fake_root arch; mkdir -p "$ENCY_ROOT/dev" "$ENCY_ROOT/proc"
  : >"$ENCY_ROOT/dev/dxg"; printf 'Linux version 6.6.0-microsoft-standard-WSL2\n' >"$ENCY_ROOT/proc/version"
  hide vulkaninfo; eq "$(gpu_list)" ""
  has "$(hw_report)" "WSL2"; has "$(hw_report)" "no usable GPU found"
}

t_wsl_gpu_packages_use_dozen() { fake_root arch
  eq "$(gpu_packages arch intel)" "vulkan-icd-loader vulkan-intel"
  mkdir -p "$ENCY_ROOT/dev"; : >"$ENCY_ROOT/dev/dxg"
  eq "$(gpu_packages arch intel)" "vulkan-icd-loader vulkan-dzn vulkan-tools"
  eq "$(gpu_packages arch nvidia)" "vulkan-icd-loader vulkan-dzn vulkan-tools"
  eq "$(gpu_packages debian amd)" "libvulkan1 mesa-vulkan-drivers vulkan-tools"
}

t_wsl_nvidia_cuda_seen_without_vulkaninfo() { fake_root arch; mkdir -p "$ENCY_ROOT/dev" "$ENCY_ROOT/proc"
  : >"$ENCY_ROOT/dev/dxg"; printf 'Linux version 6.6.0-microsoft-standard-WSL2\n' >"$ENCY_ROOT/proc/version"
  hide vulkaninfo; fake_smi 01:00.0 4096 8.6 13
  is_wsl; eq "$(gpu_list | cut -f1,2,3,4,5)" "$(printf 'wsl:dxg0\tnvidia\tnvidia\t4096\t8.6')"
  has "$(gpu_list | cut -f6)" "NVIDIA Test GPU (WSL/DXG)"
  eq "$(gpu_backend nvidia 8.6)" cuda13
}
