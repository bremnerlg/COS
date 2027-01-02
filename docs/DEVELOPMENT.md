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
       -> pi-agent/extensions/training        /train (good, bad, better, synthesize, run, status, cancel, deploy, undo, list, forget)
       -> pi-agent/extensions/voice           /voice, /say, dictation, spoken replies
       -> pi-agent/extensions/desktop         instant desktop commands, tools, panel bridge
       -> pi-agent/extensions/workbench       /doctor, /bg, /notebook, ESP32 board tools
       -> pi-agent/extensions/loop-guard      repeat/context/search guard
       -> pi-agent/extensions/logo            the COS mark as the startup header
       -> pi-agent/extensions/options         the Options bar and panel, prompt keys (Standard, Emacs, Vim), settings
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
| `lib/` + `install.sh` | Installer steps, hardware/package detection, resume stamps; `lib/logo_art.py` builds the startup header's art |
| `manifests/` | Pinned models, archives, packages, Node/Pi versions |
| `tests/` | Shell tests (`tests/run.sh`), Node/TypeScript extension tests, live/manual checks |
| `docs/` | User and developer documentation; `docs/assets/` holds the COS mark and lockup |

The startup header is the COS mark, `docs/assets/cos-mark.png`, drawn in half blocks at four sizes. Its art in
`pi-agent/extensions/logo/art.ts` is generated: after changing the mark, run `python3 lib/logo_art.py` (needs
ImageMagick), which also rewrites `docs/assets/cos-logo.ansi` (`cat` it to see the largest size) and
`cos-logo-preview.png`. `tests/logo_extension.test.ts` fails while `art.ts` is out of date.

On Omarchy, `~/.pi/agent/extensions/omarchy` links Omarchy's Pi package (web_search, web_fetch, a footer and a
backdrop); an install that started in `~/.pi/agent` copied that link into COS's folder. Its backdrop sets the header
too and loads after `logo`, so `pi-agent/settings.json` leaves that one file out
(`"extensions": ["-extensions/omarchy/extensions/backdrop.ts"]`); the rest of the package still loads.

### Runtime state and configuration

