# shellcheck shell=bash
# sys: distro, package manager and hardware probes. ENCY_ROOT lets the tests fake /etc and /proc.
ENCY_ROOT=${ENCY_ROOT:-}

os_id() { ( . "$ENCY_ROOT/etc/os-release" 2>/dev/null; printf '%s %s\n' "${ID:-unknown}" "${ID_LIKE:-}" ); }

# os_family: debian | fedora | arch | suse | alpine | unknown
os_family() {
  local ids; ids=" $(os_id) "
  case "$ids" in
    *" debian "*|*" ubuntu "*) echo debian ;;
    *" fedora "*|*" rhel "*|*" centos "*|*" rocky "*|*" almalinux "*) echo fedora ;;
    *" arch "*|*" manjaro "*|*" endeavouros "*) echo arch ;;
    *" suse "*|*" opensuse"*) echo suse ;;
    *" alpine "*) echo alpine ;;
    *) echo unknown ;;
  esac
}

# pkg_cmd FAMILY: the install command prefix for that family
pkg_cmd() {
  case "$1" in
    debian) echo "apt-get install -y" ;; fedora) echo "dnf install -y" ;; arch) echo "pacman -S --needed --noconfirm" ;;
    suse) echo "zypper install -y" ;; alpine) echo "apk add" ;; *) return 1 ;;
  esac
}

# pkg_prepare FAMILY: make every listed package installable: refresh apt's lists; on RHEL, Rocky, AlmaLinux and
# CentOS Stream, enable EPEL and CRB (libzim, xapian-core and sox live there). Run as root, or with sudo as the prefix.
pkg_prepare() {
  local sudo=${2:-}
  case "$1" in
    debian) run $sudo apt-get update ;;
    fedora) case "$(os_id | awk '{ print $1 }')" in              # ID, not ID_LIKE: Rocky is "like" fedora
              fedora) ;;
              rhel)   # RHEL ships neither epel-release nor a "crb" repo id
                local major; major=$( . "$ENCY_ROOT/etc/os-release" 2>/dev/null; echo "${VERSION_ID%%.*}" )
                run $sudo dnf install -y "https://dl.fedoraproject.org/pub/epel/epel-release-latest-$major.noarch.rpm" || return 1
                run $sudo subscription-manager repos --enable "codeready-builder-for-rhel-$major-$(arch)-rpms" ;;
              *) run $sudo dnf install -y epel-release dnf-plugins-core || return 1
                 run $sudo dnf config-manager --set-enabled crb ;;
            esac ;;
  esac
}

# pkg_list FAMILY [MANIFEST]: packages for that family from manifests/packages.tsv (or MANIFEST, e.g. voice-packages.tsv).
# On RHEL, Rocky, AlmaLinux and CentOS Stream an "el" row wins when the manifest has one: they lack some packages.
pkg_list() {
  local m="$ENCY_REPO/manifests/${2:-packages.tsv}" key=$1
  case "$1 $(os_id | awk '{ print $1 }')" in
    "fedora rhel"|"fedora rocky"|"fedora almalinux"|"fedora centos") grep -q '^el	' "$m" && key=el ;;
  esac
  awk -F'\t' -v f="$key" '$1 == f { print $2 }' "$m"
}

# pkg_missing FAMILY PKG...: the packages that are not installed, one per line (all of them for an unknown family)
pkg_missing() {
  local fam=$1 p; shift
  case "$fam" in
    arch) pacman -T "$@" 2>/dev/null || true ;;
    debian) for p; do dpkg-query -W -f='${Status}\n' "$p" 2>/dev/null | grep -q 'ok installed' || echo "$p"; done ;;
    fedora|suse) for p; do rpm -q --whatprovides "$p" >/dev/null 2>&1 || echo "$p"; done ;;
    alpine) for p; do apk info -e "$p" >/dev/null 2>&1 || echo "$p"; done ;;
    *) printf '%s\n' "$@" ;;
  esac
}

