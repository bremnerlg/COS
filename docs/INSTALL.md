# Installing COS

```bash
# from a release: download cos-<version>.tar.gz and SHA256SUMS from the releases page, then
sha256sum -c SHA256SUMS
tar -xzf cos-<version>.tar.gz && cd cos-<version>
./install.sh check          # hardware report only
./install.sh                # wizard: hardware, assistants, library, voice, options
./install.sh --yes          # take every default, no questions
./install.sh --dry-run      # print every command instead of running it
./install.sh --config ~/.config/cos/answers.env   # replay saved answers (unattended)
./install.sh --seed /path/to/models   # copy GGUF/ZIM files from a folder instead of downloading
./install.sh --prefix DIR   # program files in DIR/lib/cos and commands in DIR/bin (default ~/.local)
./install.sh --bin-dir DIR  # only the public command symlinks go in DIR (default PREFIX/bin)
./install.sh --no-modify-path   # do not edit shell startup files
./install.sh --version      # print the COS release version
```

`bootstrap.sh` does the download and checksum check for you and then runs the installer:
`curl -fsSL https://github.com/bremnerlg/COS/releases/latest/download/bootstrap.sh | bash`.
A git checkout works too (`git clone <this repo> cos && cd cos && ./install.sh`). The installer itself does not
need the repository to be a git checkout.

## What the wizard asks
The wizard has five steps of whiptail screens. On a terminal without whiptail it first offers to
install it (`whiptail`, `newt` or `libnewt`); answer no to get plain questions instead.

1. **Hardware:** where the model runs. Every graphics device is listed, best first, with its memory and llama.cpp
   build, and "CPU only" is always the last choice. The order is:
   1. an NVIDIA card whose driver is running;
   2. then the device with the most dedicated memory;
   3. then, at equal memory: graphics built into the CPU, Intel Arc, AMD.

   | Device | llama.cpp build | Memory the model may use |
   |---|---|---|
   | NVIDIA, driver for CUDA 13, Turing (RTX 20) or newer | prebuilt CUDA 13 | VRAM |
   | NVIDIA, driver for CUDA 12, Maxwell (GTX 900) or newer | prebuilt CUDA 12 | VRAM |
   | NVIDIA with an older driver | built from source with the CUDA toolkit (`nvcc`), else Vulkan | VRAM |
   | Graphics built into the CPU (Intel, AMD APU) | prebuilt Vulkan | half the RAM, leaving at least 4 GB to the system |
   | Intel Arc, AMD Radeon | prebuilt Vulkan | VRAM; asked for when it cannot be read |
   | CPU only | prebuilt CPU build | RAM |

   The prebuilt CUDA builds bring their own CUDA runtime, so they need only the NVIDIA driver, not the CUDA
   toolkit. On an RTX 3050 Laptop (4 GB) the CUDA 13 build is faster than Vulkan with Qwen3.5-4B (prompt 22 to 41%,
   generation 12 to 18%), but it takes about 150 MiB more VRAM, which on a 4 GB card leaves room for less context
   (`cartridges/bench/SUMMARY.md`).
2. **Assistants:** tick the entries for Pi's `/model` picker: Normal (C3P0), Normal fast (WALL-E), Abliterated (COS)
   and Ultra-abliterated (Skynet). `manifests/models.tsv` offers three models for each, from the weakest hardware to
   the strongest (4B, 9B, 27B), and five for Skynet (2B to 35B-A3B). Each gets its tuned 4B model when that fits the
   GPU (the setup measured on a 4 GB card), else the largest that fits, else the smallest; the checklist shows it
   with its size and fit ("fits GPU", "partial offload, slower", "CPU only, slow"). All four are
   ticked by default. Answering yes to "Choose the exact model for each assistant?" opens a menu of every model that
   can run, for each ticked entry; the larger models are chosen there. The picker lists only the ticked assistants, each with the
   context size of its profile.
