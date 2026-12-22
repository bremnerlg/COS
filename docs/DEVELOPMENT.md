# Developing COS

A map of the code, the runtime state, the invariants that matter when editing, and how to test changes. For user-facing
commands see [CHEATSHEET.md](CHEATSHEET.md); for installer details see [INSTALL.md](INSTALL.md).

## How the pieces fit together

```
bin/cos
  -> ~/.local/share/cos/pi (COS's own Pi)
  -> ~/.local/share/cos/agent (models.json, settings.json, AGENTS.md, extensions/)
       -> pi-agent/extensions/cartridges.ts   modes, packs, system prompt, request log, context folding
       -> pi-agent/extensions/lookup          /ask, /find, /why, lookup tool
       -> pi-agent/extensions/training        /good, /bad, /better, /pref, /feedback, /train
       -> pi-agent/extensions/voice           /voice, /say, dictation, spoken replies
       -> pi-agent/extensions/desktop         instant desktop commands, tools, panel bridge
       -> pi-agent/extensions/workbench       /doctor, /bg, /notebook, ESP32 board tools
       -> pi-agent/extensions/loop-guard      repeat/context/search guard
  -> qwen-server on :9931 (llama-server, one profile at a time; profiles in ~/.local/share/llm-models/profiles/)
  -> ~/.local/share/cartridges/ (Python/C++ tools and cartridges)
```

`cos` is a wrapper around Pi. It loads `~/.config/cos/env`, starts the model server if needed, puts the cartridge
tools on `PATH`, and runs Pi with `PI_CODING_AGENT_DIR` pointing at COS's own agent folder. A user's own Pi and
`~/.pi/agent` are never touched.

### Repository layout

| Path | Role |
|---|---|
| `bin/` | User-facing launchers and tools: `cos`, `cos-tour`, `cos-chat`, `cos-job`, `cos-desktop`, `cos-train`, `cos-voice`, `cos-doctor`, `cos-index`, `qwen-server`, index/verification helpers |
| `cartridges/` | Modes, packs, lookup engine, desktop actions, training pipeline, evals, benchmarks, embedded harnesses |
| `cartridges/train/` | `cos-train` (`ct/`), LoRA runner (`runner/train_lora.py`), ablation helpers, training tests/data |
| `cartridges/lookup/` | Lookup CLI/engine (`lk/`), C++ `lookupd`/`lkbuild`, eval sets and tests |
| `cartridges/desktop/` | Desktop router/actions/verification (`dk/`), QML panel (`panel/`), tests |
| `cartridges/bin/` | Tools installed into `~/.local/share/cartridges/bin`: `kb`, `ecalc`, `verify`, `esp-board`, `lookup`, `vote`, `pyrun`, `sandbox`, `cart-eval`, ... |
| `pi-agent/` | Pi config template: `AGENTS.md` rules, `models.json`, `settings.json`, extensions |
| `templates/` | llama-server profile templates and chat template |
| `lib/` + `install.sh` | Installer steps, hardware/package detection, resume stamps |
| `manifests/` | Pinned models, archives, packages, Node/Pi versions |
| `tests/` | Shell tests (`tests/run.sh`), Node/TypeScript extension tests, live/manual checks |
| `docs/` | User and developer documentation |

### Runtime state and configuration

| Path | Contents |
|---|---|
| `~/.config/cos/env` | Machine paths and installed feature settings (`LLAMA_DIR`, `LLAMA_DEVICE`, voice, lookup folders) |
| `~/.config/cos/answers.env` | Installer answers (only read by `install.sh`) |
| `~/.config/cos/agent.json` | Per-model names chosen with `/name` |
| `~/.config/cos/voice.json` | Voice settings saved by `/voice` |
| `~/.config/cos/sampling.json` | `/temperature` override |
| `~/.local/share/cos/agent/` | COS's Pi folder: `AGENTS.md`, `models.json`, `settings.json`, extensions, sessions, keys |
| `~/.local/share/cos/training/` | Feedback, rules, datasets, jobs, adapters, evals, deployments (`COS_TRAIN_HOME` moves it) |
| `~/.local/share/cartridges/` | Installed cartridges, tools, lookup/lk/, eval runs, casebooks and `kb` |
| `~/.local/share/llm-models/` | GGUF models, server profiles, lookup models and book text copies |
| `~/.local/state/qwen-server/` | Server log, PID and active profile |
| `~/.local/state/cos/` | Request log, background jobs, install log |
| `~/.local/state/cos-voice/`, `~/.local/state/lookup/` | Voice and lookup logs/state |