| Path | Contents |
|---|---|
| `~/.config/cos/env` | Machine paths and installed feature settings (`LLAMA_DIR`, `LLAMA_DEVICE`, voice, lookup folders) |
| `~/.config/cos/answers.env` | Installer answers (only read by `install.sh`) |
| `~/.config/cos/hf.token` | The Hugging Face token for gated models set in Options (mode 0600; `HF_TOKEN` and Hugging Face's own token file come first) |
| `~/.local/state/cos/pulls/ID.json` | Each Hugging Face download's progress, written by `cos-hf` (`COS_PULLS_DIR` moves it) |
| `~/.config/cos/settings.json` | Options' settings that differ from their defaults (`cartridges/lib/settings.json` is the schema; `pi-agent/extensions/options/settings.ts`, `cartridges/lib/cossettings.py` and `cos-settings` read it; `COS_SETTINGS_FILE` moves it) |
| `~/.config/cos/agent.json` | Per-model names chosen in Options › Assistant names or with `/name` |
| `~/.config/cos/voice.json` | Voice settings saved in Options › Voice or by `/voice` |
| `~/.config/cos/sampling.json` | The temperature for every mode (Options › Temperature, `/temperature`) |
| `~/.config/cos/sources.json` | Sources turned off with `/source` (`{"off": [lookup keys, tool names]}`); `lk/conf.py` `switched_off` and the sources extension read it (`COS_SOURCES_FILE` moves it) |
| `~/.local/share/cos/agent/` | COS's Pi folder: `AGENTS.md`, `models.json`, `settings.json`, extensions, sessions, keys |
| `~/.local/share/cos/training/` | Feedback, rules, datasets, jobs, adapters, evals, deployments (`COS_TRAIN_HOME` moves it) |
| `~/.local/share/cartridges/` | Installed cartridges, tools, lookup/lk/, eval runs, casebooks and `kb` |
| `~/.local/share/llm-models/` | GGUF models, server profiles, lookup models and book text copies |
| `~/.local/state/qwen-server/` | Server log, PID and active profile |
| `~/.local/share/llm-models/profiles/PROFILE.local.conf` | Options' changes to a profile (Models & server › Model server): `key value` replaces the key or adds it, `!key` removes it. `qwen-server` and `cos-train` (`ct/server.py` `profile_lines`) read it after the profile; the installer never writes it |
| `~/.local/state/cos/speed.json` | Each profile's last 20 generation speeds on this computer, from llama-server's `timings` (`models/server.ts` `recordSpeed`), started afresh when its model changes |
| `~/.local/state/cos/state` | The installer's step stamps, the llama.cpp build it installed, and the speed probe's results (`probe_gpu_tps`, `probe_cpu_tps`) |
| `~/.local/state/cos/` | Request log, background jobs, install log |
| `~/.local/state/cos-voice/`, `~/.local/state/lookup/` | Voice and lookup logs/state |

## Invariants to preserve

### Prompt cache and tool lists

The local server is fast in conversation because it reuses the longest matching prompt prefix. Changes that rewrite the
head of a prompt make it reread the whole conversation:

- Do not change the tool list between turns unless the mode category actually changes. `cartridges.ts` emits notes as
  hidden messages; `notes-first` places them before the question.
- Per-prompt state starts in `before_agent_start` and again at a user `message_start`: a prompt typed or dictated
  while COS answers joins the running run without a `before_agent_start` (cartridges, loop-guard, lookup, desktop and
  notes-first do both).
- Keep mode/pack notes stable and once per session (again after compaction, with a superseded-note marker when rules
  change).
- Fold old tool output in chunks (`FOLD_STEP`) so the fold point does not move every turn.
- `loop-guard` blocks calls instead of changing the active tool list. The sources extension (`/source`) changes it
  only at a session's start and when the person turns a tool source on or off, once per change; a call to a tool
  turned off is also blocked. A lookup source turned off is left out by the lookup engine (`engine.available`), not
  by the tool list.
- `cartridges.ts` logs one line per model request with a hash of tools + system prompt; `cartridges/bench/cache_report.py`
  uses it to spot prompt-head churn. Keep the `head` meaning stable.
- Prompt caching stays off for every LoRA/tuned profile: llama.cpp can reuse a mismatched cached prefix with an adapter
  and repeat an earlier answer. `write_profile` writes `no-cache-prompt` and `cache-ram 0`; `qwen-server` forces those
  flags for any profile with a `lora` line; `cartridges.ts` (agent turns and summaries), `ct/server.py`'s `chat` and
  lookup's `llm.py` send `cache_prompt: false` whenever a tuned profile is active.

### Model server and GPU profiles

- One model fits on the GPU at a time. `qwen-server switch` stops the current server and starts the requested profile.
- `COS_KEEP_PROFILE=1` prevents Pi from switching profiles during evaluations/tests of a candidate.
- The models extension (`pi-agent/extensions/models/`) writes a `found-NAME` profile for each GGUF chat model in
  Hugging Face's cache, Ollama's store and the models folder that no other profile serves, and registers them as the
  `found` provider. It owns only the profiles whose first line is its `FOUND_MARK`, rewrites them on every scan and
  removes those whose model is gone; `cartridges.ts` `profileFor` maps a `found-*` id to its profile. A model with an
  MTP layer (`nextn_predict_layers`) gets the fast profile's drafting flags.
- The Hugging Face page of Options (`models/hf.ts`) searches Hugging Face's API itself and draws its pages with
  `options/menu.ts` (a remote search with `remoteMin: 0` and a `remoteKey` of the sort and filters). Downloads run in
  `cos-hf`'s detached worker (`cartridges/lib/coshf.py`, standard library only), which writes only under
  `llm-models/hf/ORG/NAME/`, resumes a `.part` with a Range request, checks the sha256 before renaming, and records
  its progress in `~/.local/state/cos/pulls/ID.json`; `watchPulls` reads those files for the status line and the bar
  chip and rescans when one finishes. The token goes to `HF_ENDPOINT`'s host only: `coshf` sends it with
  `add_unredirected_header` and adds it again only on redirects to that host, and `hf.ts` follows no redirect to
  another host. What fits is worked out from this computer's own graphics memory and RAM (`models/hardware.ts`).
  Tests: `tests/models_hf.test.ts` (a fake fetch) and `cartridges/lib/tests/test_coshf.py` (a local fake server).
- The Model server page of Options (`models/server.ts`) keeps an assistant's changes in the page until Apply, then
  writes `PROFILE.local.conf` and, when the server runs that profile, restarts it; a failed restart puts the previous
  file back, restarts with it and shows the server's reason. Making a found model an assistant's model sets its
  `model` line, a context it supports, and removes the MTP and Qwen3.5 chat-template lines it cannot use. The
  models extension records each reply's speed from the last stream chunk's `timings` (`provider_stream_event`); the
  bar's chip names the running assistant when it is measured below Options' speed target. Tests:
  `tests/models_server.test.ts`, `t_qwen_server_applies_a_profiles_local_changes_after_it`.
- The installer chooses every default on the machine it installs on (`install.sh` `default_for`, `lib/catalog.sh`).
  `step_probe` runs the installed `llama-bench` with the catalogue's 0.8B row on the server's GPU and on the CPU
  (`-dev none`); `est_tps` turns the two rates into an estimate for each row (bytes read per token over the device's
  rate, a fixed GPU cost per token of `PROBE_FIXED_PCT` percent of the probe's, the active share of a
  mixture-of-experts model, `MTP_GAIN_PCT` for an MTP layer fully on the GPU). `default_for` takes the strongest row
  up to the slot's tuned model that reaches `SPEED_TARGET` (20 tok/s unless the wizard's answer says otherwise), else
  the fastest; with no probe (offline, `--no-probe`, or a run that failed) it falls back to the rule from the
  detected hardware alone. The wizard stores `auto` for a slot, so the choice is made when the models step reads it,
  after the probe. `manifests/models.tsv` holds model facts only, never a speed; tuned profiles grow their context
  beyond a 4 GB card with `tuned_ctx`. Tests fake `llama-bench` and the hardware (`tests/test_install.sh`,
  `tests/test_catalog.sh`, `tests/test_steps.sh`).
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
  `gate`), unless `--force`; it is reversible with `cos-train rollback`. `/train deploy` takes its choices from
  `pipeline.deployable` (trained runs not deployed now, with their verdicts) and passes `--force` only after the person
  picked an adapter that did not pass; the base-model check is never overridden.
