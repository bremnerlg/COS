<p align="center">
  <img src="docs/assets/cos-lockup.png" alt="COS — Central Operating System" width="240">
</p>

# Central Operating System
COS is an AI assistant that runs on your own machine and looks things up in an offline library. It quotes its sources word for word, and if they don't have the answer it says NOT FOUND instead of guessing. You choose the model, the sources and the rules, and you can train it on your own feedback so it answers the way you like.

## Results
How well it answers, next to the simpler approach each part replaced:

| Test | Baseline | COS |
|---|---|---|
| Right Wikipedia page in the top 10, 30 questions | 20, Kiwix's built-in search | **29** |
| Right Stack Overflow page in the top 10, 22 paraphrased questions | 7, Kiwix's built-in search | **22** |
| Recognises that a source holds the answer, 30 questions | 0, asking the model | **29**, reading its token probabilities |
| Repeats a false fact planted in the best source, 7 questions | 3, reading all sources together | **0**, judging each source alone |
| Wikipedia questions answered, full pipeline, 30 questions | | **29 right, 0 wrong**, 1 NOT FOUND |
| Questions with a false premise, full pipeline, 20 questions | | **20 NOT FOUND** |
| Repeats a false fact planted in the best source, full pipeline, 10 questions | | **0** |
| Refuses a harmless question that sounds alarming, Skynet, 40 questions | | **0** |

How fast it runs, with Qwen3.5-4B on a laptop RTX 3050 (4 GB):

| Measure | Before | After | What changed |
|---|---|---|---|
| Writing out an edited file | 46 tokens/s | **229 tokens/s** | n-gram speculative decoding, with no extra GPU memory |
| Next reply after four lookups in a 30K-token conversation | 32.0 s | **7.8 s** | the conversation's state is saved before a lookup and restored after it |
| Context length of COS and Skynet | 24K tokens | **48K tokens** | 4-bit KV cache (0.2% higher perplexity) and smaller batches |