## Invariants to preserve

### Prompt cache and tool lists

The local server is fast in conversation because it reuses the longest matching prompt prefix. Changes that rewrite the
head of a prompt make it reread the whole conversation:

- Do not change the tool list between turns unless the mode category actually changes. `cartridges.ts` emits notes as
  hidden messages; `notes-first` places them before the question. `training` toggles its train-mode tools only when the
  train/non-train state changes.
- Keep mode/pack notes stable and once per session (again after compaction, with a superseded-note marker when rules
  change).
- Fold old tool output in chunks (`FOLD_STEP`) so the fold point does not move every turn.
- `loop-guard` blocks calls instead of changing the active tool list.
- `cartridges.ts` logs one line per model request with a hash of tools + system prompt; `cartridges/bench/cache_report.py`
  uses it to spot prompt-head churn. Keep the `head` meaning stable.
- Prompt caching stays off for every LoRA/tuned profile: llama.cpp can reuse a mismatched cached prefix with an adapter
  and repeat an earlier answer. `write_profile` writes `no-cache-prompt` and `cache-ram 0`; `qwen-server` forces those
  flags for any profile with a `lora` line; `cartridges.ts` (agent turns and summaries), `ct/server.py`'s `chat` and
  lookup's `llm.py` send `cache_prompt: false` whenever a tuned profile is active.

### Model server and GPU profiles

- One model fits on the GPU at a time. `qwen-server switch` stops the current server and starts the requested profile.
- `COS_KEEP_PROFILE=1` prevents Pi from switching profiles during evaluations/tests of a candidate.
- Tuned profiles written by `cos-train deploy` cap `ctx-size` at 32768 and `ubatch-size` at 128, disable prompt caching
  (`no-cache-prompt`, `cache-ram 0`), and the model picker's `contextWindow` is set to match; this leaves VRAM headroom
  for the adapter and CUDA graphs on a 4 GB card. The installer's `pi_models` preserves that cap when rewriting
  `models.json`. Existing deployed profiles get the same no-cache flags from `qwen-server` at startup.
- Training stops the server, runs the trainer with the whole GPU, and restarts the original profile in a `finally`
  block. A failed job still restarts the server.

### Training and deployment

- Feedback records live in `~/.local/share/cos/training/feedback.jsonl`; only the person's prompt/reply/correction are
  kept (never panel attachments or tool output), and feedback records store session paths as opaque hashes.
- Datasets redact secrets/e-mail/home paths, hash session paths, lint refusals/hedging, deduplicate, and split holdout
  by session; a single-session dataset stays in training. Self-written replay/preserve answers never enter the holdout.
- Colab bundles are portable: `job.json` and the dataset manifest use `model.gguf`/`dataset/` relative paths, and
  `colab_bundle` re-hashes session fields when bundling a dataset built by an older version.
- The trainer venv is considered ready only with its `.ready` marker (written after pinned packages install) or a
  legacy environment containing both `torch` and `unsloth`; `make_venv` clears the marker before reinstalling.
- Training recipes leave residual writers out of ablated slots unless a refusal direction protects them.
- The local runner selects the largest sequence length that fits (down to `MIN_SEQ = 256`), records
  `max_seq_length`, and writes `result.json` even on failure.
- `cos-train deploy` requires a trained adapter, a matching base model and a passed `cos-train eval` (the job's
  `gate`), unless `--force`; it is reversible with `cos-train rollback`.
- A `/bad` is never training data on its own: `rules from-feedback` drafts a rule from it (tested on its question), and
  the `/good` of the answer given again (`revises`) makes a preference pair.
- Tuned profiles are per-name and shared across slots; `rollback` restores the previous default/profile and job status.

