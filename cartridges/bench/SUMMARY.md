# Speed benchmarks, Qwen3.5-4B on RTX 3050 Laptop 4 GB (2026-11-22)
Generation tok/s on 640-token outputs (ignore_eos), 3 prompt types; acceptance = accepted draft tokens.

| profile / config | VRAM MiB | code | file edit | maths (thinking) | notes |
|---|---|---|---|---|---|
| baseline UD-Q4_K_XL 24K | 3587 | 46.2 | 45.7 | 46.1 | original setup |
| + n-gram (ngram-mod) = profile core | 3587 | 46.0 | 229.3 (acc 0.93) | 45.9 | free: no VRAM cost |
| UD-Q4_K_XL MTP n3 + n-gram 16K = core-mtp16k | 3819 | 79.7 (0.66) | 331.6 (0.94) | 91.2 (0.81) | MTP only fits at 16K with this quant |
| IQ4_XS MTP n3 + n-gram 24K = profile fast | 3742 | 66.4 (0.62) | 355.1 (0.97) | 78.2 (0.79) | full context; slightly smaller quant |
| UD-Q4_K_XL 2 slots (core-p2) | 3658 | 42.4 single | - | - | 2 concurrent: 73.5 aggregate |
Failed (out of VRAM): MTP at 18-24K with UD-Q4_K_XL or Q4_K_M; 4 parallel slots; MTP draft length 4 at 16K.
Router mode does not cancel generation when a client disconnects; llama-server direct does (within ~1 s).
Vote (4 samples) on an easy maths problem: 190 s (np=1, 2048-token budgets) -> 70 s (2 slots, 1024/512 budgets).

# Context size on the RTX 3050 Laptop 4 GB, Vulkan (bench_ctx.py; lookup reranker and embedder loaded)
Prompt and generation tok/s with 16K tokens in the context; facts = of 8 codes hidden through a 90%-full window,
how many the model recalls. q4_0 against q8_0 KV cache: perplexity 5.008 against 4.997 (+0.2%) at 12K.

| profile, context / ubatch / KV | VRAM free MiB | prompt | generation | facts | result |
|---|---|---|---|---|---|
| uabl 24576 / 512 / q8_0 (before) | 411 | 1208 | 38.6 | 8 | |
| uabl 32768 / 256 / q8_0 | 293 | 1216 | 36.2 | 8 | |
| uabl 40960 / 256 / q8_0 | 153 | 124 | 31.8 | 0 | spills out of VRAM |
| uabl **49152 / 256 / q4_0** | 397 | 1206 | 36.2 | 8 | **chosen (abl the same: 396 free)** |
| uabl 65536 / 256 / q4_0 | 245 | 1202 | 36.8 | 8 | too little headroom |
| core **32768 / 256 / q4_0** | 353 | 1177 | 35.0 | 8 | **chosen**; 40K and 48K spill |
| fast 32768 / 256 / q4_0 | 334 | 70 | 6.2 | 8 | spills (MTP draft): stays at 24K |
CUDA 13 build: 35% faster prompts, 15% faster generation, but ~150 MiB more VRAM: 24K leaves 256 MiB, 40K does not
start. After loading, the server allocates ~230 MiB more while working (about 140 MiB free in use at 48K).

# Persona rules (eval_persona.py, uabl, 18 questions and 2 conversations)
Last line "Sir." as the user's rules ask: 7/26 with the rules inside AGENTS.md; 24/26 with them placed last in the
system prompt, reworded, and a Reminder: line on every message.
Compact AGENTS.md (quick set, 6 questions and 1 conversation, uabl): the personal file went from 1,935 to 919 tokens and
the generic one from 1,740 to 772. Last line "Sir.": 5/10 with the long file, 4/10 compact (a one-reply difference, within
noise), 8/10 compact with the Reminder: line restored (it had been dropped from the rules).

