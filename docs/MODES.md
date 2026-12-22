# Modes and packs

Every prompt to COS runs in one of six modes. A mode sets how long the model thinks, how it samples, how much it
searches and how it answers. Knowledge about a language or domain comes from **packs**, which load in any mode when
a prompt needs them. The code is `pi-agent/extensions/cartridges.ts`; the definitions are in `cartridges/`.

## The modes

| mode | for | thinking: first step / after a tool / after a failed tool | sampling | searches per prompt |
|---|---|---|---|---|
| quick | facts, small talk, desktop commands; the default | off / off / off | temperature 0.3, top_p 0.8, at most 1,024 output tokens | 2 |
| research | careful, thorough, cited reports | 4,096 / 1,024 / 1,024 | temperature 0.6, top_p 0.95 | 30 |
| design | creative work: options, names, stories, architectures | 2,048 / 512 / 512 | temperature 1.0, top_p 0.95, presence penalty 1.0 | 10 |
| math | exact maths, computed with SymPy and checked | 3,072 / 512 / 1,024 | temperature 0.6, top_p 0.95 | 10 |
| coding | code in any language, verified by running it | 2,048 / off / 512 | temperature 0.6, top_p 0.95 | 10 |
| train | improving COS from the person's feedback: rules first, adapters last | 1,024 / 256 / 512 | temperature 0.6, top_p 0.95, at most 4,096 output tokens | 4 |

Thinking budgets are halved when `COS_TIER` is `cpu` or `igpu`. Pi's own thinking level "off" always wins.
`/temperature` sets one temperature for every mode. A request without tools (a compaction summary) runs with thinking
off. "Searches" counts `lookup` and `kb_search` calls; loop-guard asks for the answer after the cap.

Each mode's `PROMPT.md` says how to work in it. Quick looks every fact up (`web_search` when it is in the tool list,
otherwise `lookup`), answers in at most four sentences and ends with links. Research keeps sub-questions in NOTES.md,
wants two independent sources per key claim and writes a structured report. Design gives two to four options and a
recommendation. Math computes with `pyrun` and checks a second way. Coding verifies the code and a test of it.
Train summarises the feedback, proposes and tests rules, and trains an adapter only when a rule cannot express the
preference. Its tools (`rule_test`, `job_run`, `deploy` and others, which run `cos-train`) are offered in
the train mode only; see [TRAINING.md](TRAINING.md).

## How a prompt gets its mode

1. A mode pinned with `/mode research` (also `quick`, `design`, `math`, `code`, `train`) applies to every prompt until
   `/mode auto`; `COS_MODE=research` in the environment pins it from the start of a session. `/quick PROMPT`,
   `/research PROMPT`, `/design PROMPT`, `/math PROMPT`, `/code PROMPT` and `/train PROMPT` apply to one prompt; the prompt after it is
   routed afresh. These commands start their prompt after they return, so `cos -p` and `cos --mode json` end before it
   runs: such runs use `COS_MODE` (cos-job does).
2. Otherwise each mode scores one point per trigger regex its `cartridge.json` lists that matches the prompt. Each
   matching pack adds half a point per match to its own mode (`"mode"` in the pack). "quickly", "briefly", "tl;dr",
   "look up" and the other `explicit` patterns of quick add a point to quick. The highest score wins; a tie goes to
   train, then research, design, math, coding, quick. Train's triggers are narrow ("my feedback", "rule-3", "train an
   adapter", "job-2"): a question about training models in general, or about feedback in a circuit, is not train.
3. Research, design, math, coding and train are sticky: a follow-up that matches nothing, or matches only quick's fact
   patterns, stays in the mode. Explicit quick words or a desktop command leave it. Quick is not sticky.

`tests/data/mode_routing.tsv` holds labelled prompts; `tests/modes.test.ts` requires 95% of them to get their mode and
95% their packs.

## Packs

| pack | folder | own mode | for |
|---|---|---|---|
| c99 | `cartridges/packs/c99` | coding | C99, ESP32 and ESP-IDF, FreeRTOS |
| asm-x86 | `cartridges/packs/asm-x86` | coding | x86-64 assembly, System V ABI |
| asm-riscv | `cartridges/packs/asm-riscv` | coding | RISC-V assembly (ESP32-C3, RV64) |
| asm-xtensa | `cartridges/packs/asm-xtensa` | coding | Xtensa assembly (ESP32), windowed ABI |
| electronics | `cartridges/packs/electronics` | math | circuits, part values and ratings |
| desktop | `cartridges/desktop` | quick | apps, media, volume, brightness, reminders |

A pack loads on two trigger matches, or on one in any mode but quick and in its own mode. The desktop pack is
`strict`: one match counts only when no mode trigger matched, so "who was the first person to google something" gets
no desktop notes. At most two packs load; a follow-up in the same mode with no pack match keeps the packs it had.
Each pack has `PROMPT.md` (its procedure and rules), `cards/` (reference notes that `kb_search` ranks first),
`evals/` (cart-eval questions) and a `casebook/` of verified solutions that the agent writes and kb indexes.

## What the model sees

The tool list and the system prompt are the same for the whole session; the system prompt changes only when a
training rule is activated or retired (docs/TRAINING.md). A mode's or pack's `PROMPT.md` is sent once
per session as a hidden note with the first prompt that needs it, and again after compaction; a later change back to
a mode gets a one-line note. `notes-first.ts` places these notes just before the question they came with.
`CART_DOCTRINE=0` sends no notes. The footer shows the mode and packs, for example `mode: coding · c99`.

This matters for speed: the model server reuses the conversation it already read only while every new request starts
with the previous one. The profiles use `templates/chat/qwen3.5.jinja`, the model's own chat template with one change:
every assistant message keeps its reasoning, so a new question or a hidden note only appends. They keep 12 context
checkpoints (6 with less than 14 GiB of RAM), at least 1,024 tokens apart, for folds of old tool output.

## Adding a pack

1. Make `cartridges/packs/<id>/cartridge.json`:
   `{ "id": "<id>", "kind": "pack", "title": "...", "kbModule": "<id>", "mode": "coding", "triggers": ["regex", ...] }`.
   Triggers are case-insensitive JavaScript regular expressions.
2. Write `PROMPT.md`, starting with `[Notes for ...]`, and add `cards/*.md` and `evals/core.jsonl` as the other packs do.
3. Add labelled prompts to `tests/data/mode_routing.tsv` and the pack to `PACKS` in `cartridges/bin/cart-eval`, then run
   `tests/run.sh`.

## Measuring

- `~/.local/state/cos/requests.jsonl` gets one line per model request: time, session, mode, packs, purpose (turn,
  tool or summary), message count and a hash of the tools and system message. `COS_REQUEST_LOG=0` turns it off.
- `cartridges/bench/cache_report.py` reads the server log and that file: prompt tokens read and reused per request,
  every re-read of 2,000 tokens or more, and the same totals priced at CPU speed.
- `cart-eval --module quick` (or any mode or pack; repeat `--module` for several) runs that module's eval set
  through the full agent. Quick items check the fact and that the reply links a source; research items check key
  points, at least four `[n]` citations and two links; design items check two to four options, strengths and
  weaknesses, and a recommendation. `cart-eval --help` lists the check types.
