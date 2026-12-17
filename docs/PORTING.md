# Portability notes

| Area | Status | Notes |
|---|---|---|
| Distros | Debian, Ubuntu, Fedora, Rocky, Arch, openSUSE and Alpine run the suite and a dry-run install in `tests/containers.sh` | `os_family` reads `/etc/os-release` ID and ID_LIKE. Unknown distros skip the package step with a message. RHEL-likes do not package libzim, so they install without the lookup tools and say so. Alpine (musl) builds llama.cpp from source |
| Shell | bash ≥ 4.2; `install.sh` re-executes itself under bash | Uses no jq or Python. Needs only awk, sed, grep, tar, df, and curl or wget |
| GPU | NVIDIA: prebuilt CUDA 13 or 12 (driver only, no toolkit); CUDA from source with nvcc for older drivers; else Vulkan. Built-in graphics, Intel Arc, AMD: Vulkan. None: CPU | Devices come from sysfs; `llama-server --list-devices` confirms the chosen one after install, with fallback CUDA, then Vulkan, then CPU. Prebuilt builds are pinned by sha256 in `manifests/llama-assets.tsv` (x86_64; arm64 CPU, Vulkan and CUDA 13) |
| Windows (WSL2) | Runs the Linux installer inside WSL2; GPU over `/dev/dxg` + Vulkan (Mesa Dozen), voice over WSLg PulseAudio; see [INSTALL.md](INSTALL.md#windows-with-wsl2) | `is_wsl` detects WSL; `gpu_list` falls back to `vulkaninfo` / `nvidia-smi` when PCI shows only Microsoft's virtual adapters; `cos-voice` routes sox through `/mnt/wslg/PulseServer` |
| Arch | x86_64 and aarch64 for Node; llama.cpp from source elsewhere | lookup's Makefile uses `-march=native`, so it is built on the target |
| Sandbox | bubblewrap (Linux only) | Without bwrap, the Pi tools that run code fail closed |
| Models | 4B tier is pinned by sha256 | 9B/27B/35B-A3B are not pinned (`-` in `manifests/models.tsv`), so their downloads are not checked. The original uabl model was converted locally and needs `--seed` |
| Kiwix | Newest dump picked from download.kiwix.org listings | Old dumps disappear, so installs are "same sources", not byte-identical |
| Personal data | Never in the repo | auth.json, sessions, casebooks, eval runs, books and books-text are git-ignored |

## Not installed by the wizard
- ESP-IDF/QEMU toolchains (EIM) and ngspice, which the embedded-C and electronics tools use.
- GPU drivers (see [INSTALL.md](INSTALL.md#gpu-drivers)).