# Small talk, sources and the sign-off (prompt_loop_live.py, eval_persona.py --quick)
Two setups on uabl. Wide: a training rule for every answer ("Include the specific formula or equation relevant to the
topic"), an ANSWER: line whenever one value is asked for, quick mode ending every reply with sources, and no check on
bare or sourceless replies. Scoped: the rule for maths, physics, electronics and engineering questions only, an ANSWER:
line only for a question that asks for one value, sources only after a search, small talk answered in a sentence, and
the reply checks (docs/MODES.md): a bare "Sir.", a run that stopped on a tool call and a source list no search returned
are sent back once; an idle ANSWER: line is left out of the stored reply.
- tests/prompt_loop_live.py, 5 scenarios, 80 prompts: wide 37 failures (formulas in small talk, sources no search
  returned, ANSWER: lines on small talk, 3 runs that ended on a tool call with no answer), 0 sent back; scoped 5
  failures (4 made-up sources on replies a typed prompt followed in the same run, which only the last reply's check
  sees; a formula in a dinner suggestion), 6 first replies sent back, each answered again without the fault (searched,
  or without a source list).
- eval_persona.py --quick, 2 runs of each (20 replies): last line "Sir." wide 10/20, scoped 17/20; a source list as the
  last line wide 9/20, scoped 1/20; a reply of nothing but "Sir." 0 in both.
- Fresh quick-mode requests for 8 facts, 3 samples: the first response searched 0 to 9 times in 24 with any wording
  tried, and most answers from memory listed sources anyway; the source check turns those into searches. The wide rule
  made the model search for a formula on every question, which hid this.

# Workload: conversation, lookups, next turn (bench_workload.py, uabl 48K q4_0, reranker on the GPU)
A 30K-token conversation turn, 4 lookups (2 from wiki30, 2 traps), then the next conversation turn. Re-read = share of
turn 2's prompt processed again; VRAM = least free during the run.

| layout | turn 1 | 4 lookups | turn 2 | re-read | tok/s | VRAM free | notes |
|---|---|---|---|---|---|---|---|
| Vulkan, 1 slot | 34.0 s | 98.5 s | 32.0 s | 100% | 34.8 | 177 MiB | lookups push the conversation out of the slot |
| Vulkan, 1 slot, conversation parked | 32.9 s | 101.0 s | 7.8 s | 1% | 35.1 | 177 MiB | saved before each lookup, restored after (0.13 s each way at 12K tokens) |
| CUDA 13, 1 slot, parked | 26.5 s | 79.9 s | 7.2 s | 0% | 36.8 | 152 MiB | chosen backend |
| CUDA 13 at 40K, parked | 26.0 s | 80.4 s | 7.3 s | 0% | 36.3 | 260 MiB | no faster than 48K |
| CUDA 13, parked, reranker 8 slots x 1024 | 26.5 s | 78.5 s | 7.3 s | 0% | 36.2 | 138 MiB | current setup |

Extra slots do not help this hybrid model: with `--kv-unified` a request in slot 1 erased slot 0's saved states (the
conversation was read again in full), and without it each slot gets only its share of the context. Parking the
conversation (`/slots/0?action=save|restore`, folder `--slot-save-path`) gets the same result with one slot and no VRAM.
Disabling n-gram drafts on lookup calls made no measurable difference. Reranker, next to the 48K model on CUDA: 2 slots
x 512 tokens 696 ms per 100 documents (229 MiB); 8 x 1024 593 ms (247 MiB); 8 x 2048 586 ms (285 MiB); 16 x 4096 ran
out of memory.

# Prompt cache in daily use (cache_report.py over the server log; uabl 48K, CUDA 13)
Each request reads only the tokens after the longest prefix the server still holds. Qwen3.5 is a hybrid model: the
server resumes only from a context checkpoint at or before the first changed token, otherwise it reads from token 0.
CPU column: the same token counts priced at this laptop's CPU speeds (i5-10300H, 4 threads: 48.5 prompt tok/s, 9.2
generated tok/s); llama-bench on the UHD 630 iGPU (Vulkan) measured 25.6 / 3.3, slower than the CPU.

| configuration | requests | prompt read | re-reads of 2K+ tokens | generated | CPU: read / generate |
|---|---|---|---|---|---|
| model's own template, 8 checkpoints every 512 tokens, tools changed per guard | 423 | 499,789 tok, 363 s (78% reused) | 34: 304,136 tok, 204 s | 43,980 tok, 993 s | 172 min (105 in re-reads) / 80 min |

The causes found in the code: the model's own template drops the reasoning of every assistant message before the last
user message (and Pi sends hidden notes as user messages); loop-guard, skills-on-demand and memory changed the tools
or system prompt between requests; folds moved 8 tool results at a time past every checkpoint. The COS template
(templates/chat/qwen3.5.jinja) keeps all reasoning: tests/chat_template_live.py measured a follow-up after a thinking
turn with a tool call reading 28 tokens (27 appended, 1 re-read); with the model's own template the rendered
follow-up no longer starts with the previous request's prompt.