3. **Library:**
   1. **Existing Kiwix folder (optional):** a folder that already has ZIM archives (searched two levels deep). Any
      Wikipedia or Stack Exchange archive found there is reused instead of downloaded, and later downloads go into
      the same folder: `DATA_DIR/kiwix` becomes a symlink to it. If the archives sit in subfolders, they are linked
      individually into `DATA_DIR/kiwix` instead, because the lookup index only reads the top level.
   2. **Books (optional):** a folder of PDF, EPUB and Markdown files, then a checklist of the ones to add to the
      `bk` lookup source. The choice is saved next to the answers file as `answers.env.books`, and the files are
      symlinked into `DATA_DIR/{Pdfs,Epubs}` (Markdown at the top level), so the originals stay where they are.
      Paths with spaces are fine. Books are matched by name, so two different files with the same name in one book
      folder cannot both be indexed (the installer warns and keeps one). Books in other formats (HTML, XML, DOCX,
      ODT, RTF, text, DjVu, calibre formats) go anywhere in the data folder: see [Your books](#your-books).
   3. **Data folder** for downloads and search indexes (it can be on another disk).
   4. **Kiwix downloads:** 82 archives (`manifests/kiwix.tsv`): Wikipedia maxi, nopic or mini and its topic
      selections (medicine, physics, chemistry, mathematics, computing, history, geography); Wiktionary, Wikibooks,
      Wikiversity, Wikisource, Wikiquote and Wikivoyage; 49 Stack Exchange sites; and, marked experimental in the
      lookup, DevDocs, LibreTexts and iFixit. The lookup searches whichever are installed. The newest dump is found
      automatically, and anything already in the Kiwix folder is not offered.
      Each download is checked against the sha256 that Kiwix publishes next to it. Wikipedia nopic holds the same
      article text as maxi, which is all the lookup reads, in less than half the space.
4. **Voice:** on or off (off by default; on gives dictation, spoken replies and the wake word, all on from the start),
   then the default voice.
   Superwhisper is offered for dictation when it is installed. See [VOICE.md](VOICE.md).
5. **Options:** build the search indexes now (Wikipedia takes hours, so this is off by default).

The last screen sums up the answers, lists the system packages that are missing, and asks whether to install.

## System packages
The installer installs the distribution packages the answers need, and only the ones that are missing:
- `manifests/packages.tsv`: build tools, Python, and the libzim and Xapian libraries the lookup compiles against.
- `manifests/voice-packages.tsv`, with voice: espeak-ng, sox, and (on Arch) libebur128, which sox needs to load.
- `manifests/gpu-packages.tsv`, with the Vulkan build: the Vulkan loader and Mesa driver.

It uses sudo, which asks for your password once, so run it in a terminal. When everything is installed already, it
runs no sudo at all. As root it calls the package manager directly. On a distribution it does not know, it warns
and goes on; install the packages from those lists yourself.

RHEL, Rocky, AlmaLinux and CentOS Stream do not package libzim, even in EPEL (`packages.tsv` gives them their own
`el` row without it). There the install finishes without the lookup tools and says so; installing libzim 9 from
https://github.com/openzim/libzim and re-running the installer adds them.

Books are only linked, never copied or modified; a book that disappears simply drops out of the next index build.

## GPU drivers
The installer never installs a GPU driver, because the driver has to match the kernel and the distro installs it.
- **NVIDIA:** the proprietary driver (`nvidia-smi` must work). Without it, the card is listed as "no NVIDIA driver"
  and gets Vulkan.
- **Intel and AMD:** the Mesa Vulkan driver, which `manifests/gpu-packages.tsv` installs with the system packages.

After installing llama.cpp, the `llama` step runs `llama-server --list-devices` and checks that the chosen GPU is
there. If the build cannot run, it tries the next build and says so in the log:
- a prebuilt build with missing libraries is built from source;
- CUDA falls back to Vulkan, and Vulkan to the CPU.

The build that was installed and its device name (such as `CUDA0` or `Vulkan1`) go into
`~/.config/cos/env` as `LLAMA_DIR` and `LLAMA_DEVICE`, and `qwen-server` passes the device to
llama-server. A laptop with both built-in graphics and a card therefore runs on the one that was chosen.

The prebuilt builds are pinned by sha256 in `manifests/llama-assets.tsv` for `LLAMA_TAG` in
`manifests/versions.env`. On Alpine (musl), and on machines with no prebuilt build, llama.cpp is built from source.

## Windows with WSL2
COS runs on Windows through WSL2 using the same Linux installer. In PowerShell (as administrator), install WSL2 and a
supported distribution (for example `wsl --install -d Ubuntu`, or install Arch Linux from the Store). Open that
distribution's terminal, clone COS inside the Linux home folder (files under `/mnt/c` are slow and do not keep Linux
permissions), and run `./install.sh` as on Linux:

