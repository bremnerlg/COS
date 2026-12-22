# COS on Windows

COS runs natively on Windows 10 and 11 on x64, without WSL. That covers chat with the local models through Pi, the
model server, and the training command's feedback, rules and datasets. The library, voice, the code sandbox and the
desktop tools are Linux only. The installer also pins ARM64 builds; CI does not test them.

## Install

Each release has `cos-<version>-x64.msi`. It installs for the current user, without administrator rights: the
release tree goes to `%LOCALAPPDATA%\Programs\COS`, and the Start menu gets **COS** (a terminal running `cos`) and
**COS Setup** (`install.ps1`). An interactive install runs COS Setup when it ends; a silent one
(`msiexec /i cos-<version>-x64.msi /qn`) leaves that to the person. Uninstalling removes the package's files and
shortcuts; what `install.ps1` installed under the home folder stays.

From a checkout or an unpacked release, in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

`install.ps1` needs no administrator rights and installs for the current user only. It finds Python
`PYTHON_MIN` or newer (`manifests/versions.env`), through the `py` launcher or `python` on PATH. When there is none it
offers to install one with winget. It then runs `lib/cos_setup/windows.py`, which does the rest:

| Step | What it does |
|---|---|
| `files` | copies the cartridges, COS's commands and Pi's settings into place; the person's `settings.json` and `AGENTS.md` are merged into the new ones (`lib/cos_setup/agent.py`, shared with `install.sh`) |
| `python` | the cartridges' environment, `~/.local/share/cartridges/venv`, from `manifests/requirements.txt` (every package pinned by hash) |
| `llama` | llama.cpp's prebuilt Windows build, pinned by sha256 in `manifests/llama-assets-windows.tsv`: CUDA 13 on an NVIDIA driver 580 or newer, CUDA 12 on older drivers, Vulkan when `vulkan-1.dll` is installed, else the CPU build. A build that does not run falls back to the next one. On Vulkan the installer asks llama.cpp for its GPUs and picks a card before graphics built into the CPU; built-in graphics may use half of the RAM, leaving at least 4 GB to the system |
| `node_pi` | COS's own Node (pinned by `NODE_SHA256_WIN_*`) and Pi from `manifests/pi/package-lock.json` |
| `git_bash` | Git Bash for Pi's `bash` tool: found where Pi looks (Program Files, PATH) or in a per-user Git for Windows (`%LOCALAPPDATA%\Programs\Git`, which Pi is pointed at with `shellPath` in COS's Pi settings); when there is none, Git for Windows is installed for the user with winget (asked first, unless `-Yes`) |
| `models` | each slot's model (by default the core slot's Qwen3.5-4B) and its llama-server profile, rendered from the same templates and rules as on Linux; Pi's `/model` picker lists the slots that have one |
| `env` | `~/.config/cos/env`: `LLAMA_DIR`, `LLAMA_DEVICE` (the Vulkan GPU), `COS_NODE`, `COS_AGENT_DIR`, `COS_TIER` (`gpu`, `igpu` or `cpu`). `cos` passes them on to Pi |
| `launchers` | `cos.exe`, `qwen-server.exe`, `cos-job.exe` and `cos-train.exe` in `~/.local/bin`, made the way pip makes its own commands (distlib's launcher from pip with a zipped `__main__.py`): each runs the script of the same name beside it, and `cos-train.exe` runs the training cartridge's CLI |
| `path` | adds `~/.local/bin` to the user's PATH |

Options: `-Backend cpu|vulkan|cuda12|cuda13`, `-Model SLOT=ID,...` (IDs from `manifests/models.tsv`, or
`SLOT=skip`), `-Skip STEP,...`, `-DryRun`, and `-Yes` to answer every question. The choices are saved in
`~/.config/cos/windows-install.json` and reused when the installer runs again, which is also how COS is updated.

Files go where the Linux installer puts them, under the user's home folder (`%USERPROFILE%`): `~/.local/share`,
`~/.local/opt`, `~/.local/bin`, `~/.config/cos` and `~/.local/state`.

## What runs on Windows

| Part | Windows |
|---|---|
| `cos` (Pi with COS's settings) | yes |
| Pi's `bash` tool | yes, through Git Bash |
| The Ctrl+L model switch and `/train`, which the extensions start by path (`~/.local/bin/qwen-server`, `cos-train`) | yes: Windows finds the `.exe` of an extensionless path |
| `qwen-server` (start, switch, stop, status, profiles, idle, log) | yes |
| `cos-train`: feedback, rules, datasets, jobs and deployments | yes (its test suite runs on Windows) |
| `cos-train`: the trainer's environment (uv, PyTorch, Unsloth) and LoRA training | not tested on Windows |
| `cos-job` (background research) | installed; its notes go to the library, which is Linux only |
| The library (`lookup`, `books-index`, Kiwix) | Linux only |
| Voice (`cos-voice`) | Linux only |
| The code sandbox (bubblewrap) | Linux only: Pi's tools that run code fail closed |
| The desktop tools and panel (Hyprland, Omarchy) | Linux only |

## How the code is shared

`cartridges/lib/cosplat.py` is the platform layer: file locks (`flock` or `msvcrt`), detached processes, process
lookup and termination, free memory, the private runtime folder, local IPC (Unix sockets or named pipes),
notifications (`notify-send` or a toast), and the paths and settings every command reads. The Python commands
(`cos`, `qwen-server`, `cos-job`) and the training code use it instead of Linux-only calls. Windows has no `#!`
line, so each command has an `.exe` beside its script: people, Node (the extensions) and `cosplat.script_argv` all
start that, and `script_argv` falls back to running the script through Python where there is none.

Text files are checked out with LF line endings on Windows too (`.gitattributes`). The manifests, profiles and chat
templates are read line by line, and a CRLF checkout would leave a `\r` on every value.

## Tests

The `windows` job in `.github/workflows/ci.yml` runs on `windows-latest`. It runs the platform layer, installer
(`lib/cos_setup/tests`) and training suites, installs with `install.ps1` (the CPU build and the 2B model), and asks
the model a question through `qwen-server` and `cos`. It also checks that the commands are `.exe` programs, that Node
starts `~/.local/bin/qwen-server` by that extensionless path, and that Pi has a bash. It then runs the extensions'
tests (`tests/windows/extensions.ps1`) under COS's Node, reporting failures without failing the job: the cartridges,
desktop, training and voice test files load modules by absolute path, set `HOME` alone, or fake commands with shell
scripts, none of which work on Windows. The `msi` job builds the package from
`packaging/windows/cos.wxs` with WiX 5, installs it silently, checks its files and shortcuts, runs the installed
`install.ps1 -DryRun`, and uninstalls it. On Linux, `lib/cos_setup/tests` also checks that the Windows
installer's profiles match `lib/catalog.sh`'s for every model in the catalogue.
