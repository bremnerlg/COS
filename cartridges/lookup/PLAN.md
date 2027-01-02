# Lookup: an accuracy-first offline search and reasoning engine for Pi

> **Historical design plan (2026-12-01).** Kept for the measurements and rationale behind the lookup. Current usage,
> code layout and commands are in [README.md](README.md); status statements and early CLI examples below describe the
> plan as written, not the current implementation.

Plan, 2026-12-01; decisions taken 2026-12-01; implementation started 2026-12-01 (see section 14 for status).
Scope: add a lookup system to the existing Pi + Qwen3.5-4B + cartridges setup, over the five Kiwix archives
and the Books library, usable as a search engine with reasoning. Priority order: accuracy, then coverage, then speed.

---

## 1. The plan in one page

**Core idea.** Keep the 4B model away from what it is bad at (deciding where to look, judging its own certainty,
remembering) and use it only for narrow, constrained jobs that were measured to work. Ordinary code does the rest.

```
question
   |
 1 PLAN        4B model, grammar-forced JSON: likely titles, a hypothetical passage, sub-questions, attribute + unit
 2 NOMINATE    code: keyword + semantic + title/alias + vote-boosted lists over all sources -> ~300-500 candidates
 3 JUDGE       small cross-encoder on the GPU scores every candidate page, then every passage of the best pages
 4 GATE        "do these sentences answer it?" read from token probabilities, not from the model's words
 5 JURY        each source answers separately; answers are normalised (units, dates, names) and compared
 6 CARD        answer + confidence tier + verbatim quotes inserted by code; or "not found" with the nearest pages
```

**What was measured on this laptop** (throwaway prototype; details and caveats in section 3):