```bash
git clone https://github.com/bremnerlg/COS.git
cd COS
./install.sh check
./install.sh
```

WSL2 exposes the Windows GPU through Microsoft's GPU paravirtualization (`/dev/dxg`) and Mesa's Dozen Vulkan driver
(`Microsoft Direct3D12 (...)`). Before the first install, install `vulkan-tools` (which provides `vulkaninfo`) and a
Dozen-capable Vulkan ICD so the wizard can list the GPU:
- Arch: `sudo pacman -S vulkan-tools vulkan-dzn vulkan-icd-loader`
- Debian/Ubuntu: `sudo apt install vulkan-tools mesa-vulkan-drivers`
- Fedora: `sudo dnf install vulkan-tools mesa-vulkan-drivers`

The installer adds the `vulkan-tools` and ICD packages with the Vulkan system packages on later runs (see
`manifests/gpu-packages.tsv`).

- **Detection:** `./install.sh check` should list your GPU as a WSL/DXG Vulkan device (shared memory for integrated GPUs).
  Verify manually with `vulkaninfo --summary` (look for a Dozen / `Microsoft Direct3D12 (...)` device) and `ls -l /dev/dxg`.
- **Backend:** COS uses the Vulkan llama.cpp build on WSL GPU-PV. Memory for integrated/shared GPUs is budgeted from system RAM
  (same as native iGPU).
- **Limitation:** Mesa Dozen reports "not a conformant Vulkan implementation, testing use only". Acceleration may work well, but
  performance/stability depend on the Windows GPU driver, WSL version, and Mesa version; COS falls back Vulkan -> CPU if a backend
  cannot run.
- **NVIDIA on WSL:** if `nvidia-smi`/CUDA works inside WSL, COS can use the CUDA path; otherwise it falls back to Vulkan/CPU.

### Windows microphone and headphones with WSLg

WSL2 has no `/dev/snd`: WSLg exposes the Windows default input and output devices to the distro as PulseAudio
`RDPSource` (microphone) and `RDPSink` (headphones/speakers) over `/mnt/wslg/PulseServer`. `cos-voice` detects that
socket and routes sox through it automatically; no ALSA configuration is needed.

On Windows, set the headset you want as the default input **and** output device (Settings → System → Sound), then allow
desktop apps to use the microphone (Settings → Privacy & security → Microphone). A mic blocked there is invisible from
Linux. After changing Windows devices or permissions, run `wsl --shutdown` in PowerShell and reopen the distro.

Check the bridge from WSL:

```bash
test -S /mnt/wslg/PulseServer && echo "WSLg audio OK"
echo "$PULSE_SERVER"                    # unix:/mnt/wslg/PulseServer
pactl info | grep -E 'Default (Sink|Source)'
parecord --device=RDPSource --file-format=wav /tmp/mic.wav   # speak; Ctrl-C to stop
paplay /tmp/mic.wav                     # should play through the Windows default output
cos-voice selftest                      # whisper + every speech preset
```

If `PULSE_SERVER` is empty (for example in an SSH session), export
`PULSE_SERVER=unix:/mnt/wslg/PulseServer` before running `cos`. Use `pactl list short sources` to pick a specific
source when Windows has several microphones.

## Reproducing a setup
- **The same machine, or one like it:** `./install.sh --config ~/.config/cos/answers.env` installs from the
  saved answers without asking anything.
- **Different hardware:** set the hardware answers to `auto` in a copy of the answers file. `auto` means "what the
  wizard would suggest on this machine":

  ```bash
  GPU=auto
  GPU_VENDOR=auto
  GPU_KIND=auto
  BACKEND=auto
  VRAM_MIB=auto
  SLOT_core=auto
  SLOT_fast=auto
  SLOT_abl=skip
  SLOT_uabl=skip
  ```

  The other answers (folders, Kiwix, voice) carry over as they are.
- **Hand-picked hardware:** `BACKEND` can be set to `cuda13`, `cuda12`, `cuda` (built from source), `vulkan` or
  `cpu`.

## Pinned versions
Every program and package COS downloads is pinned to one version and checked against a checksum, so an install made
later gets the same software:

