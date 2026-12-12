# Cartridge agent: local Qwen3.5-4B with domain modules

One resident model (Qwen3.5-4B on the RTX 3050) plus swappable domain "cartridges" for C99/ESP32, x86-64,
RISC-V and Xtensa assembly, electronics and mathematics. Accuracy comes from three things the 4B model cannot
do alone: looking facts up (your books, the ESP-IDF v6.1 docs, the ISA manuals), checking its work with real
tools (compilers, assemblers, ESP32/ESP32-C3 emulators, SymPy, ngspice), and re-solving maths answers to vote.

## Daily use
    cos                         # in any project folder: starts the model server if needed, opens COS's Pi
Ask normally: there are no modes. Every tool and every source (books, ESP-IDF docs, cards, Wikipedia, Stack
Exchange) is always available; AGENTS.md holds the research playbook, the domain rules and the library map.
The topic is still detected invisibly for sampling, the accuracy gates and the casebook. In Pi:
    /model                      # Normal (core) | Normal (fast: 2x code/maths) | Abliterated | Ultra-abliterated:
                                # picking one switches the model server (footer shows "model: <profile>")
    /fast                       # skip the maths vote for the next question (faster, less checked)
The detected topic's PROMPT.md is injected as a hidden message (CART_DOCTRINE=0 cos turns that off).

## Model server (qwen-server)
    qwen-server status | start | stop | restart | log
    qwen-server profiles        # core (default), fast (IQ4_XS + MTP: ~2x code/maths), abl (abliterated, fewer refusals,
                                # slightly less accurate), uabl (ultra-abliterated: fewest refusals, least accurate)
    qwen-server switch fast     # or pick the model with /model in Pi
- If it fails to start, it names the programs holding GPU memory (Steam's web helper caused the original
  crash): close them or use a smaller profile. The server unloads itself after 30 idle minutes.
- Profiles live in ~/.local/share/llm-models/profiles/*.conf (one llama-server flag per line).

## Tools the agent uses (also usable from your shell; in ~/.local/share/cartridges/bin)
| tool | what it does |
|---|---|
| kb search "q" [--mod m] / kb page T N | ranked search of your books + ESP-IDF v6.1 docs + verified cards, with page citations (--mod only boosts) |
| esp-reg NAME [--chip esp32c3] | ESP32-family register address and bit fields from the ESP-IDF headers |
| isa x86\|xtensa\|riscv MNEMONIC | exact instruction entry from the Intel SDM / Xtensa ISA RM / RISC-V manual |
| verify FILE [TEST.c] | compile/assemble/run/simulate: C (strict C99 + sanitizers), .S (x86-64 native, RV32 on emulated ESP32-C3, Xtensa on emulated ESP32, RV64 via qemu-user), .py, .cir |
| asm-explain ARCH 'C code' | the assembly gcc generates (local Compiler Explorer) |
| ccheck / crun / asm-run | the individual checkers behind verify |
| ecalc ... | electronics calculator (Ohm, LED, dividers, RC/LC, E-series, dB, ADC) |
| pyrun FILE.py / mcheck A B | sandboxed SymPy/NumPy/SciPy/NetworkX/Z3 scripts; maths answer equality |
| vote "problem" | re-solve a maths problem 4x with the model and report the majority |
Model-written code always runs inside a bubblewrap sandbox: no network, home folder hidden, time/memory limits.

## Your books
Books live under the data folder chosen in the installer (LOOKUP_BOOKS in ~/.config/cos/env), in any subfolder and
any format docs/INSTALL.md lists (PDF, EPUB, HTML, XML, DOCX, ODT, RTF, text, DjVu, calibre formats). After adding books:
    books-index && library-map   # extract new or changed books and re-index them for kb, then refresh the
                                 # library map in ~/.local/share/cos/agent/AGENTS.md

## Where things are
- Cartridges: ~/.local/share/cartridges/<id>/ (cartridge.json = triggers/tools/settings, PROMPT.md = procedure,
  cards/ = verified reference notes, evals/ = test questions, casebook/ = verified past solutions it learns from)
- Pi configuration: ~/.local/share/cos/agent/ (AGENTS.md, extensions/, models.json, settings.json; no skills)
- Server profiles: ~/.local/share/llm-models/profiles/; models: ~/.local/share/llm-models/

## Checking that everything works
    cart-selftest                         # every verifier accepts good and rejects bad samples
    cart-eval --quick                     # 22 scored questions through the full agent (~30-40 min)
    cart-eval --quick --set holdout       # 22 questions not covered by the cards
    cart-eval --quick --snapshot DIR      # evaluate a configuration folder (AGENTS.md, extensions/, cartridges/)

## Optional system packages (one command, needs your password)
    sudo apt install -y ngspice qemu-user nasm cppcheck gdb-multiarch gcc-riscv64-linux-gnu libc6-dev-riscv64-cross
Enables circuit simulation (ngspice), RV64 programs, and NASM-syntax x86. Everything else works without them.