| Test | Baseline | Prototype |
|---|---|---|
| Wikipedia, right page in top 10 (30 questions) | 20 (built-in search) | **29** |
| Stack Overflow, famous questions paraphrased, top 10 (22) | 7 (built-in search) | **22** (all in top 5) |
| Stack Overflow, real user paraphrases: right page among candidates (150) | 67 (keyword, best 200) | **94** (plus semantic; estimated from a sample) |
| Single-fact answers through the gates (30, judged by me) | 0 answered (model's own "found / not found") | 29 accepted: 28 right, 1 incomplete, 0 wrong |
| Unanswerable near-miss questions answered anyway (29) | not measured | **0** |
| Planted false fact in the top source (7 took effect) | fooled 3 (all sources read together) | fooled **0** (jury) |

**Cost.** About 5-6 GB of indexes, one overnight build (about 6 h GPU), about 0.5 GB of small models,
12-15 s per simple answer, 20-60 s for verified multi-step answers, about 2-3 s for plain search results.

**Not solved yet.** Multi-step questions: of 9 tried, 1 was wrong and 1 leaked outside knowledge. Section 6, item 6 lists the
fix for each; phase 5 does not ship until they are measured.

---

## 2. What is there now

| Item | Finding |
|---|---|
| Machine | i5-10300H (4c/8t, AVX2), 15 GB RAM, RTX 3050 Mobile 4 GB |
| Disk | root (LUKS) 23 GB free, 95 % full; `/media/tbssd` 207 GB free, **not encrypted, not in fstab** |
| Pi | 1.6.0, `qwen-server` (llama.cpp build 12580) with Qwen3.5-4B at 24K context, `core` = 3568 MiB VRAM |
| Agent config | `extensions/` = cartridge-tools, loop-guard, skill-inject. The v2 cartridges (with `vote`) are **staged, not activated** |
| Past scores | cart-eval 22 items: vanilla 11, tools 15, v1 17 passed; the v2 run stopped after 12 items |
| Libraries | libzim 9.2.3, Xapian 1.4.29 and zstd dev headers are already installed; llama.cpp build serves `/v1/rerank`, `/v1/embeddings` |

| Archive | Size | Snapshot | Documents in its search index |
|---|---|---|---|
| Wikipedia EN maxi | 127.4 GB | 2026-08-25 | 10.9 M (about 6.7 M articles; the rest are categories etc.) |
| Stack Overflow | 114.9 GB | 2026-07-02 | 31.5 M (about 24.2 M questions; most of the rest are user profiles) |
| Electronics SE | 4.3 GB | 2026-10-19 | 354 K |
| German SE / Spanish SE | 0.12 / 0.07 GB | 2026-10-20 | 33 K / 18 K |

All five have built-in full-text and title indexes. Limits: **no word positions (no phrase search)** and **English stemming
even in the German and Spanish archives**.

**Existing problems in the books index** (found while measuring; fixed in phase 4):
- `kb page` stops at 6,000 characters. 2,696 pages are longer, hiding 21.4 M characters (about 5 %): mostly EPUB chapters,
  but also 103 pages of the Intel SDM.
- 14 scanned PDFs (about 2,800 pages) have no text at all; 1 book is stale (the nuclear engineering text, 27 Nov); 2 files are empty.
- 271 of 313 books carry no module tag, so a module-filtered search never sees them.
- English stemming is applied to the Spanish, German, French and Portuguese books.

---

## 3. Evidence

Sets: `wq` 30 hand-written Wikipedia questions; `sq` 22 famous Stack Overflow questions paraphrased; `nq` 60 random
accepted questions with 35 % of title words removed; `dupq` 150 real duplicate questions mined from the archive itself
(title of the duplicate -> canonical question, own page excluded). Sources and sets are in `probe/`.

| # | Question asked | Result | Consequence |
|---|---|---|---|
| 1 | How good is built-in search? | Wikipedia top 10: 20/30. SO canonical: 7/22 | A plain Kiwix/MCP connector is not enough |
| 2 | Do tuned BM25 settings help? | Wikipedia 22 -> 25/30 with OR, k1=0.4, b=0.3. The setting recommended in the literature (k1=10, b=1) made it worse (19) | Tune on this data only |
| 3 | Should votes rank results? | Famous questions at rank 1: 3 -> 17/22. **Niche questions: 36 -> 9/60** | Votes may nominate, never rank |
| 4 | Union of relevance- and vote-ranked lists | Real paraphrases found at equal depth 36 -> 61/150; niche 46 -> 47/60 | Use the union |
| 5 | Small reranker on the GPU | 65-75 pages in 0.65-0.83 s. Top 5: Wikipedia 23 -> 26-27/30, niche 37 -> 43-46/60, paraphrases 14 -> 20-30/100 (ranges: pure reranking and reranking plus a small popularity term) | Reranker is the main quality step |
| 6 | Does it fit next to the 4B model? | 3568 + 224 = 3792 MiB, 104 MiB free. CPU instead: 24 s vs 0.65 s | GPU, with a memory guard |
| 7 | 4B model as query planner | Right page among candidates: Wikipedia 26 -> 29/30, SO 17 -> 22/22, paraphrases 20 -> 33/50; 2.7-4.1 s | Plan every question |
| 8 | Semantic title index (24.2 M titles) | 3,400 titles/s, so about 2 h once; 1 bit per dimension loses almost nothing (72 vs 71 at depth 5) -> 1.16 GB | Feasible, exact scan, no ANN graph |
| 9 | Is it complementary? | keyword top-200: 67; plus semantic lists: **94/150**. Semantic ranks are estimated from a 192 K-title sample scaled to 24.2 M | Keep both; confirm at full scale in phase 2 |
| 10 | Wikipedia lead paragraphs, semantic | 655/s, about 2.8 h once; finds the one question nothing else found (rank 4 of 160 K sampled) | Add |
| 11 | Books | English R@1 28 -> 31/45, R@5 38 -> 41. Spanish R@1 8 -> 10 (English reranker) or **13**/15 (multilingual) | Choose reranker by language |
| 12 | Model asked "is it answered?" | Said "not_found" 30/30 times while citing the right sentence | Never trust self-report |
| 13 | Same question as P(Yes) on one token | Kept 29/30; rejected 30/30 off-topic traps and 29/29 near-miss traps | Probability gates |
| 14 | One gate or two? | One near-miss passed support at 0.97 but failed sufficiency at 0.08 | Require both |
| 15 | Planted false fact | Joint reading fooled 3/7; per-source answers + majority 7/7 right | Jury |
| 16 | Multi-step, code-driven | 9 questions: 4 right and grounded, 1 right abstention, 2 safe misses, 1 ungrounded, 1 wrong | Section 6, item 6 |

**Read these with care.** The sets are small (for example 29/30 has a 95 % interval of 83-99 %, and 0 wrong of 29 still allows up to
12 %). I wrote some questions myself; famous questions favour the planner, which may know the answer; the vote weights
were tried on the same data; the traps and planted facts are simpler than real ones. Phase 0 builds sets large enough to trust.

**What the literature says** (read directly or through a page-reading agent; partial reads are marked):
- Query expansion on BM25 (Sadeghi & Lin, SIGIR-AP 2026, 13 methods, 22 models): write *passages or answers*, not keyword
  lists; feeding retrieved text back helps (+0.09 nDCG@10 at 7B); more rounds barely help; expansion can also hurt, so keep
  the original query as its own list.
- Local 7B multi-hop ablation (arXiv 2606.21553): fixed hybrid retrieval beats adaptive routing; keep the reranker; two to
  three steps capture nearly all the gain.
- Small local RAG models under misleading context (arXiv 2608.22228): an "abstain if unsure" instruction still answers 41.6 % of
  misleading questions; the authors point to cross-passage agreement or a second retrieval.
- Passage-level BM25 plus reranking is very strong for agents (arXiv 2602.21456, *partly summarised*).

---

## 4. Architecture

```
Pi 1.6  -- extensions/lookup/index.ts      (tools lookup, lookup_open; commands /ask /find /why /scope)
   |
   v
lookup  (Python 3, standard library)       planner calls, gates, jury, hop executor, cards, trace, eval
   |            |               |
   |            |               +-- 127.0.0.1:9931  qwen-server (existing)          plan / extract / judge / compose
   |            +------------------ 127.0.0.1:9932  llama-server --reranking (GPU)  gte-reranker-modernbert-base
   |                                127.0.0.1:9933  llama-server --embedding (CPU)  bekko-embedding-v1-a25m (queries)
   v
lookupd (C++17: libzim, Xapian, zstd, mmap) keyword search, exact titles/aliases, 1-bit scan, page -> passages
   |
   +-- ZIM archives (read-only)   +-- public sidecars (tbssd)   +-- private book index (encrypted root)
```

- **lookupd** opens everything read-only and memory-mapped, answers over a Unix socket (tab-separated request, JSON reply), never
  calls a model, and is started on demand like `qwen-server`; a request that finds it gone (it stopped after the lookup checked that it
  runs) starts it again and is sent once more. C++ only because libzim and Xapian are C++ libraries.
- **Sidecars are keyed by ZIM UUID.** If an archive is replaced, stale sidecars are refused, not silently used.
- **Install paths that survive `cart-activate`**: the extension lives in `extensions/lookup/index.ts`. A loose `extensions/lookup.ts` would be
  moved away by `cart-activate --undo`. The v2 `cartridges.ts` narrows the tool list, so `lookup` and `lookup_open` must be added to its base
  tools or Pi will drop them.
- **Two model-visible tools, few parameters** (the existing setup already found that a 4B model uses tools in its list but ignores
  prose instructions). Cards stay under 4,500 characters because `cartridge-tools` cuts at 5,000 and `loop-guard` at 8,000.

### 4.1 Indexes

| Index | From | Size | Build |
|---|---|---|---|
| `so.vec1` titles, 384 bits | one pass over Stack Overflow | 1.16 GB + 0.10 GB map | about 2 h GPU |
| `so.meta` votes, answers, accepted, views, year, tags (flat array) | same pass | 0.58 GB | about 15-30 min CPU |
| `so.dups` real duplicate pairs (est. 39 K) | same pass | small | same |
| `wp.vec1` lead paragraphs | one pass over Wikipedia | 0.32 GB | about 2.8 h GPU |
| `wp.alias` redirects, link anchor texts, in-link counts | same pass | about 1-1.5 GB (estimate) | about 30-60 min CPU (estimate) |
| `ee/de/es` passages, 1-bit + int8 | full archives | about 0.3 GB | about 0.5 h GPU |
| `books` chunks, 1-bit + int8, rebuilt FTS5 | books text | about 0.25 GB + 0.7 GB | about 0.6 h GPU |

Public sidecars go to `/media/tbssd/lookup-index/`. Book-derived data stays on the encrypted disk. If tbssd is not mounted, the system
runs keyword-only and says so on every card. Nothing is written inside the MEGA-synced folder.

Full passes are cheap: decompressing sampled clusters ran at about 3-4 GB/s of HTML, so 3-4 minutes of decompression per large archive; parsing is extra.

The article pass (`lkbuild wp`) reads an archive by the scraper that made it (its `Scraper` metadata). MediaWiki
archives (mwoffliner) give the pages marked `ns-0`, with the lead from `mw-content-text`. LibreTexts (mindtouch2zim)
stores each page `index/page_N` as an empty shell and its text as the `htmlBody` of `content/page_content_N.json`: the
pass indexes the shell with that text, without the MathJax macros hidden before it, and lookupd reads the same text when
it opens the page. Any other scraper (DevDocs, iFixit) gives every HTML page, with the lead from its body.

The sidecar files hold no paths and are little-endian, and `zim.uuid` ties them to one archive file, so an index built
on one machine serves every machine with the same archive. `lookup-build pack` makes a release asset of each, the
installer downloads the dump an asset exists for and puts the asset in place, and `cos-index` builds only the rest
(docs/INSTALL.md, "Prebuilt lookup indexes").

### 4.2 Models

| Role | Model | Licence | Size | Where |
|---|---|---|---|---|
| Plan, extract, judge, compose | Qwen3.5-4B (existing) | unchanged | 3568 MiB | GPU |
| Rerank English and code | gte-reranker-modernbert-base Q8_0 | Apache-2.0 | 161 MB (224 MiB VRAM) | GPU |
| Rerank other languages | multilingual-reranker-small v1.2 Q8_0 | Apache-2.0 | 164 MB | GPU, swapped in |
| Embed | bekko-embedding-v1-a25m Q8_0 | MIT | 137 MB | GPU to build, CPU per query |

The two rerankers are community conversions, so phase 0 also checks their scores against the reference values the original authors published.
Tested files (SHA-256):

```
gte     a07b83e10287a8896bfdfaaf2a5a68381cf8a61c7007875563b3112c9d50206a  gte-reranker-modernbert-base-Q8_0.gguf
mmr     fdc769dc038e490edba23cb6313c96d7272e93e7be5945487fb7f136af27478d  multilingual-reranker-small-v1.2-Q8_0.gguf
bekko   f905325002c0ac60729f0abefaf5ea515a8e233f74fe07445ec2a613b5694795  bekko-embedding-v1-a25m-Q8_0.gguf
```
 The multilingual reranker cannot sit next to the English one (104 MiB free), so it is
swapped by query language.

---

## 5. The query pipeline

1. **Route** (code, then the planner's `kind` field): fact, how-to/code, explain, compare/compute, list, time-sensitive, or not a lookup.
   Coding, math and register questions keep going to the existing cartridges and tools.
2. **Plan** (2.7-4.1 s, grammar-forced JSON): 3-5 titles, one hypothetical passage, key entities, **the attribute and unit asked for**
   ("maximum depth, metres"), optional sub-questions, translations when a relevant source is in another language.
3. **Nominate** (CPU, parallel, about 1-1.5 s): raw question; question x2 + passage; each title; exact title/redirect/anchor; 1-bit scan
   for question, passage and titles; vote-boosted variants of each Stack Overflow list. Union, de-duplicated, keeping which channel found
   each candidate. Categories, portals, drafts, templates and user pages are filtered out.
4. **Judge pages** (0.7-1.4 s): cross-encoder on title + snippet, then a small learned model combining its score, votes, number of channels,
   title coverage and age. It is trained on the mined duplicate pairs, so the popular/niche balance is learned, not guessed.
5. **Extract passages**: structure-aware. Sections; **infobox and table rows kept as labelled pairs ("Max. depth | 1,642 m")**; list items; LaTeX
   from annotations; code blocks; Stack Overflow answers with votes, accepted flag and date.
6. **Judge passages** (about 0.8 s after a keyword prefilter): best 8, **at most 2 per page, at least 3 pages, 2 archives when possible**
   (this alone would have fixed the Fukushima miss).
7. **Gate 1, sufficiency**: P(Yes). Low -> one recovery round that feeds the best passages back to the planner; then abstain.
8. **Jury**: each of the top 3-5 pages answers alone -> sentence IDs -> **gate 2, support**: P(Yes). Values are normalised (Pint for units, so
   -196 °C and 77 K agree; dates; alias table for names), clustered and voted. A page counts once however many passages it gives.
9. **Counter-evidence search** (accurate mode): one extra query looking for a different value of the same attribute.
10. **Compose**: from the winning cluster's sentences only. **Traceability check in code**: every number and proper name in the answer must occur in the
    verified facts or the question; otherwise re-plan once, then abstain. (This is the fix for the "Kyiv" leak.)
11. **Domain checks**: code through `verify`, maths through `math_check`, electronics through `ecalc`, registers through `esp_reg`, instructions through `isa`.

### 5.1 Confidence tiers

| Tier | Rule |
|---|---|
| CONFIRMED | at least 2 independent pages agree after normalisation, both gates above threshold, no serious dissent |
| SINGLE SOURCE | one page, both gates above threshold |
| CONFLICT | clusters disagree; all values shown with their labels and sources |
| NOT FOUND | nearest pages and the reason, never a guess |

Long answers: every sentence must map to at least one source sentence and pass the support gate on its own; unsupported sentences are deleted.

### 5.2 Citations that cannot be invented

The model may only emit sentence IDs from a grammar built for that request; code inserts the quoted text and the link. Each card also shows the
snapshot date and, for Stack Overflow, votes, accepted flag and answer year. `/why` prints the whole trace: queries, candidates, scores, gates.

---

## 6. What is new here

1. **Nominate, then judge.** Popularity is allowed to propose but never to decide (experiment 3 shows why).
2. **Semantic search over 24 million questions on a laptop** by combining a 25 M-active-parameter encoder, 1-bit codes and exact scan.
3. **Ground truth mined from the corpus itself**: about 39 K duplicate links, plus redirects and link anchors, used to tune and test without human labels.
4. **Probability gates** in place of self-reported certainty, and two of them, because one was fooled.
5. **A jury of sources** that also reports dissent instead of averaging it away.
6. **Multi-step reasoning as a program.** The planner proposes steps; code runs each as a full gated lookup, fills in results, does arithmetic itself, stops at
   the first unsupported step. Maximum 3 hops, 1 retry per hop.
   Fixes for the observed failures: per-page passage cap (Fukushima); labelled infobox rows reaching the reranker (Bellman; I first
   blamed a missing alias, wrongly: the title exists); label-aware facts and the jury (Baikal);
   traceability check (Kyiv); comparison questions require **the same attribute label on both sides**.
7. **Self-improvement without training the model**: verified answers become casebook entries; abstentions and your `/why`-flagged errors go to a miss log that drives
   the next tuning round.

---

## 7. Books

Re-ingest from the PDFs/EPUBs (no change to the originals): chunk by paragraph with a "book > chapter > section" header, PDF page kept; EPUB chapters split so nothing
is hidden; language detected per book and the right tokeniser and reranker used; exact-identifier index for register names and instructions; duplicates removed; OCR for
the 14 scanned books (Tesseract 5.5 from apt, or a small OCR model later for maths).
**Source classes**, editable in one file: standard/datasheet, textbook, reference, article, language course, fiction, religious, historical/opinion. Factual lookups use the first four by default; novels and
opinion texts are searchable on request but never count as evidence for a fact.
`kb_search`, `kb_page` and their tool names stay, so AGENTS.md and the cartridges keep working.

---

## 8. Accuracy programme

| Set | Content | Size |
|---|---|---|
| so-dup | mined duplicate pairs, split into tuning and untouched test | 2,000 + 2,000 |
| wp-alias | redirects and anchors -> article | 2,000 |
| wp-facts | public question sets filtered to answers present in the archive | 300 + 300 |
| books | questions generated from pages + 60 you confirm | 260 |
| traps | near-miss, false premise (auto-built, checked absent) | 200 |
| planted | one false fact inserted in one source | 100 |
| attribute | average/max, city/metro pairs mined from infoboxes with the same unit | 40 |
| multi-hop | chains generated from infobox data, so the answer is exact | 100 |

Targets to ship: **wrong answers shown as CONFIRMED or SINGLE SOURCE at most 2 %** (upper 95 % limit at most 4 %); at least 85 % of answerable questions answered; traps answered at most 2 %;
right page in top 5 at least 95 % on wp-facts; every quote verbatim (true by construction). Thresholds are set on the tuning half only, using conformal risk control, and checked once on
the untouched half. The whole set runs under `cart-eval --module lookup` and must not regress.

---

## 9. Phases

Each phase ends in a measured go/no-go. Effort is my rough estimate for implementation sessions, excluding unattended builds.

| Phase | Work | Done when |
|---|---|---|
| **0 Groundwork** (1) | Decisions in section 11; freeze sets; pin models and check their reference scores; measure the model server's cache round trip and the VRAM guard | baselines reproduced from `probe/` |
| **1 Search core** (2-3) | `lookupd`; Stack Overflow metadata pass; alias index; reranking; `lookup find` | pool recall at least matches section 3 on 2,000 real duplicates |
| **2 Semantic** (1 + overnight) | build and scan the two 1-bit indexes | adds at least 10 points of candidate recall on so-dup, else dropped |
| **3 Answers** (2-3) | passage extraction, gates, jury, cards, `/ask`, Pi extension | trap, planted and attribute targets met |
| **4 Books** (2 + OCR overnight) | section 7 | Intel SDM and EPUB text fully reachable; Spanish top-1 at least 85 % on the books set |
| **5 Reasoning** (2) | hop executor, verifiers, `/research` | multi-hop wrong-and-confident at most 2 % |
| **6 Tuning** (1-2) | learned ranker, calibrated thresholds, miss log; optional passage vectors for highly voted questions | targets in section 8 on the untouched half |

Phases 1-3 already give the search engine. Each later phase is independent.

**Using it**
```
/find neutron absorption xenon          ranked results in about 2-3 s, no model answer
/ask  how deep is Lake Baikal           gated answer card, about 15-25 s
/ask! ...                               accurate mode: jury + counter-evidence
/research compare ...                   multi-step
/scope books | wiki | so | ee | all     limit sources      /why   show the evidence trail
```

---

## 10. Risks

| Risk | Handling |
|---|---|
| Only about 100 MiB of VRAM spare | start-up check; fall back to CPU reranking of the best 20; 16K-context `lookup` profile if needed |
| Lookups share the model's single slot with Pi and may evict its cached prompt | measure in phase 0; `cache-ram` is already on |
| Archive text is untrusted (a forum post could contain instructions) | pipeline calls have no tools and grammar-bound output; `/ask` turns off bash and write; quoted text is marked as data |
| Snapshot age | dates on every card; time-sensitive questions get a warning |
| tbssd not mounted | keyword-only mode, clearly labelled |
| Community model conversions | pinned hashes, reference-score check, replaceable |
| Archives replaced | UUID check, rebuild command |
| Root disk 95 % full | nothing large is written there |
| Small evaluation so far | section 8 before anything is called accurate |

---

## 11. Decisions (taken 2026-12-01)

1. **All indexes live next to the data** in `~/Documents/notes/Books/index/`, book-derived ones included. They are
   immutable, portable files keyed by archive UUID, built in a local scratch directory and moved in atomically.
2. **The archives stay MEGA-synced**: they are used on several machines and storage is not a concern.
3. **Default mode: accurate** (jury of sources on every factual answer).
4. **Models downloaded** (441 MB, pinned in `~/.local/share/llm-models/lookup/SHA256SUMS`).
5. **Cartridges v2 activated**, with `lookup` and `lookup_open` added to the tools v2 always keeps.

## 12. Considered and rejected

- **Kiwix server or an MCP connector alone**: they rest on the built-in search, measured at 20/30 and 7/22. (I did not test openzim-mcp itself.)
- **Embedding every passage of everything**: about 100 M+ chunks and roughly 5 days of GPU for uncertain gain; pages are split and reranked on demand instead. Revisit only if the miss log shows passage recall is the limit.
- **Votes as a ranking rule**: destroys niche recall.
- **Letting the 4B model drive a free tool loop**: the v1 eval averaged 21 tool calls and 188 s per item, with loops past 100 calls.
- **Asking the model whether it is sure**: 30/30 wrong.
- **A bigger local model as the main reader**: the 9B profile needs partial CPU offload; keep it as an optional second opinion.
- **Decision models** (Laya 449 MB, Kev/lev 3 GB): do not fit beside `core` + reranker; worth a test later as gate replacements.

---

## 13. Sources

- Sadeghi & Lin, *LLM-based Query Expansion Under Control*, SIGIR-AP 2026: https://cs.uwaterloo.ca/%7Ejimmylin/publications/Sadeghi_Lin_SIGIR-AP2026b.pdf
- Tateno, *Bekko Embedding*, arXiv 2607.25180: https://arxiv.org/pdf/2607.25180 ; model card: https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m
- *Prompt-Based Abstention Fails Under Misleading Context*, arXiv 2608.22228: https://arxiv.org/html/2608.22228
- *Dissecting Agentic RAG* (local 7B ablation), arXiv 2606.21553: https://arxiv.org/html/2606.21553
- *Revisiting Text Ranking in Deep Research*, arXiv 2602.21456 (partly summarised): https://arxiv.org/html/2602.21456v2
- *Sufficient Context*, ICLR 2025 (abstract/summary only): https://arxiv.org/abs/2411.06037
- PyRAG, arXiv 2605.12975 (partly summarised): https://arxiv.org/html/2605.12975
- gte-reranker-modernbert-base: https://huggingface.co/Alibaba-NLP/gte-reranker-modernbert-base ; GGUF: https://huggingface.co/jolleyboy/gte-reranker-modernbert-base-GGUF
- multilingual-reranker-small: https://huggingface.co/Q-P1NG/multilingual-reranker-small-GGUF
- granite-embedding-97m-multilingual-r2: https://huggingface.co/ibm-granite/granite-embedding-97m-multilingual-r2
- Decision models in llama.cpp: https://huggingface.co/blog/decision
- FullCite, constrained citations, arXiv 2606.07130 (search summary only): https://arxiv.org/pdf/2606.07130
- OpenZIM MCP (the off-the-shelf alternative): https://pypi.org/project/openzim-mcp/

---

## 14. Implementation status (2026-12-02)

| Phase | State |
|---|---|
| 0 Groundwork | done: models pinned and checked against the authors' reference scores; decisions in section 11 |
| 1 Search core | done: `lookupd` (C++), passes over all archives (Stack Overflow 225 s, Wikipedia 9 min), alias index (22.4 M rows), vote metadata, mined duplicates (40,427), `lookup find` |
| 2 Semantic | small sites done; Stack Overflow, books, Wikipedia building (resumable, about 7 h of GPU in total) |
| 3 Answers | done: passage extraction with table and infobox labels, probability gates, jury, unit-aware comparison, cards, Pi extension (`/ask`, `/find`, `/why`, tools `lookup`, `lookup_open`, number gate) |
| 4 Books | done: 684 documents, 482 K chunks, per-language stemming, source classes, ESP-IDF v6.1 docs included; 12 scanned books still need OCR. `kb_page` no longer hides long pages |
| 5 Reasoning | first version: `/research` (steps as gated lookups, arithmetic by code, traceability check) |
| 6 Tuning | not started: learned ranker on the duplicates, calibrated thresholds |

Measured with the real pipeline (keyword channels plus planner; semantic indexes for Stack Overflow, books and Wikipedia
still building at the time):

| Set | Result |
|---|---|
| Wikipedia, 30 questions with known answers | **29 right, 0 wrong**, 1 NOT FOUND (needs the Wikipedia semantic index); 16-30 s each |
| False-premise questions, 20 | **20/20 NOT FOUND** (first run: 19/20; the miss was a novel's character, now caught by the fiction gate) |
| False fact planted in the best source, 10 | all 10 plants reached the evidence; **0 repeated** in the answer |
| Stack Overflow duplicates, same 100 questions | right page among candidates 37 -> **53** with the planner; top 20: 37 -> **47** |
| Stack Overflow duplicates, 300, keywords only | in pool 32 %; of those, 95 % ranked in the top 10 |
| Pi agent, real prompts | calls `lookup` itself, splits multi-part questions, reports variants; end-of-reply gate checks numbers, names and citations |

Problems found and fixed during the build (each re-tested): PDF pages merged into one (form feeds stripped); a model-server
hang of 3.6 h (watchdog restarts it; reranker buffers halved); fiction answering a factual question (creative-work gate);
answers listing more than the source supports (per-item check); headline taken from one source instead of the agreeing
group (consensus core); "what is it called" answered with a description (planner's answer type); `kb_page` hiding long pages.

Known limits: one 4B model judges relevance, sufficiency and equivalence, so borderline wording can still produce a
CONFLICT where a person would see agreement (safe direction, but noisier). Answers take 15-30 s. The test sets are
small; the larger sets of section 8 are the next step.