# pkg_ensure WHAT PKG...: install the packages that are missing, with sudo unless run as root; WHAT is what needs them.
# Nothing runs, and sudo asks for nothing, when they are all installed.
pkg_ensure() {
  local what=$1 fam cmd su=sudo missing; shift
  fam=$(os_family)
  missing=$(pkg_missing "$fam" "$@" | paste -sd' ' -)
  [ -n "$missing" ] || return 0
  cmd=$(pkg_cmd "$fam") || die "unknown distro: install $missing by hand ($what needs them), then re-run the installer"
  [ "${ENCY_UID:-$(id -u)}" != 0 ] || su=
  if [ -n "$su" ] && [ "${ENCY_DRY_RUN:-0}" != 1 ] && [ ! -t 0 ] && ! sudo -n true 2>/dev/null; then
    die "$what needs $missing: run the installer in a terminal so sudo can ask for your password"
  fi
  log "installing $missing for $what"
  pkg_prepare "$fam" $su || return 1
  # shellcheck disable=SC2086
  run $su $cmd $missing
}

ram_mib()  { awk '/^MemTotal:/ { print int($2 / 1024) }' "$ENCY_ROOT/proc/meminfo" 2>/dev/null || echo 0; }
cpu_flag() { grep -qw "$1" "$ENCY_ROOT/proc/cpuinfo" 2>/dev/null; }
arch()     { uname -m; }
cpu_cores() { local n; n=$(grep -c '^processor' "$ENCY_ROOT/proc/cpuinfo" 2>/dev/null) || n=""; echo "${n:-$(nproc 2>/dev/null || echo 1)}"; }

# disk_free_mib DIR: free space where DIR is (or would be) created
disk_free_mib() {
  local d=$1
  while [ ! -d "$d" ]; do d=$(dirname "$d"); done
  df -Pm "$d" | awk 'NR == 2 { print $4 }'
}

is_musl() { ls "$ENCY_ROOT"/lib/ld-musl-* >/dev/null 2>&1; }   # Alpine: prebuilt glibc programs cannot run

# is_wsl: running under WSL/WSLg (GPU paravirtualization exposes /dev/dxg and a Microsoft kernel)
is_wsl() {
  [ -e "$ENCY_ROOT/dev/dxg" ] && return 0
  grep -qiE 'microsoft|wsl' "$ENCY_ROOT/proc/version" 2>/dev/null
}

# _wsl_vulkan_flush VENDOR DEVTYPE NAME DRIVER INDEX: emit one gpu_list row for a parsed Vulkan device (internal)
_wsl_vulkan_flush() {
  local vendor=$1 devtype=$2 name=$3 driver=$4 n=$5 ven kind vram cc rank line
  [ -n "$name" ] && [ -n "$vendor" ] || return 1
  case "$devtype" in PHYSICAL_DEVICE_TYPE_CPU) return 1 ;; esac
  case "$name" in *llvmpipe*|*lavapipe*|*SwiftShader*|*"Software Rasterizer"*) return 1 ;; esac
  case "$vendor" in
    0x8086) ven=intel; [ "$devtype" = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU ] && kind=igpu || kind=arc ;;
    0x1002) ven=amd;   [ "$devtype" = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU ] && kind=igpu || kind=amd ;;
    0x10de) ven=nvidia; kind=nvidia ;;
    *) return 1 ;;
  esac
  vram=0; cc=-
  if [ "$kind" = nvidia ]; then
    # prefer real NVIDIA driver info when present (native/WSL CUDA path)
    line=$(nvidia_info 2>/dev/null | head -n1)
    if [ -n "$line" ]; then IFS=$'\t' read -r _ vram cc _ <<<"$line"; fi
  fi
  # integrated/shared GPUs budget from system RAM, not a PCI BAR
  [ "$kind" = igpu ] && vram=0
  case "$name" in
    "Microsoft Direct3D12 ("*")") name=${name#Microsoft Direct3D12 (}; name=${name%)} ;;
  esac
  case "$name" in *WSL*|*DXG*) ;; *) name="$name (WSL/DXG)" ;; esac
  case "$kind" in nvidia) rank=$([ "$cc" != - ] && echo 0 || echo 4) ;; igpu) rank=1 ;; arc) rank=2 ;; *) rank=3 ;; esac
  printf '%d %07d %d\t%s\t%s\t%s\t%s\t%s\t%s\n' "$([ "$rank" = 0 ] && echo 0 || echo 1)" $((9999999 - vram)) "$rank" \
    "wsl:dxg$n" "$ven" "$kind" "$vram" "$cc" "${name:-$ven graphics ($kind)}"
}

