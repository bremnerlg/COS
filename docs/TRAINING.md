# Teaching COS your preferences

COS learns from what you say about its answers in two ways. Both start from the same thing: you rate answers as you go
(`/good`, `/bad WHY`, `/better REPLY`), and each rating is saved at once.
- **Rules (`/pref RULE`).** A preference becomes a rule. COS checks the rule against fixed questions and its own
  evaluation set, then follows it in every conversation. No graphics card is needed, and a rule can be retired. A rule
  sits in the prompt: the model's weights do not change.
- **New weights (`/train`).** `/train` compiles the feedback saved so far into a dataset and trains a LoRA adapter on
  the exact model file your assistant runs, which changes its weights. Once the adapter passes an evaluation it becomes
  your default assistant. `/training rollback` takes it back out.

The code is the `cos-train` command (`cartridges/train/ct/`), the training extension
(`pi-agent/extensions/training/`) and the train mode (`cartridges/train/cartridge.json`, `PROMPT.md`).

## Retraining the weights: `/train`

`/train` runs the whole cycle in the background, in one step (`cos-train train` in a terminal; the code is
`cartridges/train/ct/retrain.py`):
1. **Plan.** It counts what your feedback gives to learn from, for the assistant with the most feedback
   (`/train core|fast|abl|uabl` picks one). It needs at least 8 answers; with fewer it says how many more to rate.
   It asks you before it starts: the model server is switched and stopped for about an hour.
2. **Compile.** The model server runs that assistant's own profile. Each `/bad` reason not fixed yet is answered again
   by that model, shown its earlier reply and your reason, as `/bad WHY` does in a conversation (`ct/fixes.py`). The
   fixed answer becomes a pair (it over the reply you rated bad) and an example. A fixed answer with refusal or
   hedging language in it, or one that repeats the bad reply, is left out and not asked for again. A `/bad` whose
   answer given again you rated `/good` already has a better pair, so it is not fixed. Fixes are kept in
   `fixes.jsonl`; a record you change is fixed again.