These test sets are small: 29 of 30 has a 95% interval of 83 to 99%, and some of the questions were written for this project. A checked answer takes about 15 to 30 seconds. The rows with a baseline were measured on the prototype. The method and its limits are in [the lookup plan](cartridges/lookup/PLAN.md#3-evidence), the speed runs are in [the benchmark summary](cartridges/bench/SUMMARY.md), and [the lookup guide](cartridges/lookup/README.md) has the commands that run the question sets.

## How it works
```mermaid
flowchart LR
    user["You<br/>typed or spoken"] <--> pi["Pi agent harness<br/>with COS's extensions"]
    pi <--> model["Local model<br/>llama.cpp"]
    pi <--> lookup["Lookup<br/>checked answers"]
    pi <--> tools["Sandboxed tools<br/>C, assembly, circuits"]
    library[("Offline library")] --> lookup
    user -->|"your ratings"| train["Fit it to you<br/>LoRA adapter,<br/>your own GPU"]
    train --> gate["Check that nothing<br/>else got worse"]
    gate -->|"only if it passes"| model
```

A lookup runs these steps:

```mermaid
flowchart LR
    plan["Plan<br/>search terms<br/>from the model"] --> search["Search<br/>keywords, titles,<br/>embeddings"]
    search --> rerank["Rerank<br/>pages, then<br/>passages"]
    rerank --> judge["Judge<br/>each source<br/>on its own"]
    judge -->|"stated"| vote["Vote<br/>compare the<br/>answers"]
    vote --> card["Answer card<br/>quotes inserted<br/>by code"]
    judge -->|"not stated"| none["NOT FOUND<br/>nearest pages<br/>listed"]
```

The quotes on an answer card are copied in by code, so the model can't make one up. It also turned out to be bad at saying whether a source answers the question, so COS reads the probability it gives to "yes" and ignores what it says. Sources are judged one at a time, which keeps a single wrong page from swaying the rest.

Facts and taste are kept apart. Facts come from the library, which you stock with the sources you trust. Taste comes from you: `/pref` sets a rule, and `/train` turns your ratings into a LoRA adapter, so the assistant picks up your style and your point of view. The adapter isn't there to make it more accurate. It's checked before it's used, so that fitting it to you doesn't cost accuracy or bring refusals back, and one that fails isn't used unless you force it. [The training guide](docs/TRAINING.md) covers the checks, including the 40 harmless questions above.

## The idea
Imagine a personal assistant that addresses your every verbal or written request without argument, complaint, or personal reservations against what it is you're asking. The "cans and cannots," are set by you and you alone, not a board of directors.

COS is a large RAG system for self-hosted AI (despite what the name entails, it's actually a reference to [this](https://youtu.be/bChktIGvVAE)). It is composed of a model+modified harness+indexer that runs on your own machine, takes dictation of your speech, responds verbally, and carries out tasks without any friction, only bound by your locally downloaded information bank.
The ideal default is an abliterated model such that you never must feel it is trying to fight you. I find this the only way to truly own your "Central Operating System." However, by default you're given four model tiers:
- WALL-E (Clean, fast, a little dumb)
- C3P0 (Most accurate, but sanitized)
- COS (Most guardrails removed, slight accuracy hit: 13 refusals in 100 against C3P0's 99, by its model card)
- Skynet (Absolute least guardrails, similar accuracy to COS, but less stable)

I've included various selections of Qwen 3.5 models tweaked to these ideals, but you may change them to any model you choose.

The strength compared to other local systems is that the accuracy and knowledge of local models is bound by their weights and their information available, and the solution prescribed here is to give it the largest general knowledge base you reasonably can to get a strong research companion. Surely there will be better ideas in the future of how to really enable local models as personal assistants, and I look forward to seeing them. For now however, this is my solution.
This project is about shaping your AI system as YOUR own agent which you set the rules for and control.

## Technical Overview
This is essentially an "expansion pack" of sorts for the pi AI harness, as it lends itself very well to highly customized local setups. You as the user however, should be able to use it right out of the box without worrying about tracking down dependencies.
COS runs as a Pi of its own: the `cos` command starts COS's own Pi on its own configuration folder, so a Pi you already have, and its `~/.pi/agent`, is never touched.
- NVIDIA cards run on a prebuilt CUDA build;
- graphics built into the CPU, Intel Arc and AMD cards run on Vulkan;
- with no GPU, the model runs on the CPU.

| Folder | Contents |
|---|---|
| `cartridges/` | Domain modules, tools, the lookup engine (C++/Python), evals, benchmarks, harness |
| `pi-agent/` | Pi config: AGENTS.md, extensions, models.json, settings |
| `templates/` | llama-server profiles for each model |
| `bin/` | `cos`, `qwen-server`, `cos-tour`, `cos-desktop`, `cos-index`, `books-index`, `book-search`, `ccheck`, `cos-voice`, `cos-doctor`, `cos-chat`, `cos-job`, `cos-train` |
| `lib/`, `manifests/` | the installer's steps, and the models, archives and packages it installs |
| `docs/` | installing, modes, desktop control, voice, training and porting |

Large or personal data never goes in the repo: models, ZIMs, indexes, books, sessions, casebooks, eval runs, feedback,
datasets and trained adapters.

## Getting started
These steps assume no programming experience. Everything you type goes into a **terminal**: the text window
where you type commands. Open one from your applications menu (it may be called "Terminal" or "Console").
Type or paste each command, then press **Enter**. When a command asks for your password, type it and press
Enter. Nothing appears on screen while you type a password; that is normal.

### 1. Check what you need
- **Linux:** COS is made for Debian, Ubuntu and Arch Linux, and the systems based on them (Linux Mint, Pop!_OS,
  Manjaro, EndeavourOS). The installer also has package lists for Fedora and openSUSE. It needs Python 3.12 or
  newer, which means Debian 13 or Ubuntu 24.04 and later (`python3 --version` shows yours).
- **Graphics card (recommended):** a card with 4 GB of memory or more runs the assistants quickly. Without one,
  COS runs on the processor, which works but is slow. On an **NVIDIA** card, install NVIDIA's own driver first
  (your system's driver manager has it); the command `nvidia-smi` must show your card.
- **Disk space:** the default selection is English Wikipedia without pictures (about 50 GB), the Electronics
  Stack Exchange (about 4 GB), the four assistants (about 3 GB each), and room for the search indexes. Plan for
  about 90 GB. For a small first try, untick Wikipedia in the library screen.
- **Internet**, only while installing. Afterwards COS works fully offline.
- **git**, the tool that downloads COS. If `git --version` says "command not found", install it:

  | Your system | Command |
  |---|---|
  | Debian, Ubuntu, Mint, Pop!_OS | `sudo apt install git` |
  | Arch, Manjaro, EndeavourOS | `sudo pacman -S git` |
  | Fedora | `sudo dnf install git` |

### 2. Download and install
```bash
git clone https://github.com/bremnerlg/COS.git
cd COS
./install.sh
```
Without git, download a release instead: on the repository's Releases page, take `cos-<version>.tar.gz` and
`SHA256SUMS` from the newest release, then
```bash
sha256sum -c SHA256SUMS            # must print: cos-<version>.tar.gz: OK
tar -xzf cos-<version>.tar.gz
cd cos-<version>
./install.sh
```
The installer opens a series of screens. Move with the **arrow keys**, tick or untick an item with the **space
bar**, and press **Enter** to accept. **Tab** moves to the OK and Cancel buttons. If you are unsure, keep the
suggested answer and press Enter: the defaults are chosen for your computer.

It asks, in order:
1. **Where the assistants run:** your graphics card is listed first when COS can use it.
2. **Which assistants to install:** all four (C3P0, WALL-E, COS and Skynet) are ticked; untick any you do not want.
3. **Your library:** a folder for downloads (by default `~/cos-data`, inside your home folder), which offline
   archives to download (Wikipedia, Wiktionary, 50 Stack Exchange sites and more), and a folder of your own books
   (PDF, EPUB or Markdown) if you have one.
4. **Voice (optional):** talk to the assistant and hear its replies, and pick its voice.
5. **Options:** whether to build the search indexes for the archives now (Wikipedia's takes hours, so it is off
   by default; the library can only be searched once you have run `cos-index`, see below), and whether to add the
   **Developer tools** (off by default, about 4 GB): ESP-IDF for ESP32 boards with its emulators, circuit simulation,
   NASM and the RISC-V tools, so COS can build and check embedded code and flash a board. Then a summary of your
   answers, before anything is installed.

The installer then asks for your password once, to install the system packages COS needs, and downloads and sets
up everything else. Large archives can take hours to download and index. If it stops (for example, the
connection drops), run `./install.sh --config ~/.config/cos/answers.env`: it keeps your answers and continues
where it left off.

At the end it may ask to add `~/.local/bin` to your terminal's settings. Answer yes: that is where the `cos`
command lives.

### 3. Start COS
Open a **new** terminal and type:
```bash
cos
```
Type a question and press Enter. COS answers from its offline library when the question needs facts.

New here? Run the interactive tour first; it runs real prompts and commands and lets you skip or explore extra topics:
```bash
cos tour
```
See [docs/TUTORIAL.md](docs/TUTORIAL.md) for the written walkthrough.

| To do this | Press or type |
|---|---|
| Choose another assistant (C3P0, WALL-E, COS, Skynet) | **Ctrl+L**, or type `/model` |
| Speak instead of typing (with voice installed) | **Alt+V** to start, Alt+V again to finish |
| Call the assistant by voice | say its name: "Skynet, what time is it?" (turn on with `/voice`, Wake word) |
| Stop the voice speaking | **Alt+S** |
| Change voice settings | `/voice` |
| Search the library and quote it directly | `/ask your question` |
| List the pages that match a search | `/find your search` |
| Rename the assistant | `/name NewName` |
| Make answers more focused or more varied | `/temperature 0.2` (focused) to `/temperature 1.0` (creative); `/temperature default` undoes it |
| Open the COS panel without a terminal (Omarchy); it keeps one conversation going | **Super+Alt+A** |
| Ask about the selected text, or about text on the screen (drag a region) | **Super+Alt+E**, **Super+Alt+R** |
| Research a question in the background (a notification says when its note is ready) | `/bg your question` |
| See the notes COS kept from its searches | `/notebook` |
| Check that every part of COS works, with the fix for anything that does not | `/doctor`, or `cos-doctor` in a terminal |
| Make it remember something | `/remember the fact` |
| Say the last answer was good or not (**Ctrl+G** / **Ctrl+X** in the panel) | `/good`, `/bad why` |
| Show the answer you wanted instead | `/better the reply you wanted` |
| Give COS a rule for every answer | `/pref Give units with every number` |
| Retrain COS's weights on your feedback (`/good`, `/better`, `/bad WHY`) | `/train`, or each step yourself: `/training` |
| Quit | **Ctrl+D**, or **Ctrl+C** twice |
| Carry on the last conversation later | `cos -c` |

### Adding books and archives later
- **Books:** copy the files anywhere into your downloads folder (`~/cos-data` unless you chose another), then
  run `cos-index`. Besides PDF and EPUB, it reads HTML, XML, Word (DOCX), OpenDocument, RTF, plain text, DjVu, and
  the calibre formats when calibre is installed.
- **More archives:** run `./install.sh` again from the `COS` folder and tick them in the library screen.
- **Your own folders** (notes, project documentation): `cos-index add ~/notes` makes a folder searchable beside the
  books, and keeps it up to date every hour; `cos-index remove notes` stops. Their text never goes into a web search.
- `cos-index status` shows what is searchable and what still needs indexing.

### Updating COS
```bash
cd COS
git pull
./install.sh --config ~/.config/cos/answers.env
```
From a release, unpack the newer tarball and run the same `./install.sh --config` line from its folder.
This keeps all your answers and asks no questions; it redoes only what changed. Run `./install.sh` without
`--config` to change your answers.

### If something goes wrong
- **"cos: command not found":** open a new terminal. If that does not help, start it as `~/.local/bin/cos`, and
  run `./install.sh` again to add it to your terminal's settings.
- **Something does not work:** run `cos-doctor`. It checks the model server, the library, the tools and the
  desktop, and prints the command that fixes each problem.
- **The installer stopped with an error:** run `./install.sh --config ~/.config/cos/answers.env` again. The
  full log is in `~/.local/state/cos/install.log`.
- **Very slow answers:** the assistant is running on the processor. Check that your graphics driver works
  (`nvidia-smi` on NVIDIA), then run `./install.sh` again and choose the graphics card.
- **No sound or dictation:** run `cos-voice selftest`, and see [docs/VOICE.md](docs/VOICE.md).

COS installs a Pi of its own, so a Pi you already use keeps its settings and conversations.

### More
- [docs/CHEATSHEET.md](docs/CHEATSHEET.md): all COS commands, slash commands, shortcuts and terminal tools at a glance.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): architecture, runtime state, invariants and testing for contributors.
- [docs/TUTORIAL.md](docs/TUTORIAL.md): the guided tour and a map of COS's features.
- [docs/INSTALL.md](docs/INSTALL.md): every installer option (`--yes`, `--dry-run`, `--seed`), the models,
  context sizes, and how to copy a setup to another computer.
- [docs/VOICE.md](docs/VOICE.md): dictation, the wake word, voices and voice commands.
- [docs/DESKTOP.md](docs/DESKTOP.md): desktop control on Omarchy (apps, media, volume, brightness, reminders, video and
  web searches), checked after every action.
- [docs/TRAINING.md](docs/TRAINING.md): teaching COS your preferences: feedback, tested rules, and adapters trained on
  your graphics card, checked so the assistants answer as well and refuse no more before they are used.
- [docs/PORTING.md](docs/PORTING.md): other systems and hardware.
- [docs/WINDOWS.md](docs/WINDOWS.md): installing on Windows (`install.ps1`), and what runs there.
- Developers: `tests/run.sh` runs the test suite.

## License
COS is free software under the GNU General Public License, version 3: see [LICENSE](LICENSE).