# wsl_vulkan_gpus: GPUs exposed to WSL via Vulkan (DXG/Dozen paravirtualization) or the NVIDIA WSL driver.
# Fallback when the native PCI scan finds none.
wsl_vulkan_gpus() {
  is_wsl || return 0
  local line vendor="" devtype="" name="" driver="" n=0 out bus vram cc gname rank
  if have vulkaninfo; then
    out=$(vulkaninfo --summary 2>/dev/null) || out=""
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        GPU[0-9]*:*)
          if [ -n "$vendor$name" ] && _wsl_vulkan_flush "$vendor" "$devtype" "$name" "$driver" "$n"; then n=$((n + 1)); fi
          vendor=""; devtype=""; name=""; driver="" ;;
        *vendorID*=*) vendor=${line#*=}; vendor=$(printf '%s' "$vendor" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | tr 'A-F' 'a-f') ;;
        *deviceType*=*) devtype=${line#*=}; devtype=$(printf '%s' "$devtype" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//') ;;
        *deviceName*=*) name=${line#*=}; name=$(printf '%s' "$name" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//') ;;
        *driverName*=*) driver=${line#*=}; driver=$(printf '%s' "$driver" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//') ;;
      esac
    done <<EOF
$out
EOF
    if [ -n "$vendor$name" ] && _wsl_vulkan_flush "$vendor" "$devtype" "$name" "$driver" "$n"; then n=$((n + 1)); fi
  fi
  # WSL's NVIDIA driver exposes nvidia-smi/CUDA even without vulkaninfo; list those GPUs directly.
  if [ "$n" -eq 0 ]; then
    while IFS=$'\t' read -r bus vram cc gname; do
      [ -n "$bus" ] || continue
      rank=$([ "$cc" != - ] && echo 0 || echo 4)
      printf '%d %07d %d\t%s\t%s\t%s\t%s\t%s\t%s\n' "$([ "$rank" = 0 ] && echo 0 || echo 1)" $((9999999 - vram)) "$rank" \
        "wsl:dxg$n" nvidia nvidia "$vram" "$cc" "${gname:-NVIDIA graphics (nvidia)} (WSL/DXG)"
      n=$((n + 1))
    done <<<"$(nvidia_info 2>/dev/null)"
  fi
  return 0
}

# Graphics devices are read from sysfs ($ENCY_ROOT/sys/bus/pci/devices), so the tests can fake any mix of cards.

# nvidia_info: "bus<TAB>vram_mib<TAB>compute_capability<TAB>name" for each GPU the NVIDIA driver runs (bus as 01:00.0)
nvidia_info() {
  have nvidia-smi || return 0
  nvidia-smi --query-gpu=pci.bus_id,memory.total,compute_cap,name --format=csv,noheader,nounits 2>/dev/null \
    | awk -F', *' 'NF >= 4 { b = tolower($1); sub(/^[0-9a-f]+:/, "", b); printf "%s\t%d\t%s\t%s\n", b, $2, $3, $4 }'
}

# nvidia_cuda_major: newest CUDA major version the NVIDIA driver supports (empty without the driver)
nvidia_cuda_major() { nvidia-smi 2>/dev/null | grep -oE 'CUDA (UMD )?Version: *[0-9]+' | grep -oE '[0-9]+$' | head -n1 || true; }

# pci_bar_mib DEVDIR: the largest memory window of a PCI device; on a card with resizable BAR this is its VRAM
pci_bar_mib() {
  local a b _ m=0
  [ -f "$1/resource" ] || { echo 0; return; }
  while read -r a b _; do
    [ $((b)) -gt 0 ] || continue
    [ $((b - a + 1)) -gt "$m" ] && m=$((b - a + 1))
  done <"$1/resource"
  echo $((m / 1048576))
}