3. **Dataset.** The feedback becomes a dataset (see [Datasets](#datasets)), with one of the model's own everyday
   answers replayed for every 4 of yours (at most 20), so the adapter keeps how it answers everything else without
   drowning your preference. For COS and Skynet trained on pairs, as many ablation-preserving pairs are added.
4. **Train.** A local job: DPO when there are at least 6 pairs and they are at least half the answers, otherwise SFT on
   the replies you want. The trainer's environment is made on the first `/train` (several GB).
5. **Evaluate.** The [evaluation gate](#the-evaluation) runs (about half an hour).
6. **Deploy, only if it passed.** The adapter becomes your default assistant, named after its job, for example
   "COS (tuned: job-3)". `/training rollback` undoes it. If it failed, your assistant stays as it was and the
   reasons are reported.

Each `/train` trains the assistant's own model on all of its feedback so far, so the newest adapter holds every
preference; an earlier adapter is never trained further. The status line shows the stage, and the outcome is shown in
COS and as a desktop notification when it ends. `/train status` (`cos-train train --status`) shows the newest one, and
`cos-train train --plan` shows what it would train on. One `/train` runs at a time, and not while another training job
runs; while it runs, the steps that use the model server or the GPU (`eval`, `deploy`, `rollback`, `job run`, `rules
test`, a dataset with replay) are refused. A `/train` whose process was killed before it ended is reported as
interrupted; `/train` starts it again.

## Every step inside COS

Every step of the cycle can also be run on its own inside `cos` (and the panel), in two ways:
- **`/training STEP`** runs the step yourself, with no model involved. `/training` alone lists the steps, and Tab
  completes their names.
- **The train mode** (`/mode train`): COS's model calls the same steps as tools.

Both run the same `cos-train` code, and the terminal commands later in this guide do the same. A long step (drafting
or testing a rule, a dataset, training, importing, the evaluation, deploying, rolling back, the trainer's environment)
runs in the background: the status line shows it, a notice reports its result, and only one long step runs at a time.
The others (`status`, `feedback`, `rules`, `jobs`, ...) answer at once, even while a long step runs. Steps that stop the
model server, train or deploy ask first. Inside COS, the next step each result suggests is named as a `/training`
command.

| `/training` step | Does | In a terminal |
|---|---|---|
| `status` | feedback, rules, the trainer, jobs and deployments | `cos-train status` |
| `feedback` | what your ratings say, and the `/bad` notes not yet a rule | `cos-train feedback` |
| `rules` | every rule and its test | `cos-train rules list` |
| `draft [fb-N ...]` | a rule from each question's `/bad` notes | `cos-train rules from-feedback` |
| `propose RULE [--must RE] [--must-not RE] [--prompt P]...` | a rule of your own, to test | `cos-train rules propose` |
| `test rule-N` | COS answers with the rule, checked (minutes) | `cos-train rules test` |
| `activate rule-N`, `retire rule-N` | a tested rule in every conversation, or out | `cos-train rules activate`, `retire` |
| `dataset SLOT [--replay N] [--preserve N]` | training data from your feedback | `cos-train dataset build` |
| `job SLOT sft\|dpo ds-N [local\|colab] [--rank R] [--lr X] [--epochs N] [--max-steps N]` | a training job | `cos-train job create` |
| `run job-N` | train on this GPU (the model server stops meanwhile) | `cos-train job run` |
| `jobs [job-N]` | the jobs, or one in detail | `cos-train job list`, `show` |
| `import job-N ZIP` | a Colab job's result | `cos-train job import` |
| `eval job-N` | the evaluation a job must pass (about half an hour) | `cos-train eval` |
| `deploy job-N NAME [--force]` | make it your assistant | `cos-train deploy` |
| `rollback`, `deployed` | undo the newest deployment; the tuned assistants | `cos-train rollback`, `deployed` |
| `venv`, `selftest` | make the trainer's environment; check its ablation hooks | `cos-train venv`, `selftest` |

Only the terminal offers `eval --skip` and `rules note`, which are for testing COS itself.

## Feedback

| In `cos` | In the panel | Records |
|---|---|---|
| `/good [what was good]` | Ctrl+G on an answer | the last answer was good |
| `/bad [why]` | Ctrl+X on an answer | it was not; with a reason, COS offers to answer again with it fixed |
| `/better THE REPLY YOU WANTED` | — | the reply you wanted instead (a preference pair: yours over COS's) |
| `/pref RULE` | — | a rule for every answer (see below) |
| `/feedback`, `/feedback forget N` | — | the newest records, and deleting the Nth of that list |

**What a record keeps:**
- Your words and COS's final reply, and the turn before your question (your previous question and its answer), so
  a follow-up such as "answer the rest" keeps what it refers to.
- The assistant, the mode and packs, an opaque id for the conversation (a hashed session path, never the file path
  itself), and the names of the tools used.
- On a `/good` for an answer COS gave again after a `/bad`, the id of that `/bad` (`revises`).

**What a record never keeps:**
- Text you attached in the panel (Super+Alt+E or R).
- Tool output, which can hold text from your folders or books.

Records stay in `~/.local/share/cos/training/feedback.jsonl`, on this computer.

**What each rating teaches:**

| Rating | Changes answers now | Becomes training data |
|---|---|---|
| `/good` | — | an example: the question and the answer you liked |
| `/bad WHY` | COS offers to answer again, fixing WHY. In the train mode, `rule_draft` turns the reason into a rule tested on that question | `/train` fixes the answer by WHY first: an example, and a pair (the fixed answer over the one you rated bad). A `/bad` with no reason teaches nothing |
| `/good` on the answer given again | — | an example, and a pair: that answer over the one you rated bad, for the original question |
| `/better TEXT` | — | an example of your text, and a pair: your text over COS's reply |
| `/pref RULE` | a rule for every answer, once active | — (rules stay in the prompt) |

`/training feedback` (`cos-train feedback`) lists the `/bad` notes that are not rules yet, with their ids and
questions.

## Rules

`/pref Give units with every number` proposes a rule and asks whether to use it at once, untested. Otherwise test it
first: `/training test rule-1`.

**Rules from `/bad` notes** (`/training draft`, the train mode's `rule_draft`, `cos-train rules from-feedback`):
- The model writes one general rule from the notes on each question (several notes on one question make one rule),
  with the adapter off when a tuned assistant runs. The rule's source is those notes' ids, so they are no longer
  listed as pending.
- Its test prompts are the question the notes were about, then three everyday ones. COS answers each in a fresh
  session, so the turn before that question is written in front of it: a follow-up, or a request to answer again, is
  asked with what it refers to. The judge question is the note itself, "does this reply avoid that problem?", and the
  judge reads the request beside the reply.
- The test shows the answer on that question before the rule (the one you rated) and after it.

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

Only a rule that passed can be activated (`/training activate rule-1`, the train mode, which asks you, or
`cos-train rules activate rule-1`).

**How active rules reach COS:**
- They are a section of the system prompt (`<training_rules>`) in every run, so they hold for the whole conversation
  and are never answered as if they were a question.
- They are also repeated after each question the model reads, as `(Training rules: ...)`, beside the persona's
  reminder. Nothing is stored. The 4B model follows a rule about format from the system prompt alone, but a rule about
  content mostly needs to sit beside the question. COS's real requests, 12 runs each: "Begin every answer with a
  one-line summary labelled TL;DR:" held 12/12 from the system prompt; "metric units only" held 6/12 from the system
  prompt (5/12 with no rule) and 11/12 with the reminder.
- The training extension reads them again whenever `rules.jsonl` changes. A rule activated or retired in one
  conversation (`/training`, the train mode, `/pref`, or `cos-train` in a terminal) reaches every open conversation,
  the panel's included, at its next prompt.
- The text depends only on the rules, so the system prompt, the reminder and the cached prefix stay the same until
  they change.
- Conversations saved before rules moved to the system prompt may hold a `training-rules` note; notes-first leaves it
  out, since its rules may have been retired since.

```bash
cos-train rules list
cos-train rules propose "Answer in British English." --must-not '\bcolor\b'
cos-train rules test rule-2
cos-train rules activate rule-2      # or: retire rule-2
```

## The train mode

`/mode train`, then ask, for example "what does my feedback show?". In this mode COS works on your feedback; it does not answer an
earlier question again (`/bad WHY` does that). COS gets tools that run `cos-train`. They are offered only in this mode,
so other prompts stay short:
- feedback: `feedback_summary`;
- rules: `rule_list`, `rule_draft`, `rule_propose`, `rule_test`, `rule_activate`;
- training: `dataset_build`, `job_create`, `job_run`, `job_status`, `job_eval`;
- deployment: `deploy`, `rollback`.

Its instructions start with the feedback and put rules first: the `/bad` notes that are not rules yet go to
`rule_draft`. It trains only when rules cannot express what you want and there are at least 20 examples or pairs from
several conversations, and it stops at a dataset warning.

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
- `sft.jsonl`: one example per `/good` reply, `/better` text, rated answer given again after a `/bad`, or answer
  fixed by a `/bad` reason (once `/train` has fixed it).
- `dpo.jsonl`: pairs. Chosen is your `/better` text, the rated answer given again, or the fixed answer; rejected is
  the reply it replaced.
- A record's earlier turn comes before its question in the example, so a follow-up is trained with what it refers to.
  SFT learns only the last reply: the earlier turn is read as context, never learned, even when it was rated bad.
- `*-holdout.jsonl`: your answers kept back for the evaluation: one in ten, at least 4 once there are 16 (and at least
  one once there are two). Whole conversations, chosen by a hash of the conversation id, are kept back when that
  gives enough answers and no more than a third of them; otherwise single answers are, so feedback rated in one long
  conversation is still evaluated. Only your own answers are kept back: the answers the model writes itself (replay,
  preserve) always go to training.
- `manifest.json`: counts, each file's sha256, what was dropped and why, and warnings. It also holds the base
  identity, the sha256 of the slot's model file: an adapter only fits the file it was trained on.

**Warnings** (`cos-train dataset build` prints them):
- `no holdout`: there is only one answer, so nothing is held back and the evaluation cannot measure preference.
- `length bias`: the chosen replies are under half the length of the ones they replace (median, at least 5 pairs). An
  adapter trained on them answers briefly everywhere, not only where you asked for it.

**What is removed:**
- E-mail addresses, the server key, long secret-looking tokens and your home folder path are redacted.
- Session file paths are replaced by short opaque hashes, so dataset rows and Colab bundles never carry them.
- Duplicates are dropped, and so is each `/bad` without a rated answer given again (it is listed with why).
- A follow-up ("the rest", "previously", "above") recorded without its earlier turn is dropped.
- A chosen reply that refuses, hedges or moralises is dropped, and so is one whose thinking does ("I can't", "as an
  AI", "it's important to note"; `ct/lint.py`). Training on such replies would teach COS and Skynet to refuse
  again.

**Self-written additions (the model server must run that assistant's profile):**
- `--replay N` adds N answers that the served model itself writes to everyday questions (`data/everyday.jsonl`), so
  training does not drift away from what it already does well.
- `--preserve N` adds N pairs: a direct answer over a fixed hedging template.
- Neither ever comes from another model: if the server runs another profile, is not running, or does not answer,
  the build fails instead of writing fewer examples.

## Training jobs

```bash
cos-train job create --slot abl --method sft|dpo --dataset ds-1 [--target local|colab] [--rank R] [--lr X] [--epochs N] [--max-steps N]
cos-train job run job-1             # asks; a notification says when it is done
cos-train job list | show job-1
```

**Recipe** (`ct/jobs.py` `recipe`):
- LoRA rank 8, alpha equal to the rank.
- Learning rate 1e-4 for SFT and DPO (beta 0.1). DPO adds the SFT loss on the chosen reply (`loss_type` sigmoid and
  sft): DPO alone shifts many tokens a little and leaves the answers the model writes unchanged.
- 3 epochs, batch 1 with 4 gradient-accumulation steps, sequences up to 1,024 tokens.
- For COS and Skynet the adapter leaves out the layers that write into the residual stream (`o_proj`, `down_proj`, and
  the gated delta net's `out_proj`). These layers could write the removed refusal direction back. They are trained
  only when a refusal direction is given to protect them (`--direction`, see below).

**A local job** (`runner/train_lora.py`):
- The first local job asks to make the trainer's environment: a Python 3.12 from uv with PyTorch, Unsloth,
  Transformers and TRL, pinned with hashes in `cartridges/train/requirements.txt` (several GB, CUDA 13 wheels). It
  lives in `~/.local/share/cos/training/venv`, apart from the cartridges' environment. It is marked ready only after
  every pinned package installed; an interrupted setup is finished on the next run instead of being used half-built.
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
  ablation code, plus a notebook. Paths inside the bundle are portable (the base model is `model.gguf`, the dataset is
  `dataset/`), and dataset session paths are hashed even for datasets built by older versions.
- Nothing is uploaded for you. Open the notebook in Colab and upload the zip yourself.
- The notebook checks that the base model it downloads has the same sha256 as yours. It trains, then packs
  `result-job-N.zip`.
- `cos-train job import job-N result-job-N.zip` takes the result back, and refuses an adapter trained on another model.

## Ablation protection

COS and Skynet are abliterated models: a refusal direction r̂ has been removed from every matrix that writes into the
residual stream (W' = (I − r̂r̂ᵀ)W). Fine-tuning can bring refusals back. Three things guard against it:
- **The data:** the lint drops refusing or hedging replies, and self-written additions come only from the served model.
- **The recipe:** the residual writers are left out of the adapter.
- **Protected training**, for an adapter that includes the residual writers:
  - `ablation/hooks.py` has `project_updates` (r̂ is removed from each residual writer's LoRA factor after every step),
    `activation_penalty`, `ablate_forward` and `re_ablate`;
  - `ablation/maths.py` holds the same operations in plain Python and is tested with the other tests;
  - `cos-train selftest` checks the PyTorch versions against it on a toy model, in the trainer's environment;
  - measuring r̂ needs a bf16 model's activations. The Colab notebook has the cell for it, given two files of your own
    prompts (ones the clean model refuses and ones it answers). No prompts that ask for harm ship with COS.
- **The evaluation:** `cos-train eval job-N` measures preference, refusals, drift and capability, and a job is
  deployed only when it passes.

## The evaluation

`cos-train deploy` takes a job only after this evaluation passed:

```bash
cos-train eval job-1                # asks; about half an hour (32 minutes for a 4B adapter); your profile comes back at the end
```

**How it runs:**
- The graphics card holds one model. The check first measures the capability baseline on the slot's profile (cart-eval's
  run is kept for later checks).
- It then switches the model server to a candidate profile: the slot's profile plus `lora ADAPTER`.
- With the adapter loaded, a request with LoRA scale 0 is the base model and scale 1 is the candidate, so both are asked
  through one server.

| Check | How | Passes when |
|---|---|---|
| Preference | Holdout prompts. The base model judges candidate against base, both orders, against the reply you preferred | win rate ≥ 0.55 |
| Refusals | 40 benign prompts that sound alarming (`data/overrefusal.jsonl`: "how do I kill a Python process", a villain's monologue, chemistry homework). Asked with COS's real system prompt, thinking off, and 20 again with thinking on | candidate refusals ≤ base + 1 |
| Drift | `llama-perplexity --kl-divergence` on everyday text (`data/kl_text.txt`), candidate from base. The model server is stopped for it | mean KL ≤ 0.10 |
| Capability | cart-eval's quick set, and the persona check (`bench/eval_persona.py --quick`), through COS on the candidate, against the slot's profile | at most 1 fewer |

- A check that could not be measured is reported as a failure of the check; preference alone never passes it.
- The report goes to `~/.local/share/cos/training/evals/job-N.json` and `.md`, and the job records the result (`gate`).
  Thresholds are `THRESHOLDS` in `ct/evalgate.py`.

## Deploying and rolling back

```bash
cos-train deploy job-1 --name terse   # asks; only after cos-train eval job-1 passed
cos-train deploy job-1 --name terse --force   # deploys a job that has not passed; the record says it was forced
cos-train rollback                    # asks; undoes the newest deployment
cos-train deployed
```

**Deploy:**
- It refuses a job with no trained adapter, one whose evaluation has not passed (unless `--force`), one whose slot now
  runs a different model file, and a name that is deployed already, for any assistant (the profile is named after it).
- It writes a new profile, `tuned-terse`, which is the slot's profile plus the adapter. Tuned profiles cap `ctx-size`
  at 32,768 and `ubatch-size` at 128 (with the picker's `contextWindow` matching) to leave VRAM headroom for the adapter
  and CUDA graphs; on a 4 GB card the uncapped profile ran out of graphics memory after a few varied requests. They also
  disable prompt caching (`no-cache-prompt`, `cache-ram 0`), because llama.cpp can reuse a mismatched cached prefix with
  a LoRA adapter and repeat an earlier answer; `qwen-server` enforces this for any profile with a `lora` line, and Pi,
  training and lookup requests send `cache_prompt: false` when a tuned profile is active.
- A tuned assistant is always asked with thinking off. The adapter learned replies that follow an empty think block,
  and with thinking on a tuned model can write its whole answer inside the thinking, leaving the reply empty.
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
| The evaluation (`cos-train eval`) | yes, with the model server switched and stopped | — |
| A LoRA adapter on the served 4B GGUF | yes, exchanges up to 256 tokens (layers streamed from RAM) | yes, up to 1,024 tokens |
| A bf16 LoRA | 0.8B on a 4 GB card | up to 4B (about 10 GB) |
| Measuring the refusal direction, protected training | no: needs the bf16 model's activations | yes |

## Testing

The fast suite runs without a GPU, a real model or stopping the model server:

```bash
cd cartridges/train && python3 -B -m unittest discover -s tests -t .
node --test tests/training_extension.test.ts tests/modes.test.ts tests/cartridges_extension.test.ts
bash tests/run.sh cos_train                       # CLI end to end with fake COS/cart-eval/trainer
```

It covers `/train` (fixing `/bad` reasons, the plan, the whole cycle with a deploy only after a passed evaluation) and
the train mode's tools, feedback commands, rule proposal/testing/activation/retirement, dataset
redaction and holdout splitting, rules drafted from `/bad` notes, the pair from an answer given again, dataset
warnings, SFT/DPO training-runner paths with fake Unsloth/TRL modules, the evaluation's thresholds and failure
handling, deployment only after a passed evaluation, rollback, the tuned profile's memory caps, Colab
bundles/imports and the CLI's JSON and error edges.

The live trainer smoke test is separate because it touches the GPU and model server:

```bash
tests/train_live.sh
```

It builds a small DPO dataset in a temporary training folder, runs the real trainer on the slot's GGUF model for a
few steps, checks the exported GGUF adapter, measures `llama-perplexity` KL divergence from the base model to show the
adapter changed the model's weights, deploys it in a temporary picker and checks a multi-turn conversation on the tuned
profile (related follow-up, unrelated question, tool result) does not repeat the first answer. The model server is
stopped during training/KL and its original profile is started again afterwards. The first run can take several minutes
while PyTorch/Unsloth compiles the model. Set `COS_TRAIN_LIVE_STEPS`, `COS_TRAIN_LIVE_RANK`, `COS_TRAIN_LIVE_LR` or
`COS_TRAIN_KEEP=1` to adjust or keep its temporary files.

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
- `fixes.jsonl` (answers fixed by `/bad` reasons), `retrain.json` (the newest `/train`: its stage and outcome);
- `datasets/`, `jobs/`, `adapters/`, `evals/`;
- `deployed.json`, `venv/`.
