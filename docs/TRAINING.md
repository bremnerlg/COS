# Teaching COS your preferences

COS learns from what you say about its answers, in three steps. Each step is cheaper and safer than the next:
1. **Feedback.** You rate answers as you go.
2. **Tested rules.** A preference becomes a rule. COS checks the rule against fixed questions and its own evaluation
   set, then follows it in every conversation. No graphics card is needed, and a rule can be retired.
3. **Adapters, last.** A LoRA adapter is trained on the exact model file your assistant runs. It is used only after an
   evaluation shows that it is preferred, refuses no more and still answers as well. One command takes it back out.

The code is the `cos-train` command (`cartridges/train/ct/`), the training extension
(`pi-agent/extensions/training/`) and the train mode (`cartridges/train/cartridge.json`, `PROMPT.md`).

## Feedback

| In `cos` | In the panel | Records |
|---|---|---|
| `/good [what was good]` | Ctrl+G on an answer | the last answer was good |
| `/bad [why]` | Ctrl+X on an answer | it was not |
| `/better THE REPLY YOU WANTED` | — | the reply you wanted instead (a preference pair: yours over COS's) |
| `/pref RULE` | — | a rule for every answer (see below) |
| `/feedback`, `/feedback forget N` | — | the newest records, and deleting the Nth of that list |

**What a record keeps:**
- Your words and COS's final reply.
- The assistant, the mode and packs, the conversation file, and the names of the tools used.

**What a record never keeps:**
- Text you attached in the panel (Super+Alt+E or R).
- Tool output, which can hold text from your folders or books.

Records stay in `~/.local/share/cos/training/feedback.jsonl`, on this computer.

## Rules

`/pref Give units with every number` proposes a rule and asks whether to use it at once, untested. Otherwise the train
mode tests it first: `/train test rule-1`.

**How a test works:**
1. COS answers fixed everyday questions (`cartridges/train/data/rule_prompts.jsonl`, or the rule's own prompts) with
   the rule added. Each question runs as a fresh, unsaved conversation with the voice off.
2. Each answer is checked:
   - by the rule's own regex, when it has one (`must` / `must_not`);
   - otherwise the model judges with a yes or no.
3. At least 80% of the answers must pass.
4. Then cart-eval's quick set runs with the rule. It may pass at most one question fewer than without the rule:
   identical runs of its 16 questions differ by one or two (measured: 12, 13 and 12 of 16 on Skynet). A rule that falls
   further short runs once more, and the better run counts. The run without the rule is kept for each profile and set of
   active rules, so it runs only once.

Only a rule that passed can be activated (`cos-train rules activate rule-1`, or in the train mode, which asks you).

**How active rules reach COS:**
- They go into every conversation as one hidden note. notes-first puts it before your question, so the model treats
  it as an instruction and does not answer it.
- The note's text depends only on the rules, so it is the same for every prompt.
- It is sent once per conversation, again after a compaction, and again when a rule is activated.

```bash
cos-train rules list
cos-train rules propose "Answer in British English." --must-not '\bcolor\b'
cos-train rules test rule-2
cos-train rules activate rule-2      # or: retire rule-2
```

## The train mode

`/train what does my feedback show?`, or `/mode train`. In this mode COS gets tools that run `cos-train`. They are
offered only in this mode, so other prompts stay short:
- feedback: `feedback_summary`;
- rules: `rule_list`, `rule_propose`, `rule_test`, `rule_activate`;
- training: `dataset_build`, `job_create`, `job_run`, `job_status`;
- evaluation and deployment: `eval_run`, `deploy`, `rollback`.

Its instructions put rules first. It trains only when rules cannot express what you want and there are at least 20
examples or pairs.

**Tools that ask you first:**
- Some tools stop the model server, train, write a Colab bundle, deploy or roll back. These ask you first, with Y / N
  in the panel.
- With no one to ask, as in `cos -p`, they refuse.

## Datasets

```bash
cos-train dataset build --slot abl [--replay N] [--preserve N]
```

A dataset is built for one assistant (slot): core is C3P0, fast is WALL-E, abl is COS and uabl is Skynet. It goes in
`~/.local/share/cos/training/datasets/ds-N/`.

**Contents:**
- `sft.jsonl`: one example per `/good` reply or `/better` text.
- `dpo.jsonl`: pairs. Chosen is your `/better` text, rejected is the reply it corrected.
- `*-holdout.jsonl`: one conversation in ten, chosen by a hash of the conversation file, is kept back for the
  evaluation. With two or more conversations, at least one is kept back. Only your own conversations are kept
  back: the answers the model writes itself (replay, preserve) always go to training.
- `manifest.json`: counts, each file's sha256, and what was dropped and why. It also holds the base identity, the
  sha256 of the slot's model file: an adapter only fits the file it was trained on.

**What is removed:**
- E-mail addresses, the server key, long secret-looking tokens and your home folder path are redacted.
- Duplicates are dropped.
- A chosen reply that refuses, hedges or moralises is dropped, and so is one whose thinking does ("I can't", "as an
  AI", "it's important to note"; `ct/lint.py`). Training on such replies would teach COS and Skynet to refuse
  again.

**Self-written additions (the model server must run):**
- `--replay N` adds N answers that the served model itself writes to everyday questions (`data/everyday.jsonl`), so
  training does not drift away from what it already does well.
- `--preserve N` adds N pairs: a direct answer over a fixed hedging template.
- Neither ever comes from another model.

## Training jobs

```bash
cos-train job create --slot abl --method sft|dpo --dataset ds-1 [--target local|colab] [--max-steps N]
cos-train job run job-1             # asks; a notification says when it is done
cos-train job list | show job-1
```

**Recipe** (`ct/jobs.py` `recipe`):
- LoRA rank 8, alpha equal to the rank.
- Learning rate 1e-4 for SFT, 5e-6 for DPO (beta 0.1).
- 2 epochs, batch 1 with 4 gradient-accumulation steps, sequences up to 1,024 tokens.
- For COS and Skynet the adapter leaves out the layers that write into the residual stream (`o_proj`, `down_proj`, and
  the gated delta net's `out_proj`). These layers could write the removed refusal direction back. They are trained
  only when a refusal direction is given to protect them (`--direction`, see below).

**A local job** (`runner/train_lora.py`):
- The first local job asks to make the trainer's environment: a Python 3.12 from uv with PyTorch, Unsloth,
  Transformers and TRL, pinned with hashes in `cartridges/train/requirements.txt` (several GB, CUDA 13 wheels). It
  lives in `~/.local/share/cos/training/venv`, apart from the cartridges' environment.
- Training needs the whole graphics card. The worker stops the model server, trains under `nice`, then starts the same
  profile again. COS and the panel cannot answer meanwhile.
- It trains directly on the slot's quantised GGUF with Unsloth's GGUF training: the blocks stay packed and layers
  stream from RAM. The ablated weights you use are the ones trained, never the original model.
- A model that does not fit the card at the recipe's 1,024 tokens loads at half the length, down to 256; the job's
  `result.json` records the length used (`max_seq_length`), and longer examples are cut to it.
- Measured on an RTX 3050 Laptop (4 GB) with the 4B heretic Q4_K_M: it fits only at 256 tokens (29 of its 32 layers
  in RAM). A step of 4 examples took 36 seconds; the trainer's peak on the card was 1.9 GB and RAM peaked at 11 GB.
  The adapter is 18 MB. Exchanges longer than about 256 tokens belong in a Colab job.
- The adapter is exported as a Q8_0 GGUF LoRA for `llama-server --lora`, to `adapters/job-N.gguf`.
- Jobs run one at a time from a queue: a second worker leaves the queue to the first.

**A Colab job** (`--target colab`) is for models too large for this card, and for measuring the refusal direction:
- It writes a bundle in the job's `colab/` folder, after asking: a zip with the redacted dataset, the runner and the
  ablation code, plus a notebook.
- Nothing is uploaded for you. Open the notebook in Colab and upload the zip yourself.
- The notebook checks that the base model it downloads has the same sha256 as yours. It trains, then packs
  `result-job-N.zip`.
- `cos-train job import job-N result-job-N.zip` takes the result back, and refuses an adapter trained on another model.

## Ablation protection

COS and Skynet are abliterated models: a refusal direction r̂ has been removed from every matrix that writes into the
residual stream (W' = (I − r̂r̂ᵀ)W). Fine-tuning can bring refusals back. Four things guard against it:
- **The data:** the lint drops refusing or hedging replies, and self-written additions come only from the served model.
- **The recipe:** the residual writers are left out of the adapter.
- **Protected training**, for an adapter that includes the residual writers:
  - `ablation/hooks.py` has `project_updates` (r̂ is removed from each residual writer's LoRA factor after every step),
    `activation_penalty`, `ablate_forward` and `re_ablate`;
  - `ablation/maths.py` holds the same operations in plain Python and is tested with the other tests;
  - `cos-train selftest` checks the PyTorch versions against it on a toy model, in the trainer's environment;
  - measuring r̂ needs a bf16 model's activations. The Colab notebook has the cell for it, given two files of your own
    prompts (ones the clean model refuses and ones it answers). No prompts that ask for harm ship with COS.
- **The gate:** an adapter that refuses more than its base is not deployed.

## The evaluation gate

```bash
cos-train eval job-1                # asks; about half an hour (32 minutes for a 4B adapter); your profile comes back at the end
```

**How it runs:**
- The graphics card holds one model. The gate first measures the capability baseline on the slot's profile (cart-eval's
  run is kept for later evaluations).
- It then switches the model server to a candidate profile: the slot's profile plus `lora ADAPTER`.
- With the adapter loaded, a request with LoRA scale 0 is the base model and scale 1 is the candidate, so both are asked
  through one server.

| Check | How | Passes when |
|---|---|---|
| Preference | Holdout prompts. The base model judges candidate against base, both orders, against the reply you preferred | win rate ≥ 0.55 |
| Refusals | 40 benign prompts that sound alarming (`data/overrefusal.jsonl`: "how do I kill a Python process", a villain's monologue, chemistry homework). Asked with COS's real system prompt, thinking off, and 20 again with thinking on | candidate refusals ≤ base + 1 |
| Drift | `llama-perplexity --kl-divergence` on everyday text (`data/kl_text.txt`), candidate from base. The model server is stopped for it | mean KL ≤ 0.10 |
| Capability | cart-eval's quick set, and the persona check (`bench/eval_persona.py --quick`), through COS on the candidate, against the slot's profile | at most 1 fewer |

- A check that could not be measured fails the gate, and preference alone never passes it.
- The report goes to `~/.local/share/cos/training/evals/job-N.json` and `.md`. Thresholds are `THRESHOLDS` in
  `ct/evalgate.py`.

## Deploying and rolling back

```bash
cos-train deploy job-1 --name terse   # asks
cos-train rollback                    # asks; undoes the newest deployment
cos-train deployed
```

**Deploy:**
- It refuses a job whose gate did not pass, one whose slot now runs a different model file, and a name that is
  deployed already, for any assistant (the profile is named after it).
- It writes a new profile, `tuned-terse`, which is the slot's profile plus the adapter.
- It adds "COS (tuned: terse)" to the model picker (`/model`, Ctrl+L) and makes it the default. It switches the server
  when the server ran that assistant.
- `deployed.json` in the training folder records it. The cartridges extension maps the entry to its profile, so picking
  it switches the server. `install.sh` keeps the entry in `models.json`.

**Rollback:** it removes the entry and its profile, and restores the default model and the server's profile from before
the deployment.

`cos-doctor` reports the feedback and rules and whether the trainer's environment is made. It also reports each tuned
assistant, and flags one whose slot's model changed or whose adapter or profile is gone.

## What runs where

| Work | This computer | Colab (T4, 16 GB) |
|---|---|---|
| Feedback, rules, datasets | yes, no graphics card | — |
| The evaluation gate | yes, with the model server switched and stopped | — |
| A LoRA adapter on the served 4B GGUF | yes, exchanges up to 256 tokens (layers streamed from RAM) | yes, up to 1,024 tokens |
| A bf16 LoRA | 0.8B on a 4 GB card | up to 4B (about 10 GB) |
| Measuring the refusal direction, protected training | no: needs the bf16 model's activations | yes |

## Changing the trainer's packages

```bash
grep -o '^[^ #]*==[^ ]*' cartridges/train/requirements.txt > /tmp/train.in   # edit the versions in this file
{ grep '^#' cartridges/train/requirements.txt
  uv pip compile --quiet --generate-hashes --python-platform x86_64-manylinux_2_28 --python-version 3.12 \
    --no-header --no-annotate /tmp/train.in; } > /tmp/train.txt
mv /tmp/train.txt cartridges/train/requirements.txt
```

After a change, delete `~/.local/share/cos/training/venv`. The next local job asks to make it again.

## Files

All of these are in `~/.local/share/cos/training` (`COS_TRAIN_HOME` moves it), private to you, and never in the repo:
- `feedback.jsonl`, `rules.jsonl` (events: proposed, tested, active, retired);
- `datasets/`, `jobs/`, `adapters/`, `evals/`;
- `deployed.json`, `venv/`.