| What | Pinned in | Checked with |
|---|---|---|
| llama.cpp | `LLAMA_TAG` in `manifests/versions.env`; builds in `manifests/llama-assets.tsv` | sha256 of each build |
| whisper.cpp | `WHISPER_TAG` in `manifests/versions.env` | built from the source of that git tag (no checksum) |
| Node | `NODE_VERSION` in `manifests/versions.env` | `NODE_SHA256_X64`, `NODE_SHA256_ARM64` |
| Pi and every package it needs | `manifests/pi/package-lock.json` (`npm ci`) | sha512 of each package |
| The cartridges' Python packages | `manifests/requirements.txt` (`pip --require-hashes`) | sha256 of each file on PyPI |
| Models, the lookup's models, speech models | `manifests/models.tsv`, `manifests/lookup-models.tsv`, `manifests/voice-models.tsv` | sha256 of each file |

Two things come from the system and are not pinned: the system packages (`manifests/packages.tsv`, which also
hold the libraries the lookup tools are compiled against) and Python itself. The Python packages need Python 3.12 or newer (`PYTHON_MIN` in `manifests/versions.env`); they are tested on
3.14. Debian 12 and Ubuntu 22.04 ship an older Python, so COS needs Debian 13, Ubuntu 24.04 or newer there.

Kiwix archives are not pinned: the installer downloads the newest dump of each chosen archive.

Pi's packages are installed with their install scripts off. Two of them have one: `@google/genai` (it does nothing)
and `protobufjs` (a version check).

To build the release tarballs, bump `VERSION` and `DEFAULT_VERSION` in `bootstrap.sh` together, commit the tree, and
run `scripts/build-release.sh`. It writes `dist/cos-<version>.tar.gz`, `dist/cos-<version>.tar.xz`, a copy of
`bootstrap.sh` and `SHA256SUMS`; attach those files to the GitHub release tag `v<version>`.

To move Pi to another version, set it in `manifests/pi/package.json` and `PI_VERSION` in `manifests/versions.env`,
then rebuild the lock:

```bash
cd manifests/pi
rm package-lock.json
npm install --package-lock-only --ignore-scripts
```

To change a Python package, edit its version in a copy of the list, then let uv look up the hashes of every file
PyPI has for each version (the comment at the top of the file is kept):

```bash
grep -o '^[^ #]*==[^ ]*' manifests/requirements.txt > /tmp/requirements.in   # edit the versions in this file
{ grep '^#' manifests/requirements.txt
  uv pip compile --quiet --generate-hashes --python-platform linux --python-version 3.12 \
    --no-header --no-annotate /tmp/requirements.in; } > /tmp/requirements.txt
mv /tmp/requirements.txt manifests/requirements.txt
```

A changed lock or list makes the next `./install.sh` reinstall Pi or the Python packages.

