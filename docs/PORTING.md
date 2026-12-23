# Portability notes

| Area | Status | Notes |
|---|---|---|
| Distros | Debian, Ubuntu, Fedora, Rocky, Arch, openSUSE and Alpine run the suite and a dry-run install in `tests/containers.sh` | `os_family` reads `/etc/os-release` ID and ID_LIKE. Unknown distros skip the package step with a message. RHEL-likes do not package libzim, so they install without the lookup tools and say so. Alpine (musl) builds llama.cpp from source |
| Shell | bash ≥ 4.2; `install.sh` re-executes itself under bash | Uses no jq. Needs awk, sed, grep, tar, df, curl or wget, and Python 3.12+ (the installer's JSON/config merges and the trainer's own venv) |
| GPU | NVIDIA: prebuilt CUDA 13 or 12 (driver only, no toolkit); CUDA from source with nvcc for older drivers; else Vulkan. Built-in graphics, Intel Arc, AMD: Vulkan. None: CPU | Devices come from sysfs; `llama-server --list-devices` confirms the chosen one after install, with fallback CUDA, then Vulkan, then CPU. Prebuilt builds are pinned by sha256 in `manifests/llama-assets.tsv` (x86_64; arm64 CPU, Vulkan and CUDA 13) |
| Arch | x86_64 and aarch64 for Node; llama.cpp from source elsewhere | lookup's Makefile uses `-march=native`, so it is built on the target |
| Sandbox | bubblewrap on Linux; an AppContainer in a job object on Windows ([WINDOWS.md](WINDOWS.md#the-code-sandbox)) | Without a working sandbox, the Pi tools that run code fail closed |
| Models | Every row in `manifests/models.tsv` is pinned by sha256 | The installer checks each downloaded model file against its manifest hash |
| Kiwix | Newest dump picked from download.kiwix.org listings | Old dumps disappear, so installs are "same sources", not byte-identical |
| Windows | Native, with `install.ps1` (see [WINDOWS.md](WINDOWS.md)) | Everything but the desktop tools and the Developer tools; training adapters is not tested there |
| Personal data | Never in the repo | auth.json, sessions, casebooks, eval runs, books and books-text are git-ignored |

## Not installed by the wizard
- GPU drivers (see [INSTALL.md](INSTALL.md#gpu-drivers)); the prebuilt CUDA builds need the driver only.
- Optional software is only installed when chosen: Developer tools adds ESP-IDF/QEMU (EIM) and ngspice for the
  embedded-C and electronics tools, and voice adds whisper.cpp and the voice packages.
