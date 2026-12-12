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