## Steps (resumable)
The steps run in this order: `packages files llama models node_pi python books kiwix lookup voice verify`.
- `books` indexes the books in the data folder for Pi with `books-index` (see [Your books](#your-books)); it runs
  again when the data folder changes.
- `packages`, `llama`, `models` and `voice` record the answers they depend on. Changing the device, build,
  assistants or voice answers redoes them on the next run.
- `voice` installs the voice only when it was chosen, and removes it otherwise. It also runs again when the voice
  presets, models or vocabulary in `manifests/` change.
- `files` runs again when anything under `bin/`, `pi-agent/` or `cartridges/` changes.
- `packages` runs again when the package lists in `manifests/` change.
- `lookup` checks first that its tools compile against libzim and Xapian, and installs those libraries when they
  are missing. It runs again until all of its tools are built, and whenever their sources change.
- When voice is on, `verify` also runs `cos-voice selftest`.
- Every run ends with a lookup report: the archives the lookup can search, and a warning when the search tools or a
  Wikipedia archive are missing.
- Finished steps are recorded in `~/.local/state/cos/state`, so re-running `install.sh` resumes after a
  failure.
- To redo a step, delete its line from that file.
- The log is `~/.local/state/cos/install.log`.

Everything installs into your home folder:
- `~/.local/share/cartridges`: the cartridges, the lookup and their Python environment
- `~/.local/share/cos/pi`: COS's own Pi, the version COS is tested with
- `~/.local/share/cos/agent`: COS's own Pi folder (rules, extensions, models, settings, sessions)
- `~/.local/lib/cos`: COS's program files (`bin/` and `manifests/`); `qwen-server`, `book-search` and `ccheck` are
  internal helpers here, found by `cos` and the lookup but not put on your `PATH`
- `~/.local/bin`: symlinks to the public commands `cos`, `cos-voice`, `cos-index` and `books-index`
- `~/.local/share/llm-models`: models and server profiles
- `~/.local/opt/llama.cpp-<tag>`, `~/.local/opt/node-v<version>-linux-<arch>`

Machine-specific paths are in `~/.config/cos/env`, which `cos`, `qwen-server` and the lookup read. The install
paths are recorded there too (`COS_APP_DIR`, `COS_BIN_DIR`) so the extensions and lookup find the installed helpers
if `--prefix` or `--bin-dir` was used. Shell PATH setup uses a marked block (`# >>> COS initialize >>>`), writes a
`~/.config/fish/conf.d/cos.fish` snippet for fish, and for bash updates both the interactive and login startup files.
The lookup's reranker and query embedder run on the same llama.cpp build and device as the assistant (`LLAMA_DIR`,
`LLAMA_DEVICE`).

Start it with `cos`, in any folder. `cos` takes every option Pi takes (`cos --voice`, `cos -c`, `cos --mode json`).

### COS beside your own Pi
COS is a Pi of its own, the way a Python virtual environment is a Python of its own. `cos` starts the model server
if needed, then runs COS's Pi with `PI_CODING_AGENT_DIR` set to `~/.local/share/cos/agent`. A Pi you installed
yourself is never used or changed: its `pi` command, its version and `~/.pi/agent` stay yours. COS's Node is on the
PATH only inside `cos`.

An earlier COS installed itself into `~/.pi/agent`. The installer moves such an install, once:
- `~/.pi/agent` is copied to `~/.local/share/cos/agent`, so COS keeps your rules, memory, sessions and keys.
- `~/.pi/agent` is saved to `~/.cache/cos/pi-agent-before-cos.tar.gz`.
- COS's parts are taken out of `~/.pi/agent`: its extensions, the cos block of `AGENTS.md`, the `local` models in
  `models.json` and the settings that point at them. Your own rules, sessions, keys and other extensions stay.
- The old `pi-local` launcher goes, and so does the `~/.local/bin/node` link an earlier install made.

To use the local models in your own Pi as well, copy the `local` provider from `~/.local/share/cos/agent/models.json`
into `~/.pi/agent/models.json`.

### Changing the books later
Edit `BOOKS_DIR`/`KIWIX_DIR` in the answers file (or re-run the wizard) and run `./install.sh --config FILE`: the
symlinks under the data folder are brought in line with the new selection, and links to books outside the selected
folder are left alone. `lookup-build all` treats an existing `bk` index as current, so after adding or removing books
refresh it explicitly:

```bash
LOOKUP_BOOKS=~/cos-data ~/.local/share/cartridges/lookup/bin/lookup-build pass bk
# then, as printed at the end of the install: publish bk, embed bk, publish bk
```

## Profiles
- When there is enough memory for them, the four original models get the original hand-tuned 4 GB profiles
  (`templates/profiles/`); the uabl template serves either uabl model in `manifests/models.tsv`.
- Every other model, or less memory, gets a generated profile (`templates/generic.conf.in`):
  - full offload at 24K context when the model fits;
  - otherwise partial `n-gpu-layers` (or the CPU) at 16K context, the least that holds Pi's fixed prompt and a
    conversation.
- Every profile bounds the server's host memory: `cache-ram` (llama.cpp's default prompt cache is 8 GiB) and
  `ctx-checkpoints` (each checkpoint of Qwen3.5-4B's recurrent state is about 50 MiB), with `checkpoint-min-step 512`
  so the short one-off prompts of lookups and votes keep no checkpoint and the conversation stays in the cache.
- After loading, the server takes about 230 MiB more VRAM for buffers it allocates while working; on a 4 GB card the
  tuned profiles leave about 140 MiB free in use, measured without slowdown.
- Tune the result in `~/.local/share/llm-models/profiles/<slot>.conf`. `cartridges/bench/bench_ctx.py` measures
  context sizes on this GPU: VRAM left, prompt and generation speed, and recall of facts spread through a full window.

## Your books
Put books anywhere under the data folder chosen in the wizard (`LOOKUP_BOOKS` in `~/.config/cos/env`), in any
subfolder. The install indexes them; after adding or removing books, run:

```bash
cos-index                   # everything: the books, then every Kiwix archive that is new or changed
cos-index books             # the books only (Pi's kb_search and kb_page; quick: only new or changed books)
cos-index archives ph ee    # the lookup indexes of chosen archives only
cos-index status            # what is indexed and what still needs building
```

| Format | Read with |
|---|---|
| PDF | `pdftotext` (poppler, installed with COS); keeps PDF page numbers for citations |
| EPUB | built in, in reading order; a "page" is a chapter |
| HTML, XHTML, XML (FictionBook, DocBook, TEI), DOCX, ODT, RTF | built in |
| Plain text, Markdown, reStructuredText, LaTeX, Org, AsciiDoc | built in, cut at headings |
| DjVu | `djvutxt` (djvulibre, installed with COS) |
| MOBI, AZW, AZW3, CHM, LIT, PDB, LRF | `ebook-convert`, when calibre is installed |

Kiwix archives and the indexes kept in the data folder are skipped. List more to skip, as glob patterns, in a
`.cosignore` file in the data folder (for example `media/`). A scanned PDF without a text layer is reported as having
no text: run OCR on it first (for example with `ocrmypdf`). Indexing needs no network.

## Pi's context budget
Pi sends each model's window (`contextWindow` in `~/.local/share/cos/agent/models.json`, taken from its profile's `ctx-size`) and
compacts a conversation when fewer than `reserveTokens` are free. The installer writes both budgets per model in
`~/.local/share/cos/agent/settings.json` (`compaction.modelOverrides["local/<model>"]`), derived from the window:
- `reserveTokens` = min(10240, window ÷ 3): Pi's own 4096-token safety margin plus room for an answer, thinking
  included;
