# Cartridge agent: local Qwen3.5-4B with modes and packs

One resident model (Qwen3.5-4B on the RTX 3050) working in six modes (quick, research, design, math, coding, train) with
packs of notes for C99/ESP32, x86-64, RISC-V and Xtensa assembly, electronics and the desktop. Accuracy comes from
three things the 4B model cannot do alone: looking facts up (your books, the ESP-IDF v6.1 docs, the ISA manuals) and
checking its work with real tools (compilers, assemblers, ESP32/ESP32-C3 emulators, SymPy, ngspice).

## Daily use
    cos                         # in any project folder: starts the model server if needed, opens COS's Pi
Ask normally: each prompt gets a mode and the packs it needs (docs/MODES.md); every tool and every source (books,
ESP-IDF docs, cards, Wikipedia, Stack Exchange) is always available. In Pi:
    /mode research              # pin a mode (quick, research, design, math, code, train); /mode auto lets prompts choose
    /code PROMPT                # one prompt in a mode (also /quick, /research, /design, /math)
    /model                      # Normal (core) | Normal (fast: 2x code/maths) | Abliterated | Ultra-abliterated:
                                # picking one switches the model server (footer shows "model: <profile>")
    /doctor                     # every part checked, with the fix for each problem (cos-doctor in a shell)
    /bg QUESTION                # research in the background (cos-job); the answer becomes a notebook note
    /notebook                   # notes kept from cited searches, newest first; /notebook forget N deletes one
    /good, /bad WHY, /better R  # rate the last answer (train/: feedback for rules and adapters, docs/TRAINING.md)
    /pref RULE                  # a rule for every answer, tested before it is used; /feedback lists the records
    /train                      # retrain the weights from your feedback (fix, train, evaluate, deploy if it passed)
    /training STEP              # any training step, run directly (/training lists them: draft, test, dataset, eval, ...)
The mode's and packs' PROMPT.md are sent as hidden notes (CART_DOCTRINE=0 cos turns that off).

## Model server (qwen-server)
    qwen-server status | start | stop | restart | log
    qwen-server profiles        # core (default), fast (IQ4_XS + MTP: ~2x code/maths), abl (abliterated, fewer refusals,
                                # slightly less accurate), uabl (ultra-abliterated: fewest refusals, least accurate)
    qwen-server switch fast     # or pick the model with /model in Pi
- If it fails to start, it names the programs holding GPU memory (Steam's web helper caused the original
  crash): close them or use a smaller profile. The server unloads itself after 30 idle minutes.
- Profiles live in ~/.local/share/llm-models/profiles/*.conf (one llama-server flag per line).
- The server answers only requests that carry the key in ~/.config/cos/server.key (made at its first start, readable
  by you alone), so a web page cannot use it; COS's own programs send it, and /health needs no key.

## Tools the agent uses (also usable from your shell; in ~/.local/share/cartridges/bin)
| tool | what it does |
|---|---|
| kb search "q" [--mod m] / kb page T N | ranked search of your books + ESP-IDF v6.1 docs + verified cards, with page citations (--mod only boosts) |
| esp-reg NAME [--chip esp32c3] | ESP32-family register address and bit fields from the ESP-IDF headers |
| isa x86\|xtensa\|riscv MNEMONIC | exact instruction entry from the Intel SDM / Xtensa ISA RM / RISC-V manual |
| verify FILE [TEST.c] | compile/assemble/run/simulate: C (strict C99 + sanitizers), .S (x86-64 native, RV32 on emulated ESP32-C3, Xtensa on emulated ESP32, RV64 via qemu-user), .py, .cir |
| asm-explain ARCH 'C code' | the assembly gcc generates (local Compiler Explorer) |
| ccheck / crun / asm-run | the individual checkers behind verify |
| esp-board ports\|build\|describe\|flash\|monitor | an ESP-IDF project on a USB board: build (errors only), flash, and the serial output with crash backtraces decoded; the agent's esp_board asks before flashing |
| ecalc ... | electronics calculator (Ohm, LED, dividers, RC/LC, E-series, dB, ADC) |
| pyrun FILE.py / mcheck A B | sandboxed SymPy/NumPy/SciPy/NetworkX/Z3 scripts; maths answer equality |
| vote "problem" | optional: re-solve a maths problem 4x with the model and report the majority (only on request) |
Model-written code always runs inside a sandbox (bubblewrap, or an AppContainer on Windows): no network, home folder hidden, time/memory limits.

## Your books
Books live under the data folder chosen in the installer (LOOKUP_BOOKS in ~/.config/cos/env), in any subfolder and
any format docs/INSTALL.md lists (PDF, EPUB, HTML, XML, DOCX, ODT, RTF, text, DjVu, calibre formats). After adding books:
    books-index && library-map   # extract new or changed books and re-index them for kb, then refresh the
                                 # library map in ~/.local/share/cos/agent/AGENTS.md
Your own folders join them with `cos-index add DIR`, and answers found by searching are kept in the books folder's
"COS notebook" (docs/INSTALL.md, Your books).

## Where things are
- Modes: ~/.local/share/cartridges/<mode>/ and packs: ~/.local/share/cartridges/packs/<id>/ (cartridge.json =
  triggers and settings, PROMPT.md = procedure, cards/ = verified reference notes, evals/ = test questions,
  casebook/ = verified past solutions it learns from)
- Pi configuration: ~/.local/share/cos/agent/ (AGENTS.md, extensions/, models.json, settings.json; no skills)
- Server profiles: ~/.local/share/llm-models/profiles/; models: ~/.local/share/llm-models/

## Checking that everything works
    cart-selftest                         # every verifier accepts good and rejects bad samples
    cart-eval --quick                     # 43 scored questions through the full agent (~2 h on a 4 GB GPU)
    cart-eval --quick --set holdout       # 22 questions not covered by the cards
    cart-eval --quick --snapshot DIR      # evaluate a configuration folder (AGENTS.md, extensions/, cartridges/)
    cart-eval --quick --agent-dir DIR     # run on another Pi folder, to compare two configurations

## Developer tools
ESP-IDF with its QEMU (esp_reg, esp_board, the ESP-IDF docs in kb, Xtensa and RISC-V checks on emulated chips),
ngspice, RV64 programs and NASM-syntax x86 come with the installer's Developer tools tick (docs/INSTALL.md). Without
it those tools are not offered, and a check that needs one says so at once. Everything else works without them.
