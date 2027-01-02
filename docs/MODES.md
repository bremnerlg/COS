# Modes and packs

Every prompt to COS runs in one of five modes. A mode sets how long the model thinks, how it samples, how much it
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

Thinking budgets are halved when `COS_TIER` is `cpu` or `igpu`. Pi's own thinking level "off" always wins.
`/temperature` sets one temperature for every mode. A request without tools (a compaction summary) runs with thinking
off. "Searches" counts `lookup` and `kb_search` calls; loop-guard asks for the answer after the cap.

Each mode's `PROMPT.md` says how to work in it. Quick looks every fact up (`web_search` when it is in the tool list,
otherwise `lookup`), answers in at most four sentences and ends with links to what the search returned; small talk gets
a sentence in reply, with no search and no sources. When the web search is rate-limited (Exa's free search, which
Omarchy's `web_search` uses without a key, runs out), loop-guard turns `web_search` off for 15 minutes and points the
model to the downloaded material instead: `lookup` (the Wikipedia and Stack Exchange copies) and `kb_search` (your
notes, books and documentation). `web_fetch` keeps working. Research keeps sub-questions in NOTES.md, wants two
independent sources per key claim and writes a structured report. Design gives two to four options and a recommendation.
Math computes with `pyrun` and checks a second way. Coding verifies the code and a test of it. Teaching COS your
preferences is not a mode: the `/train` command does it (see [TRAINING.md](TRAINING.md)).

## How a prompt gets its mode

1. A mode pinned with `/mode research` (also `quick`, `design`, `math`, `code`) applies to every prompt until
   `/mode auto`; `COS_MODE=research` in the environment pins it from the start of a session. `/quick PROMPT`,
   `/research PROMPT`, `/design PROMPT`, `/math PROMPT` and `/code PROMPT` apply to one prompt; the prompt after it is
   routed afresh. These commands start their prompt after they return, so `cos -p` and `cos --mode json` end before it
   runs: such runs use `COS_MODE` (cos-job does).
2. Otherwise each mode scores one point per trigger regex its `cartridge.json` lists that matches the prompt. Each
   matching pack adds half a point per match to its own mode (`"mode"` in the pack). "quickly", "briefly", "tl;dr",
   "look up" and the other `explicit` patterns of quick add a point to quick. The highest score wins; a tie goes to
   research, then design, math, coding, quick.
3. Research, design, math and coding are sticky: a follow-up that matches nothing, or matches only quick's fact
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

The tool list and the system prompt are the same for the whole session; the system prompt changes only when a training
rule is activated or retired (docs/TRAINING.md). A mode's or pack's `PROMPT.md` is sent once per session as a hidden
note with the first prompt that needs it, and again after compaction; a later change back to a mode gets a one-line
note. `notes-first.ts` places these notes just before the question they came with. A sentence of a reply that recites
the instructions (8 or more words in a row of the system prompt or a note) is taken out before the reply is stored, so
later replies cannot copy it; a reply that is nothing but instructions is sent back once with the question to answer. An
ANSWER: line that only repeats a reply to a message that asks nothing ("thanks", "ok") is left out of the stored reply
the same way, or the model puts one on every later reply. None of the three happens when the question was about COS
itself. A run that ends with no answer is sent back once too: a reply with no words but the form of address your rules
ask for (a bare "Sir."), or a run that stopped on a tool call. So is a reply that lists sources when nothing was
searched for the message and neither an earlier search nor the system prompt (which names the files the instructions
came from) holds them (`lookup/index.ts`): the model searches, or answers again without a source list. Only the last
reply of a run is checked: a reply that a prompt typed meanwhile followed in the same run is not. A prompt typed or
dictated while COS is still answering joins the running answer: it is routed when it starts, with any notes it needs,
and gets its own search allowance and final checks. `CART_DOCTRINE=0` sends no notes. The footer shows the mode and
packs, for example `mode: coding · c99`.

This matters for speed: the model server reuses the conversation it already read only while every new request starts
with the previous one. The profiles use `templates/chat/qwen3.5.jinja`, the model's own chat template with one change:
every assistant message keeps its reasoning, so a new question or a hidden note only appends. They keep 12 context
checkpoints (6 with less than 14 GiB of RAM), at least 1,024 tokens apart, for folds of old tool output.

## Lookup strictness

**Options › Lookup & sources › Strictness** sets how hard the assistant checks facts: Off, Low, Medium (the default)
or Absolute certainty. The rule on checking facts is not in the system prompt: AGENTS.md says to follow the latest
hidden `[Checking: ...]` note, and `cartridges.ts` sends the level's note (`cartridges/checking/LEVEL.md`) with the
first prompt, again after compaction, and the new level's note after a change. It is sent with mode notes off too, so
the system prompt and the tool list never change with the level. It is the one place that says how much to search:
the mode notes say what a reply looks like and where to search, and the tool descriptions say what each tool does,
so no two instructions disagree about checking.

| Level | The note says | Searches per prompt | Final checks (`lookup/index.ts`) | The library's engine (`lk/conf.py` `LEVELS`) |
|---|---|---|---|---|
| Off | Answer from what you know; search only when asked | the mode's cap | none | as Medium when called |
| Low | Look up the one central fact | at most 2 | numbers only | 5 pages, 6 passages, 3 jurors, no second search, a stronger sufficiency bar (0.6) |
| Medium | Every fact from a tool result (COS's rule before the levels, word for word) | the mode's cap | numbers, names, sources | the tuned values (`T`) |
| Absolute certainty | Search each claim; two independent sources; mark a single-source claim | twice the mode's, at least 20; thinks first | Medium's and the claim check | 12 pages, 10 passages, 7 jurors, stronger sufficiency (0.85) and support (0.60), a second search sooner |

**The claim check** (Absolute certainty; `lookup check`, `lk/check.py`): after the reply, the model lists its
checkable claims (at most **Most claims checked**, 12). Each one is searched as a question would be, and each page found
(four at most) is asked whether it states the claim, or else contradicts it. Pages that state it count once per source
family and title; the conversation's own lookup results count as one more when they state it and name none of those
pages. Two or more: confirmed. One: single source. None: unsupported. A contradicting page: conflict. The findings go
back to the model in the same one continuation as the other final checks: single-source claims are kept and marked
"(single source: [n])", unsupported ones removed or corrected, conflicts stated with what each source says. The status
line shows "checking claim 3 of 7".

`LOOKUP_STRICTNESS=low|medium|absolute` sets the engine's level for one command (the evaluations:
`python3 -m lk.evals wiki30 --split tune --tag -low` with it set).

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