- `keepRecentTokens` = 45% of what the window leaves after the reserve and Pi's fixed prompt (about 8,000 tokens of
  tool schemas, rules and AGENTS.md), so a compacted conversation sits well under the next compaction.

For agent turns, the cartridges extension asks the local server for the model's full output limit (`maxTokens`):
Pi's own limit subtracts an estimate of the prompt that runs high, while llama-server stops at its real context size.

## AGENTS.md, your own rules, the name and the style
- `~/.local/share/cos/agent/AGENTS.md` holds COS's instructions between `<!-- cos:begin -->` and
  `<!-- cos:end -->`; a reinstall replaces only that block. Write your own rules outside it, below the end
  marker. They are yours: no reinstall changes them. The first install over a file without the markers backs it up
  (`AGENTS.md.bak-<time>`) and keeps the lines that no version of COS's file has below the block.
- Inside the block, the section between `<!-- persona: ... -->` and `<!-- /persona -->` is the assistant's identity
  and response style. COS ships a neutral one; replace it with your own (who the assistant is, how it addresses you,
  how replies end) and a reinstall keeps your version.
- The persona extension moves the persona section and your rules to the end of the system prompt, next to the
  conversation, where a small model follows them best. A line in them that starts with `Reminder:` is also added to every message you send.
- `~/.config/cos/agent.json` holds the models' names and the language style. Every model ships named (C3P0,
  WALL-E, COS, Skynet); `/name` in Pi renames the model in use. The style is formal British English with no slang by
  default; add `"style": "..."` to the file to change it. `settings.json` keeps your own values across reinstalls
  too.

## Tests
- `tests/run.sh` runs the whole suite. It needs only bash and coreutils, with no bats. External tools and hardware
  are faked: PATH stubs stand in for commands such as `nvidia-smi`, `lspci` and `llama-server`, and a fake sysfs
  holds the graphics devices.
  - It also runs the coverage gate: every function in `lib/` and `install.sh` must be named in a test.
  - With node installed, it also runs the voice TypeScript tests (`tests/*.test.ts`).
- `tests/containers.sh` runs the suite, `install.sh check` and `install.sh --yes --dry-run` in a fresh container
  for each distro family: Debian, Ubuntu, Fedora, Rocky, Arch, openSUSE and Alpine. It needs podman or docker.
- `tests/voice_models_live.sh` needs the installed setup and the GPU. It asks every picker model for one sentence and
  checks that exactly that sentence would be spoken.
