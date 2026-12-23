# COS on Windows

COS runs natively on Windows 10 and 11 on x64, without WSL: chat with the local models through Pi, the library
(Wikipedia, Stack Exchange and your books), the sandbox for code the models write, voice, and the training command's
feedback, rules and datasets. The desktop tools are for Hyprland and stay Linux only. The installer also pins ARM64
builds of llama.cpp and Node; CI does not test them, and the library's search tools are built for x64 only.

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
offers to install one with winget. It then runs `lib/cos_setup/windows.py`. In a console that asks for each assistant's
model, the data folder, the Kiwix archives, the books folder, whether to build the indexes at once, and voice; a later
run shows the saved choices and asks only when they should change. These are the steps:

| Step | What it does |
|---|---|
| `files` | copies the cartridges, COS's commands and Pi's settings into place; the person's `settings.json` and `AGENTS.md` are merged into the new ones (`lib/cos_setup/agent.py`, shared with `install.sh`) |
| `python` | the cartridges' environment, `~/.local/share/cartridges/venv`, from `manifests/requirements.txt` (every package pinned by hash) |
| `llama` | llama.cpp's prebuilt Windows build, pinned by sha256 in `manifests/llama-assets-windows.tsv`: CUDA 13 on an NVIDIA driver 580 or newer, CUDA 12 on older drivers, Vulkan when `vulkan-1.dll` is installed, else the CPU build. A build that does not run falls back to the next one. On Vulkan the installer asks llama.cpp for its GPUs and picks a card before graphics built into the CPU; built-in graphics may use half of the RAM, leaving at least 4 GB to the system |
| `node_pi` | COS's own Node (pinned by `NODE_SHA256_WIN_*`) and Pi from `manifests/pi/package-lock.json` |
| `git_bash` | Git Bash for Pi's `bash` tool: found where Pi looks (Program Files, PATH) or in a per-user Git for Windows (`%LOCALAPPDATA%\Programs\Git`, which Pi is pointed at with `shellPath` in COS's Pi settings); when there is none, Git for Windows is installed for the user with winget (asked first, unless `-Yes`) |
| `models` | each slot's model (by default the core slot's Qwen3.5-4B) and its llama-server profile, rendered from the same templates and rules as on Linux; Pi's `/model` picker lists the slots that have one |
| `search_tools` | poppler's `pdftotext` for PDF books, and with books or archives the library's compiled tools (see [Search tools](#search-tools)) and its embedding and reranking models |
| `sandbox` | the sandbox's own copy of Python, then a test that code in it reaches neither the network nor the user's files. Until that test passes, the tools that run code refuse to |
| `voice` | with voice: whisper.cpp, espeak-ng and sox, unpacked into `~/.local/opt`, and the speech models. Without: the voice extension and `cos-voice` are removed |
| `env` | `~/.config/cos/env`: `LLAMA_DIR`, `LLAMA_DEVICE` (the Vulkan GPU), `COS_NODE`, `COS_AGENT_DIR`, `COS_TIER` (`gpu`, `igpu` or `cpu`), the library's folders (`LOOKUP_BOOKS`, `LOOKUP_ZIMS`, `LOOKUP_INDEX`, `LOOKUP_NOTEBOOK`), `POPPLER_DIR` and the `VOICE_*` settings. `cos` passes them on to Pi |
| `launchers` | an `.exe` for each command in `~/.local/bin` (`cos`, `qwen-server`, `cos-doctor`, `cos-index`, ...) and for the cartridges' tools, made the way pip makes its own commands (distlib's launcher from pip with a zipped `__main__.py`): each runs the script of the same name beside it |
| `path` | adds `~/.local/bin` to the user's PATH |
| `archives` | the chosen Kiwix archives, from the fastest mirror, each checked against the sha256 Kiwix publishes. An interrupted download continues where it stopped; 10 GB of the disk always stay free |
| `index` | with `-Index`: the books' and the archives' indexes. `cos-index` builds the missing ones later and continues an interrupted build |

| Option | Meaning |
|---|---|
| `-Yes` | no questions: the options below, else the saved choices, else the defaults |
| `-Model SLOT=ID,...` | the assistants' models: slots `core`, `fast`, `abl` and `uabl`, IDs from `manifests/models.tsv`, or `SLOT=skip` |
| `-Backend cpu\|vulkan\|cuda12\|cuda13` | the llama.cpp build |
| `-Data DIR` | the folder for archives, indexes and COS's notebook (`~/cos-data`) |
| `-Archives KEY,...` | Kiwix archives by their keys in `manifests/kiwix.tsv`, such as `wpn` (Wikipedia without pictures) or `so` (Stack Overflow) |
| `-Books DIR` | a folder of books. They are read where they are and never changed |
| `-Index` | build the search indexes in this run |
| `-Voice` | dictation and spoken replies; `-Voice:$false` removes them |
| `-LookupTools DIR` | the library's compiled tools from a folder where they were built |
| `-Skip STEP,...`, `-DryRun` | leave steps out; show the steps without installing |

The choices are saved in `~/.config/cos/windows-install.json` and reused when the installer runs again, which is also how
COS is updated. During downloads and index builds a computer that is not on battery power does not go to sleep by
itself; its screen still turns off. An installer run that is interrupted while it unpacks llama.cpp or Node unpacks it
again in full next time.

Files go where the Linux installer puts them, under the user's home folder (`%USERPROFILE%`): `~/.local/share`,
`~/.local/opt`, `~/.local/bin`, `~/.config/cos` and `~/.local/state`. The notes COS saves go to `COS notebook` in the data
folder, so nothing is written into the books folder.

### Search tools

`lkbuild`, `lkbooks`, `lkdump` and `lookupd` are C++ programs that Linux compiles during the install. For Windows
`manifests/lookup-tools-windows.tsv` pins a compiled build by sha256; without a row for the computer's architecture the
library stays off, unless the tools are built here. That takes Visual Studio 2022 or its Build Tools with C++ and CMake,
and a clone of vcpkg in a folder whose path has no space:

```powershell
git clone https://github.com/microsoft/vcpkg C:\vcpkg; C:\vcpkg\bootstrap-vcpkg.bat
cmake -B C:\cos-lookup -S cartridges\lookup\src -A x64 `
  -DCMAKE_TOOLCHAIN_FILE=C:/vcpkg/scripts/buildsystems/vcpkg.cmake `
  -DVCPKG_TARGET_TRIPLET=x64-windows-static-release -DVCPKG_HOST_TRIPLET=x64-windows-static-release
cmake --build C:\cos-lookup --config Release
.\install.ps1 -LookupTools C:\cos-lookup\Release
```

`cartridges/lookup/src/vcpkg.json` fixes the libraries' versions. The programs need a processor with AVX2 and no DLLs of
their own. The index files are the same as those built on Linux.

## What runs on Windows

| Part | Windows |
|---|---|
| `cos` (Pi with COS's settings) | yes |
| Pi's `bash` tool | yes, through Git Bash |
| The Ctrl+L model switch and `/train`, which the extensions start by path (`~/.local/bin/qwen-server`, `cos-train`) | yes: Windows finds the `.exe` of an extensionless path |
| `qwen-server` (start, switch, stop, status, profiles, idle, log) | yes |
| `cos-train`: feedback, rules, datasets, jobs and deployments | yes (its test suite runs on Windows) |
| `cos-train`: the trainer's environment (uv, PyTorch, Unsloth) and LoRA training | not tested on Windows |
| `cos-job` (background research) | yes; its notes go to the library's notebook |
| `cos-doctor`, `cos-tour`, `cos-chat` | yes |
| The library (`lookup`, `cos-index`, `books-index`, `book-search`, `kb`) | yes. `cos-index add` refreshes folders every hour through a scheduled task, "COS index" |
| The code sandbox (`pyrun`, `crun`, `verify`, `mcheck`, `vote`, `ccheck`) | yes: see [The code sandbox](#the-code-sandbox). C is compiled by Visual C++ when it is installed |
| Voice (`cos-voice`) | yes: see [Voice](#voice) |
| Checks of assembly and ESP32 code, circuit simulation (Developer tools) | Linux only |
| The desktop tools and panel (Hyprland, Omarchy) | Linux only |

## The code sandbox

On Linux bubblewrap runs the code a model writes; on Windows `cartridges/lib/winbox.py` does, with what Windows itself has:
- Every run is an AppContainer of its own with no network capability, so it reaches neither the network nor services on
  this computer.
- In the program's token the user's identity counts only for refusals. A file or registry key that is open to the user
  alone stays closed to the program; it can use its work folder, the sandbox's own Python, and what Windows opens to
  every app (Windows and Program Files).
- A job object limits memory and the number of processes, keeps the program from reading the clipboard or putting
  anything on it (Windows still lets it empty the clipboard) and off other programs' windows, and ends everything the
  run started when it is over.

A run that cannot be set up this way starts nothing. `cartridges/lib/tests/test_sandbox.py` runs the same checks against
both sandboxes.

## Voice

`cartridges/lib/winvoice.py` is `cos-voice` on Windows. It takes the commands and settings of the Linux program
([VOICE.md](VOICE.md)), and Pi's voice extension uses either. It records Windows' default microphone, plays on its default
output, and runs whisper.cpp, espeak-ng and sox on the CPU from `~/.local/opt`. Superwhisper is Linux only.

When dictation hears nothing, check that Settings > Privacy & security > Microphone lets desktop apps use the microphone.
`cos-voice selftest` checks recognition and every voice without a microphone or speakers.

## How the code is shared

`cartridges/lib/cosplat.py` is the platform layer: file locks (`flock` or `msvcrt`), detached processes, process
lookup and termination, free memory, the private runtime folder, local IPC (Unix sockets or named pipes),
notifications (`notify-send` or a toast), and the paths and settings every command reads. The Python commands, the
library and the training code use it instead of Linux-only calls; `cartridges/lookup/src/platform.h` does the same for the
C++ tools. On Windows the library's reranker and embedding servers run from `lookup-server.exe`, a second name of
`llama-server.exe`, so that `qwen-server` does not stop them when it switches models. Windows has no `#!`
line, so each command has an `.exe` beside its script: people, Node (the extensions) and `cosplat.script_argv` all
start that, and `script_argv` falls back to running the script through Python where there is none.

Text files are checked out with LF line endings on Windows too (`.gitattributes`). The manifests, profiles and chat
templates are read line by line, and a CRLF checkout would leave a `\r` on every value.

## Tests

The `windows` job in `.github/workflows/ci.yml` runs on `windows-latest`. It runs the platform layer, sandbox, voice,
installer (`lib/cos_setup/tests`), lookup and training suites, installs with `install.ps1` (the CPU build, the 2B model
and voice), asks the model a question through `qwen-server` and `cos`, and has the voice recognize its own speech
(`tests/windows/smoke.ps1`). It also checks that the commands are `.exe` programs, that Node starts
`~/.local/bin/qwen-server` by that extensionless path, and that Pi has a bash. It then runs the extensions' tests
(`tests/windows/extensions.ps1`) under COS's Node; those of the desktop extension skip themselves on Windows.

The `search-tools` job compiles the library's tools with the vcpkg commit that `vcpkg.json` names, makes a small archive,
and indexes, searches and reads it and a book with them (`cartridges/lookup/tests/test_tools.py`). The `msi` job builds
the package from
`packaging/windows/cos.wxs` with WiX 5, installs it silently, checks its files and shortcuts, runs the installed
`install.ps1 -DryRun`, and uninstalls it. On Linux, `lib/cos_setup/tests` also checks that the Windows
installer's profiles match `lib/catalog.sh`'s for every model in the catalogue.
