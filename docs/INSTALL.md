# Installing COS

```bash
git clone <this repo> cos && cd cos
./install.sh check          # hardware report only
./install.sh                # wizard: hardware, assistants, library, voice, options
./install.sh --yes          # take every default, no questions
./install.sh --dry-run      # print every command instead of running it
./install.sh --config ~/.config/cos/answers.env   # replay saved answers (unattended)
./install.sh --seed /path/to/models   # copy GGUF/ZIM files from a folder instead of downloading
```

## What the wizard asks
The wizard has five steps of whiptail screens. On a terminal without whiptail it first offers to
install it (`whiptail`, `newt` or `libnewt`); answer no to get plain questions instead. Re-running it seeds the
previous answers and keeps hand-set keys; the answers file (and the books selection next to it) is replaced only
after the final confirmation, so cancelling or failing leaves the original file untouched.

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
   and Ultra-abliterated (Skynet, the default assistant). `manifests/models.tsv` offers models for each from the
   weakest hardware to the strongest: 0.8B and 2B (C3P0 and WALL-E), 4B, 9B and 27B, and for Skynet 2B to 35B-A3B.
   All four are ticked by default, then the wizard asks **"Prefer speed: at least how many tokens a second?"** (20).
   Each ticked assistant gets, on this machine, the strongest model that reaches that speed, never heavier than its
   tuned 4B model (an MTP build, which drafts tokens ahead, before one the same size without); when none reaches it,
   the fastest. The speeds come from this machine alone: after llama.cpp is installed, the **speed probe** runs its
   `llama-bench` with the 0.8B model (about 490 MB, downloaded once) on the graphics card and on the processor, in
   under a minute, and estimates every model from the two rates (see [DEVELOPMENT.md](DEVELOPMENT.md#model-server-and-gpu-profiles)).
   It runs again when the hardware changes. Offline, with `--no-probe`, or when the card's memory is in use, each
   assistant gets its tuned model when it fits the card, else the largest that fits, else the smallest. The wizard
   saves `auto` for these assistants, so the choice is made when the models are installed; on a later run the
   checklist and the menu show each model's estimate ("~60 tok/s here"). A tuned profile's context grows with graphics
   memory beyond 4 GB (to 64K tokens). Answering yes to "Choose the exact model for each assistant?" opens a menu of
   every model that can run, for each ticked entry; the larger models are chosen there. The picker lists only the
   ticked assistants, each with the context size of its profile. After installing, Options › Models & server ›
   Model server shows each assistant's measured speed and changes its context, drafting and idle unloading.
3. **Library:**
   1. **Existing Kiwix folder (optional):** a folder that already has ZIM archives (searched two levels deep). Any
      Wikipedia or Stack Exchange archive found there is reused instead of downloaded, and later downloads go into
      the same folder: the archive folder (`DATA_DIR/kiwix`, or `ZIM_DIR`) becomes a symlink to it. If the archives
      sit in subfolders, they are linked individually into the archive folder instead, because the lookup index only
      reads the top level.
   2. **Books (optional):** a folder of PDF, EPUB and Markdown files, then a checklist of the ones to add to the
      `bk` lookup source. The choice is saved next to the answers file as `answers.env.books`, and the files are
      symlinked into `DATA_DIR/{Pdfs,Epubs}` (Markdown at the top level), so the originals stay where they are.
      Paths with spaces are fine. Books are matched by name, so two different files with the same name in one book
      folder cannot both be indexed (the installer warns and keeps one). Books in other formats (HTML, XML, DOCX,
      ODT, RTF, text, DjVu, calibre formats) go anywhere in the data folder: see [Your books](#your-books).
   3. **Data folder** for downloads and search indexes (it can be on another disk).
   4. **Kiwix downloads:** 82 archives (`manifests/kiwix.tsv`): Wikipedia maxi, nopic or mini and its topic
      selections (medicine, physics, chemistry, mathematics, computing, history, geography); Wiktionary, Wikibooks,
      Wikiversity, Wikisource, Wikiquote and Wikivoyage; 50 Stack Exchange sites; and, marked experimental in the
      lookup, DevDocs, LibreTexts and iFixit. The lookup searches whichever are installed. Of each archive the dump
      COS has a prebuilt search index for is downloaded while Kiwix still offers it, otherwise the newest (see
      [Prebuilt lookup indexes](#prebuilt-lookup-indexes)), and anything already in the Kiwix folder is not offered.
      Each download is checked against the sha256 that Kiwix publishes next to it. Wikipedia nopic holds the same
      article text as maxi, which is all the lookup reads, in less than half the space.
4. **Voice:** on or off (off by default; on gives dictation, spoken replies and the wake word, all on from the start),
   then the default voice.
   Superwhisper is offered for dictation when it is installed. See [VOICE.md](VOICE.md).
5. **Options:** build now the search indexes that do not come prebuilt (a Wikipedia without one takes hours, so this
   is off by default), and desktop control
   on Omarchy (opening apps, media, volume, brightness, reminders, video and web searches; see
   [DESKTOP.md](DESKTOP.md)). Desktop control is ticked on an Omarchy desktop and off elsewhere; `DESKTOP=yes|no` in
   the answers file sets it, and an answers file without it gets the default for the machine. Turning it off removes
   the desktop extension, cartridge and `cos-desktop`.
   **Developer tools** (`DEVTOOLS=yes|no`, off by default; about 4 GB): ESP-IDF v6.1 for the ESP32, ESP32-S3,
   ESP32-C3 and ESP32-C6 with Espressif's QEMU, plus ngspice, nasm, cppcheck, gdb, the RISC-V 64 cross compiler and
   qemu-user. With them COS checks Xtensa and RISC-V assembly on emulated chips, reads register addresses from the
   ESP-IDF headers (`esp_reg`), searches the ESP-IDF documentation, and builds, flashes and monitors a board on USB
   (`esp_board`; flashing always asks first). Without them those tools are not offered, and the checks that need
   them say so at once.

The last screen sums up the answers, lists the system packages that are missing, and asks whether to install.

## System packages
The installer installs the distribution packages the answers need, and only the ones that are missing:
- `manifests/packages.tsv`: build tools, Python, and the libzim and Xapian libraries the lookup compiles against.
- `manifests/voice-packages.tsv`, with voice: espeak-ng and sox.
- `manifests/gpu-packages.tsv`, with the Vulkan build: the Vulkan loader and Mesa driver.
- `manifests/devtools-packages.tsv`, with Developer tools: the simulators, cross compilers and debuggers above, and
  the libraries ESP-IDF's QEMU needs (Debian, Fedora, Arch and openSUSE rows). The same step adds you to the
  serial-port group (`uucp` or `dialout`), so a board on USB can be flashed without root; it takes effect at your next
  login.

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
  SPEED_TARGET=20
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
| The trainer's packages (PyTorch, Unsloth), made on first use, not by the installer | `cartridges/train/requirements.txt` (`uv pip --require-hashes`, Python 3.12 from uv) | sha256 of each file on PyPI |
| Models, the lookup's models, speech models | `manifests/models.tsv`, `manifests/lookup-models.tsv`, `manifests/voice-models.tsv` | sha256 of each file |
| ESP-IDF (Developer tools) | `IDF_VERSION`, installed by Espressif's installer `EIM_VERSION`, in `manifests/versions.env` | `EIM_SHA256_X64`, `EIM_SHA256_ARM64` for the installer |

Two things come from the system and are not pinned: the system packages (`manifests/packages.tsv`, which also
hold the libraries the lookup tools are compiled against) and Python itself. The Python packages need Python 3.12 or newer (`PYTHON_MIN` in `manifests/versions.env`); they are tested on
3.14. Debian 12 and Ubuntu 22.04 ship an older Python, so COS needs Debian 13, Ubuntu 24.04 or newer there.

Kiwix archives are not pinned: the installer downloads the newest dump of each chosen archive.

Pi's packages are installed with their install scripts off. Two of them have one: `@google/genai` (it does nothing)
and `protobufjs` (a version check).

To move Pi to another version, set it in `manifests/pi/package.json` and `PI_VERSION` in `manifests/versions.env`,
then rebuild the lock:

```bash
cd manifests/pi
rm package-lock.json
npm install --package-lock-only --ignore-scripts
```

To change a Python package, edit its version in a copy of the list, then let uv look up the hashes of every file
PyPI has for each version (the comment at the top of the file is kept). `--universal` resolves for Linux and Windows
together, so a package one system needs (colorama for IPython on Windows) is pinned too:

```bash
grep -o '^[^ #]*==[^ ]*' manifests/requirements.txt > /tmp/requirements.in   # edit the versions in this file
{ grep '^#' manifests/requirements.txt
  uv pip compile --quiet --generate-hashes --universal --python-version 3.12 \
    --no-header --no-annotate /tmp/requirements.in; } > /tmp/requirements.txt
mv /tmp/requirements.txt manifests/requirements.txt
```

A changed lock or list makes the next `./install.sh` reinstall Pi or the Python packages.

## Steps (resumable)
The steps run in this order: `packages files llama models node_pi python devtools books kiwix indexes lookup voice
verify`.
- `devtools` installs ESP-IDF to `~/.espressif` and its QEMU emulators when Developer tools were chosen, then indexes
  the ESP-IDF documentation for kb. It runs again when `IDF_VERSION` or `EIM_VERSION` changes; unticking Developer
  tools removes nothing.
- `books` indexes the books in the data folder for Pi with `books-index` (see [Your books](#your-books)); it runs
  again when the data folder changes.
- `packages`, `llama`, `models` and `voice` record the answers they depend on. Changing the device, build,
  assistants or voice answers redoes them on the next run.
- `voice` installs the voice only when it was chosen, and removes it otherwise. It also runs again when the voice
  presets, models or vocabulary in `manifests/` change.
- `files` runs again when anything under `bin/`, `pi-agent/` or `cartridges/` changes.
- `packages` runs again when the package lists in `manifests/` change.
- `indexes` puts the prebuilt lookup index of each archive in the Kiwix folder in place (see
  [Prebuilt lookup indexes](#prebuilt-lookup-indexes)). It runs again while an index it could install is missing, and
  when `manifests/indexes.tsv` changes.
- `lookup` checks first that its tools compile against libzim and Xapian, and installs those libraries when they
  are missing. It runs again until all of its tools are built, and whenever their sources change. With the option to
  build the search indexes, it then runs `lookup-build all`: the index of each archive that has none (no prebuilt one
  fitted it) and the lookup's index of your books; a build that fails is a warning, and `cos-index` finishes it.
  Without the option it names the archives that have no index yet.
- `verify` starts the model server and checks its health endpoint; if either fails, the step fails and is not marked
  done. When voice is on, `verify` also runs `cos-voice selftest`. `cos --version` and `cos --help` do not start the
  model server, and a startup failure is printed instead of hidden.
- `cos-doctor` reports unchosen optional parts (Developer tools, voice, desktop control, Kiwix archives, books) as
  `OFF`, not as problems; `--json` prints machine-readable rows and the problem count.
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
- `~/.local/bin`: `cos`, `qwen-server`, `cos-tour`, `cos-desktop`, `cos-voice`, `cos-doctor`, `cos-chat`, `cos-job`,
  `cos-train` and the indexing commands
- `~/.local/share/llm-models`: models and server profiles
- `~/.local/opt/llama.cpp-<tag>`, `~/.local/opt/node-v<version>-linux-<arch>`
- `~/.local/share/cos/training`: your feedback, rules, datasets, training jobs, adapters and evaluations. No step makes
  it: the first `/train good` or `/pref add` does, and the trainer's environment (`venv`, several GB) is made there when the
  first local training job asks for it (see [TRAINING.md](TRAINING.md)).

Machine-specific paths are in `~/.config/cos/env`, which `cos`, `qwen-server` and the lookup read.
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
~/.local/share/cartridges/lookup/bin/lookup-build pass bk     # folders from ~/.config/cos/env
# then, as printed at the end of the install: publish bk, embed bk, publish bk
```

### Archives and indexes outside the data folder
By default the Kiwix archives are in `DATA_DIR/kiwix` and the lookup's indexes in `DATA_DIR/index`. To keep them
elsewhere, for example out of a synced data folder, move the folders and set absolute paths in the answers file:
```bash
ZIM_DIR=/home/me/kiwix
INDEX_DIR=/home/me/index
```
then run `./install.sh --config FILE`. The installer writes them to `~/.config/cos/env` as `LOOKUP_ZIMS` and
`LOOKUP_INDEX`, which the lookup, `lookup-build`, `cos-index` and the library map read; Kiwix downloads go to
`ZIM_DIR`. Setting `LOOKUP_BOOKS` alone in a shell (`LOOKUP_BOOKS=DIR lookup-build ...`) means that folder's own
`kiwix/` and `index/`.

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
  Tuned profiles (any profile with a `lora` line) always disable prompt caching (`no-cache-prompt`, `cache-ram 0`):
  reusing a cached prefix with a LoRA adapter can repeat an earlier answer.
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

Your own folders (notes, project documentation) are searched the same way:

```bash
cos-index add ~/notes --name notes   # read now, then every hour while any folder is listed
cos-index folders                    # the folders (kept in ~/.config/cos/folders.tsv)
cos-index remove notes               # out of kb again; the folder's files are not touched
```

Each folder can have its own `.cosignore`; `node_modules` and `__pycache__` are always skipped. A file's copy is named
"NAME - path" (with the extension when two files differ only by it), and `kb_search` with `book="NAME"` keeps to one
folder. The home folder itself, a folder inside the
books folder (or around it) and a folder overlapping another are refused. The hourly refresh is a systemd user timer,
`cos-index.timer`, at the lowest CPU and disk priority; removing the last folder removes it. The library map tells COS
the folders' text is private, never to be put in a web search.

**The notebook.** When COS answers with a cited link after a lookup or a web search, the answer is kept as a note in
the `COS notebook` folder of the books folder (`YYYY-MM/Notebook DATE QUESTION.md`) and indexed at once, so the same
question later is answered from kb without searching again; background research (`/bg`, `cos-job`) is kept there too.
`/notebook` lists the newest notes and `/notebook forget N` deletes one. Evals (`CART_NO_CASEBOOK=1`) and
`COS_NO_NOTEBOOK=1` keep nothing.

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
- Inside the block, the section between `<!-- persona: ... -->` and `<!-- /persona -->` says how the assistant answers
  you. COS ships a neutral one with no character: do what the user asks, the way they ask it, with no opinions,
  warnings or commentary they did not ask for. Replace it with your own and a reinstall keeps your version.
- The persona extension moves the persona section and your rules to the end of the system prompt, next to the
  conversation, where a small model follows them best. A line in them that starts with `Reminder:` is also added to every message you send.
- `~/.config/cos/agent.json` holds the models' names and an optional language style. Every model ships named (C3P0,
  WALL-E, COS, Skynet): the model is told only its name, the one it answers to; `/name` in Pi renames the model in
  use. There is no style unless you add `"style": "..."` to the file (for example "Write in British English."). `settings.json` keeps your own values across reinstalls
  too.

## Tests
- `tests/run.sh` runs the whole suite. It needs only bash and coreutils, with no bats. External tools and hardware
  are faked: PATH stubs stand in for commands such as `nvidia-smi`, `lspci` and `llama-server`, and a fake sysfs
  holds the graphics devices.
  - It also runs the coverage gate: every function in `lib/` and `install.sh` must be named in a test.
  - With node installed, it also runs the extensions' TypeScript tests (`tests/*.test.ts`).
- `tests/containers.sh` runs the suite, `install.sh check` and `install.sh --yes --dry-run` in a fresh container
  for each distro family: Debian, Ubuntu, Fedora, Rocky, Arch, openSUSE and Alpine. It needs podman or docker.
- `tests/voice_models_live.sh` needs the installed setup and the GPU. It asks every picker model for one sentence and
  checks that exactly that sentence would be spoken.

## Prebuilt lookup indexes
The lookup's index of a Kiwix archive (titles and redirects, vote metadata, 1-bit vectors; see
[PLAN.md](../cartridges/lookup/PLAN.md)) takes minutes to build for a small archive and hours on a GPU for Wikipedia
or Stack Overflow. So COS publishes prebuilt ones, each built from one exact dump: each is an asset
`KEY-ARCHIVE.tar.gz` on the GitHub release that `INDEX_URL` in `manifests/versions.env` names, and
`manifests/indexes.tsv` lists them with the archive file, the archive's UUID, the asset's sha256 and its size. The
index of your books is never published.
- `kiwix` downloads, of each chosen archive, the dump an index is listed for while Kiwix still offers it (Kiwix keeps
  the last few dumps of each), otherwise the newest.
- `indexes` takes, for each archive the lookup will search, the asset listed for that exact file. It checks the
  sha256 and that the archive's UUID is the one the index was made for, then puts the index in `INDEX_DIR/KEY` whole,
  in place of an index of another dump. An archive with no listed index, or another file under the same name, keeps
  what it has, and `cos-index` builds what is missing. A download that fails is only a warning: the lookup searches
  that archive with the archive's own full-text index, and the next installer run tries again.

An index's files hold no paths and are little-endian, and `zim.uuid` ties them to one archive file, so an index built
on one machine serves any other with the same archive. A rebuild of the same archive is close to the published one
but not byte-identical (the GPU's arithmetic flips about 0.6 % of the vector bits, and `dups.tsv` lists its pairs in
the order the build's threads found them), so the sha256 names the published file.

To publish a new set, on a machine that has the archives and their built indexes (`cos-index archives`), with a tag
`indexes-YYYY-MM` and release notes that credit each archive's source and licence:
```bash
~/.local/share/cartridges/lookup/bin/lookup-build pack ~/index-assets   # one asset per current index, and indexes.tsv
gh release create indexes-YYYY-MM ~/index-assets/*.tar.gz --title "COS lookup indexes YYYY-MM" --notes-file NOTES.md
cp ~/index-assets/indexes.tsv manifests/indexes.tsv
# INDEX_URL in manifests/versions.env: https://github.com/OWNER/COS/releases/download/indexes-YYYY-MM
bash tests/check_indexes.sh    # every listed asset downloads, at its size
```
`lookup-build pack DIR KEY...` packs only those keys. The same index always packs to the same bytes, and an asset must
be under 2 GiB, the limit of a GitHub release asset: `pack` refuses a larger one. Each asset belongs to one archive
file, so two dumps of a site, or a Wikipedia without pictures and one with them, each need their own.

## CI and releases
`.github/workflows/ci.yml` runs on GitHub Actions.
- **Every push to main and every pull request:**
  - `tests/containers.sh`, one job per distro image (the list in the workflow matches the script's default list);
  - the extension tests (`tests/*.test.ts`) with the Node version pinned in `manifests/versions.env` and COS's Pi
    installed from `manifests/pi/package-lock.json`, so the tests that load Pi's packages run;
  - the Python unit tests: the platform layer, the Windows installer, lookup, desktop and training;
  - on Windows (`windows-latest`): the platform layer, installer and training tests, an install with `install.ps1`
    (the CPU build and the 2B model) that must answer a question through `qwen-server` and `cos`, and the MSI
    (`packaging/windows/cos.wxs`, built with WiX 5), installed silently, checked and uninstalled.
- **A pushed tag `v<version>`** runs the same tests, then builds the release:
  - `tests/check_indexes.sh` checks first that every asset in `manifests/indexes.tsv` is on its release at its size,
    so a release never sends the installer to a missing index.
  - `cos-<version>.tar.gz` is `git archive` of the tagged commit under a `cos-<version>/` folder. It holds only
    tracked files, without the paths marked `export-ignore` in `.gitattributes` (the CI configuration). Every file
    carries the commit's time and gzip stores no name or time, so the same tag always gives the same bytes.
  - `cos-<version>-x64.msi` is the Windows installer package of the same tree (see [WINDOWS.md](WINDOWS.md)).
  - `SHA256SUMS` holds the sha256 of both.
  - The tarball is unpacked and must pass `install.sh check` and `install.sh --yes --dry-run` without git.
  - The three files are published on a GitHub Release with GitHub's generated notes: the pull requests merged since the
    previous tag and a link comparing the two tags. A tag with a `-` (`v1.2.0-rc1`) makes a pre-release.

To release, tag a commit on main that passed CI and push the tag:
```bash
git tag -a v1.2.0 -m "COS 1.2.0"
git push origin v1.2.0
```
The tarball and the MSI do not contain models, llama.cpp, Node, Pi or archives: the installers download them and checks each
against the sha256 pinned in `manifests/`, exactly as from a clone.