- A `/train bad` is never training data on its own: `/train synthesize` (`ct/synth.py`) writes examples from its reason
  that the person approves, and a `/train better` on the same answer makes a preference pair.
- Rules and training are separate: only `/pref` (`pi-agent/extensions/pref/`) makes, tests and turns rules on;
  `/train` never changes one, and `/train synthesize` only reads one to write examples of it.
- No DPO pair differs in length by more than `dataset.PAIR_LENGTH_SHARE` of its rejected answer (a wider one is kept as
  its SFT example), so no adapter learns a length; `ct/synth.py` writes its examples within `LENGTH_SHARE`.
- Tuned profiles are per-name and shared across slots; `rollback` restores the previous default/profile and job status.

### Editing keys, in the terminal and the panel

- The prompt's Emacs and Vim keys are `options/emacs.ts` and `options/vim.ts`, pure engines over the lines and the
  cursor. `CosEditor` (`options/editor.ts`) runs them before Pi's own handling, so a key an engine takes never reaches
  Pi's app actions or extension shortcuts. A key Pi needs is either left alone by the engines or given a second key:
  `options/pikeys.ts` adds Emacs mode's Alt+M, Shift+Alt+M, Alt+H and Alt+E for the Pi actions on Ctrl+P, Ctrl+T and
  Ctrl+G, and removes only what it added (`~/.config/cos/keys-added.json`). While a reply is written (`ctx.isIdle()`),
  Esc goes straight to Pi in Vim's INSERT and Emacs' Ctrl+G stops the reply.
- The COS panel runs the same engines: `cartridges/desktop/panel-keys.mjs` makes `panel/EditKeys.js` from `vim.ts` and
  `emacs.ts` (types stripped, object spread written as `Object.assign`, checked for what the shell's JavaScript lacks).
  Run `node cartridges/desktop/panel-keys.mjs` after changing either engine; `tests/desktop_panel_keys.test.ts` fails
  while `EditKeys.js` is out of date. `panel/PanelKeys.js` applies the engines' steps as `editor.ts` does and holds the
  answer's keys (`resultKey`); `panel/PanelOptions.js` is the panel's `menu.ts` and `bar.ts`.
- A key that records something (the panel's rating keys, `/train good` and `/train bad`) is never a key a mode uses to
  cancel: Emacs mode rates with Alt+G and Alt+X, and its Ctrl+G closes.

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
cd cartridges/lib && python3 -B -m unittest discover -s tests -t .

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
- `tests/prompt_loop_live.py [--rounds N] [--voice]` — the prompt and response loop under stress on the real stack (Pi
  in RPC mode, every extension but voice): sessions of short follow-ups, repeated and instruction-like prompts, mode
  changes, `/quick`, small talk and prompts typed while COS answers. Fails on a reply that recites instructions or
  introduces itself unasked, a reply that says nothing but "Sir.", a placeholder source ("[1] Title - URL"), a source
  no tool result of the session holds, a tool call written out as text, a formula in reply to small talk, a source list
  or an ANSWER: line in reply to small talk, a response cut off at the output limit, a prompt that never reached the
  model or got no answer, or a changed system prompt. A reply a guard sent back counts as caught, not failed.
  `--check FILE...` re-checks captures kept with `--keep DIR`. `tests/prompt_loop.test.ts` checks the same request
  structure without a model, over seeded random sessions.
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