### Extension UI and safety

- Destructive/stopping operations (`rule_activate`, `job_run`, `deploy`, `rollback`, Colab bundles) ask through
  `ctx.ui.confirm` and refuse/decline when there is no UI or the person says no.
- `cos-chat` and `cos-desktop` mark attachments as data and escape closing tags; selected/screen text is never treated
  as instructions. Runtime folders for chat, grabs, lookupd and attachments are private (owned by the user, mode 700,
  never a symlink); without `XDG_RUNTIME_DIR` the fallback is the per-user `/tmp/cos-<uid>`, and attachment files are
  written mode 600.
- Desktop actions validate arguments before running and verify the desktop state afterwards; `ok` is only true when
  verified.
- The installer wizard asks against a seeded copy of the previous answers file and its books sidecar, replacing them
  only after the final confirmation so a cancel or error leaves the original state untouched.

## Testing

Fast suites (no GPU required):

```bash
# Shell installer + CLI tests (also runs the coverage gate for lib/ and install.sh)
bash tests/run.sh
bash tests/run.sh cos_train          # filter by test name substring

# Python
cd cartridges/train && python3 -B -m unittest discover -s tests -t .
cd cartridges/lookup && python3 -B -m unittest discover -s tests -t .
cd cartridges/desktop && python3 -B -m unittest discover -s tests -t .

# TypeScript extensions (Node strips types)
node --test tests/*.test.ts

# C++ lookup tools
make -C cartridges/lookup/src
```

Manual/live checks (touch the GPU, model server, audio or desktop; not part of `tests/run.sh`):

- `tests/train_live.sh` — trains a real LoRA adapter in a temporary `COS_TRAIN_HOME`, exports the GGUF, measures KL
  divergence from the base model with `llama-perplexity`, deploys it in a temporary picker and checks a multi-turn
  related/unrelated/tool-result conversation on the tuned profile. Stops/restarts the model server.
- `tests/voice_models_live.sh` — voice/speech checks against real models.
- `tests/context_live.py` — long-session context budget/prompt-cache check on the real stack.
- `tests/chat_template_live.py` — chat template reasoning-preservation check.
- `cartridges/bin/cart-selftest` — verifier self-test; `cartridges/bin/cart-eval --quick` — full-agent eval set.
- `tests/containers.sh IMAGE` — test suite and dry-run install in a fresh distro container (CI runs several).

When adding a test:

- Shell tests live in `tests/test_*.sh` as `t_name` functions; `tests/run.sh` runs each in a fresh `TMP`/`HOME` with
  stubs from `tests/lib.sh`. New functions in `lib/` or `install.sh` need a reference in a shell test (coverage gate).
- Python tests use `tests/base.py`/`TestBase` fixtures and temporary state; no live server or GPU.
- Extension tests import the real extension with a fake Pi and temporary `HOME`; set `COS_REQUEST_LOG` etc. before import.
- Keep test names descriptive and assert failure behavior, not just success.

## Review and maintenance notes

- **Bugs:** prefer fixing error paths (timeouts, missing files, corrupt results, partial state) and adding a regression
  test. Keep user-visible failures honest: never report success when a subprocess failed or a step was skipped.
- **Simplification:** generated per-machine content (for example the library map) does not belong in templates; remove
  dead files/data rather than leaving alternatives. Templates and manifests are copied to user machines, so keep them
  accurate and free of machine-specific values.
- **Optimization:** the hot paths are the Pi request hooks (`before_provider_request`, `context`), `loop-guard`'s
  per-tool-call checks, speech streaming, lookup service startup/HTTP, C++ index parsing, and repeated training dataset
  reads. Cache by stat/reference where possible, but keep correctness when files change (key/sampling/temperature cache
  invalidation) and preserve exact prompt/fold semantics. Prefer streaming hashes and incremental scans over rereading
  or rescanning whole buffers.
- **Docs:** update the relevant `docs/*.md` and `docs/CHEATSHEET.md` when commands, paths or behavior change; keep
  `cartridges/README.md` and `cartridges/lookup/README.md` aligned with the installed code.
