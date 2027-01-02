# lookup: checked answers from your offline library

Searches the Kiwix archives (Wikipedia, Stack Overflow, Electronics / German / Spanish Stack Exchange), your books and
the ESP-IDF v6.1 docs, and answers only what the sources state, with verbatim quotes. The design and the
measurements behind it are in PLAN.md.

## Use it

In Pi:

| | |
|---|---|
| `/ask QUESTION` | checked answer card straight from the pipeline (the model does not rewrite it) |
| `/ask scope:bk QUESTION` | only some sources: `wp` Wikipedia, `so` Stack Overflow, `ee` Electronics SE, `de`, `es`, `bk` books |
| `/ask steps: QUESTION` | several facts combined ("how much deeper is X than Y", "capital of the country where Z happened") |
| `/find QUERY` | ranked pages only, a few seconds |
| `/why` | how the last answer was reached: plan, best pages, what each source said on its own |
| `/lookup status` / `/lookup stop` | helper services |

The model also has two tools, `lookup` and `lookup_open`, and the `lookup` cartridge sends general-knowledge
questions to them. If a reply after a lookup contains numbers that are in no lookup result, Pi asks the model once to
fix or remove them.

From the shell: `lookup ask|research|find|open|why|stats|status|start|stop` (see `lookup --help`).

## Speed

A lookup shares the model server with the Pi conversation. Qwen3.5 is a hybrid model: it can resume a prompt only
from a saved state, so a lookup's own prompts would otherwise force the next reply to read the whole conversation
again (about 30 s at 30K tokens). `lookup ask` and `lookup research` therefore park the conversation: they save the
server's slot to `$XDG_RUNTIME_DIR/qwen-server-slots/` (in RAM) before they start and restore it when they finish or
are cancelled, which takes about 0.1 s per 10K tokens. `qwen-server` starts the server with that folder. Each saved
state is about 430 MB and the folder is shared with the desktop: a lookup removes its file afterwards (also after a
failed save), and the files of lookups that were killed before their cleanup are removed by the next one.

When no source answers, a second search with new terms runs only if some source came close in the first round
(sufficiency at least `recover_suff`, 0.25). In the evals the second search never rescued a question below that, and
once took an answer from a novel; skipping it halves the time of a NOT FOUND (traps: 24 s to 9-13 s).

Every trace records the time of each stage (services, plan, search, passages, jury, recovery; for `research` also
decompose and combine), the model's calls and tokens, and the reranker's time. `lookup stats` prints the medians by
result and by stage from `~/.local/state/lookup/traces/log.jsonl`; `lookup why --short` shows them for the last answer.

## Reading an answer card

| Tier | Meaning |
|---|---|
| CONFIRMED | at least two independent pages say it, each checked on its own |
| SINGLE SOURCE | one page says it, checked |
| SUPPORTED | longer answer; every sentence was checked against the sources it cites; unsupported sentences were removed |
| CONFLICT / THE SOURCES DISAGREE | the sources give different answers; all are shown with their sources |
| DERIVED | `/ask steps:`: combined from verified steps, arithmetic done by code |
| NOT FOUND | no source states it; the nearest pages are listed. Nothing is guessed |

Quotes are inserted by code from the source text, never typed by the model. `<wp:Lake_Baikal#11>` style references
open the source: `lookup open wp:Lake_Baikal#11` or the `lookup_open` tool.

## Where things are

| What | Where |
|---|---|
| Indexes (shared, read-only) | `<source>/` with `manifest.json` in `LOOKUP_INDEX` (`~/.config/cos/env`; by default `index/` in the books folder) |
| Kiwix archives | `LOOKUP_ZIMS` (by default `kiwix/` in the books folder) |
| Code | `~/.local/share/cartridges/lookup/` (`lk/` Python, `src/` C++, `bin/`) |
| Pi extension | `pi-agent/extensions/lookup/index.ts` in the repo, installed at `~/.local/share/cos/agent/extensions/lookup/index.ts` |
| Models | `~/.local/share/llm-models/lookup/` (pinned in `manifests/lookup-models.tsv`, checked by `install.sh`) |
| Local state: logs, traces, scratch | `~/.local/state/lookup/` |
| Book classes (what counts as evidence) | `books-classes.tsv` |

The indexes hold no absolute paths and are keyed by archive UUID, so another machine with the same archives can use
them. If an archive is replaced, its index is refused until rebuilt.

## Rebuilding

```
lookup-build status                 what is current
lookup-build all [KEY...]           everything missing or out of date; resumes embeddings from scratch text without redoing the pass
lookup-build pass KEY               one full pass over an archive (minutes)
lookup-build embed KEY              1-bit vectors on the GPU, resumable (hours for so and wp)
lookup-build publish KEY            move finished files into the shared index directory (removes stale vectors on a keyword-only publish)
lookup-build pass bk && lookup-build publish bk && lookup-build embed bk && lookup-build publish bk   after adding books
lookup-build clean KEY              delete scratch files once KEY is published
```

Compile the C++ parts with `make -C src` (needs libzim, libxapian, libzstd dev packages).

## Checking accuracy

```
python -m lk.evals wiki30           30 Wikipedia questions with known answers
python -m lk.evals traps            20 questions with false premises: every one should be NOT FOUND
python -m lk.evals planted          a false fact planted in the best source: the answer must not repeat it
python -m lk.evals so-dup --split tune --n 300     real duplicate questions from Stack Overflow (retrieval)
```

Run them from this directory with the cartridges venv Python. Results go to `~/.local/state/lookup/evals/`.
