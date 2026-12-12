# Installing COS

```bash
git clone <this repo> encyclopidia && cd encyclopidia
./install.sh check          # hardware report only
./install.sh                # wizard: hardware, assistants, library, voice, options
./install.sh --yes          # take every default, no questions
./install.sh --dry-run      # print every command instead of running it
./install.sh --config ~/.config/encyclopidia/answers.env   # replay saved answers (unattended)
./install.sh --seed /path/to/models   # copy GGUF/ZIM files from a folder instead of downloading
```

## What the wizard asks
The wizard has five checkbox and radio-list screens (whiptail). On a terminal without whiptail it first offers to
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
   toolkit. On an RTX 3050 the CUDA 13 build is 15 to 25% faster than Vulkan (prompt 1921 against 1556 tokens/s,
   generation 48.7 against 42.4 tokens/s with Qwen3.5-4B).
2. **Assistants:** tick the entries for Pi's `/model` picker: Normal, Normal (fast), Abliterated and
   Ultra-abliterated. Each gets the largest model from `manifests/models.tsv` that fits the chosen device, and the
   checklist shows it with its size and fit ("fits GPU", "partial offload, slower", "CPU only, slow"). Normal and
   Normal (fast) are ticked by default. Answering yes to "Choose the exact model for each assistant?" opens a menu of
   every model that can run, for each ticked entry. The picker lists only the ticked assistants, each with the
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
      folder cannot both be indexed (the installer warns and keeps one).
   3. **Data folder** for downloads and search indexes (it can be on another disk).
   4. **Kiwix downloads:** Wikipedia maxi, nopic or mini; Stack Overflow; Electronics, German and Spanish Stack
      Exchange. The newest dump is found automatically, and anything already in the Kiwix folder is not offered.
      Each download is checked against the sha256 that Kiwix publishes next to it. Wikipedia nopic holds the same
      article text as maxi, which is all the lookup reads, in less than half the space.
4. **Voice (optional, nothing ticked by default):** Dictation and Spoken replies are separate boxes. Then come the
   voices to install (a checklist of the presets in `manifests/voices.tsv`) and the default voice. With Dictation
   ticked, the wizard also asks for a speech recognition model (`tiny`, `base` or `small`), and whether to use
   Superwhisper when it is installed. See [VOICE.md](VOICE.md).
5. **Options:** build the search indexes now (Wikipedia takes hours, so this is off by default).

The last screen sums up the answers, lists the system packages that are missing, and asks whether to install.

## System packages
The installer installs the distribution packages the answers need, and only the ones that are missing:
- `manifests/packages.tsv`: build tools, Python, and the libzim and Xapian libraries the lookup compiles against.
- `manifests/voice-packages.tsv`, with voice: espeak-ng and sox.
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
`~/.config/encyclopidia/env` as `LLAMA_DIR` and `LLAMA_DEVICE`, and `qwen-server` passes the device to
llama-server. A laptop with both built-in graphics and a card therefore runs on the one that was chosen.

The prebuilt builds are pinned by sha256 in `manifests/llama-assets.tsv` for `LLAMA_TAG` in
`manifests/versions.env`. On Alpine (musl), and on machines with no prebuilt build, llama.cpp is built from source.

## Reproducing a setup
- **The same machine, or one like it:** `./install.sh --config ~/.config/encyclopidia/answers.env` installs from the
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

## Steps (resumable)
The steps run in this order: `packages files llama models node_pi python kiwix lookup voice verify`.
- `packages`, `llama`, `models` and `voice` record the answers they depend on. Changing the device, build,
  assistants or voice answers redoes them on the next run.
- `voice` installs the voice only when it was chosen, and removes it otherwise. It also runs again when the voice
  presets, models or vocabulary in `manifests/` change.
- `files` runs again when anything under `bin/`, `pi-agent/` or `cartridges/` changes.
- `packages` runs again when the package lists in `manifests/` change.
- `lookup` checks first that its tools compile against libzim and Xapian, and installs those libraries when they
  are missing. It runs again until all of its tools are built, and whenever their sources change.
- When voice is on, `verify` also runs `ency-voice selftest`.
- Every run ends with a lookup report: the archives the lookup can search, and a warning when the search tools or a
  Wikipedia archive are missing.
- Finished steps are recorded in `~/.local/state/encyclopidia/state`, so re-running `install.sh` resumes after a
  failure.
- To redo a step, delete its line from that file.
- The log is `~/.local/state/encyclopidia/install.log`.

Everything installs to the same places as on the original machine, so all the scripts work unchanged:
- `~/.local/share/cartridges`
- `~/.pi/agent`
- `~/.local/bin`
- `~/.local/share/llm-models`
- `~/.local/opt/llama.cpp-<tag>`

Machine-specific paths are in `~/.config/encyclopidia/env`, which `qwen-server`, `pi-local` and the lookup read.
The lookup's reranker and query embedder run on the same llama.cpp build and device as the assistant (`LLAMA_DIR`,
`LLAMA_DEVICE`).

Start it with `pi-local`.

### Changing the books later
Edit `BOOKS_DIR`/`KIWIX_DIR` in the answers file (or re-run the wizard) and run `./install.sh --config FILE`: the
symlinks under the data folder are brought in line with the new selection, and links to books outside the selected
folder are left alone. `lookup-build all` treats an existing `bk` index as current, so after adding or removing books
refresh it explicitly:

```bash
LOOKUP_BOOKS=~/encyclopidia-data ~/.local/share/cartridges/lookup/bin/lookup-build pass bk
# then, as printed at the end of the install: publish bk, embed bk, publish bk
```

## Profiles
- When there is enough memory for them, the four original models get the original hand-tuned 4 GB profiles
  (`templates/profiles/`).
- Every other model, or less memory, gets a generated profile (`templates/generic.conf.in`):
  - full offload at 24K context when the model fits;
  - otherwise partial `n-gpu-layers` at 8K context.
- Tune the result in `~/.local/share/llm-models/profiles/<slot>.conf`.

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