# pci_name ADDR: the device name lspci gives, without the bus address and class
pci_name() { have lspci || return 0; lspci -s "$1" 2>/dev/null | sed -E 's/^[^ ]+ [^:]+: //; s/ \(rev [0-9a-f]+\)$//' | head -n1 || true; }

# gpu_list: one line per graphics device, best first: "addr<TAB>vendor<TAB>kind<TAB>vram_mib<TAB>cc<TAB>name"
#   vendor nvidia | intel | amd; kind nvidia | igpu (built into the CPU, shares RAM) | arc | amd
#   vram_mib is dedicated memory (0 = shares RAM, or unknown); cc is the CUDA compute capability ("-" = none)
#   order: NVIDIA with its driver first, then most VRAM, then integrated, Arc, AMD
#   On WSL2 (GPU paravirtualization /dev/dxg) native PCI shows Microsoft adapters (0x1414), not the real GPU;
#   fall back to the Vulkan device exposed by Dozen/DXG when the PCI scan finds no supported GPU.
gpu_list() {
  local d addr bus ven kind vram cc name nv line rank out
  nv=$(nvidia_info)
  out=$(for d in "$ENCY_ROOT"/sys/bus/pci/devices/*; do
    [ -f "$d/class" ] || continue
    case "$(cat "$d/class")" in 0x03*) ;; *) continue ;; esac
    addr=$(basename "$d"); bus=${addr#*:}; vram=0; cc=-; name=""
    case "$(cat "$d/vendor" 2>/dev/null)" in
      0x10de) ven=nvidia; kind=nvidia
              line=$(awk -F'\t' -v b="$bus" '$1 == b' <<<"$nv")
              [ -z "$line" ] || IFS=$'\t' read -r _ vram cc name <<<"$line" ;;
      0x8086) ven=intel; kind=igpu
              if [ "${bus%%:*}" != 00 ]; then kind=arc; vram=$(pci_bar_mib "$d"); [ "$vram" -ge 1024 ] || vram=0; fi ;;
      0x1002) ven=amd; kind=amd
              if [ -f "$d/mem_info_vram_total" ]; then
                vram=$(awk '{ print int($1 / 1048576) }' "$d/mem_info_vram_total")
                [ "$vram" -ge 2048 ] || { kind=igpu; vram=0; }          # an APU's small carve-out: shares RAM
              else
                name=$(pci_name "$addr")
                case "$name" in *Phoenix*|*Rembrandt*|*Renoir*|*Cezanne*|*Lucienne*|*Barcelo*|*Raphael*|*Strix*|*Krackan*|*"Hawk Point"*|*"Van Gogh"*|*Mendocino*|*Picasso*|*Raven*|*Granite*)
                  kind=igpu ;;
                esac
              fi ;;
      *) continue ;;
    esac
    [ -n "$name" ] || name=$(pci_name "$addr")
    case "$kind" in nvidia) rank=$([ "$cc" != - ] && echo 0 || echo 4) ;; igpu) rank=1 ;; arc) rank=2 ;; *) rank=3 ;; esac
    printf '%d %07d %d\t%s\t%s\t%s\t%s\t%s\t%s\n' "$([ "$rank" = 0 ] && echo 0 || echo 1)" $((9999999 - vram)) "$rank" \
      "$addr" "$ven" "$kind" "$vram" "$cc" "${name:-$(case "$ven" in nvidia) echo NVIDIA ;; intel) echo Intel ;; *) echo AMD ;; esac) graphics ($kind)}"
  done | LC_ALL=C sort | cut -f2-)
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
  else
    wsl_vulkan_gpus | LC_ALL=C sort | cut -f2-
  fi
}

# gpu_budget KIND VRAM_MIB RAM_MIB: memory a model may use on that device. An integrated GPU shares RAM, so it gets
# half of it (and leaves at least 4 GB to the system); a card gets its VRAM.
gpu_budget() {
  if [ "$1" = igpu ]; then awk -v r="$3" 'BEGIN { b = int(r / 2); if (r - 4096 < b) b = r - 4096; print (b > 0 ? b : 0) }'
  else echo "${2:-0}"; fi
}
