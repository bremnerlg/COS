# COS command cheatsheet

Quick reference for running COS, typing commands inside it, and using the terminal tools. For details, see
[docs/TUTORIAL.md](TUTORIAL.md), [docs/MODES.md](MODES.md), [docs/TRAINING.md](TRAINING.md),
[docs/VOICE.md](VOICE.md), and [docs/DESKTOP.md](DESKTOP.md).

## Start, continue, and tour

| Command | What it does |
|---|---|
| `cos` | Start COS (starts the model server if it is not running). |
| `cos -c` | Continue the most recent conversation. |
| `cos --session FILE` | Continue a specific saved conversation. |
| `cos -p "QUESTION"` | Ask one question, print the answer, and exit. |
| `cos --no-session --mode json -- "PROMPT"` | Run one prompt and print JSON events (for scripts). |
| `cos --voice` | Speak replies for this session. |
| `COS_MODE=research cos -p "QUESTION"` | Pin a mode for a non-interactive run (`quick`, `research`, `design`, `math`, `code`). |
| `cos tour` | Run the interactive tour; then open optional More topics. |
| `cos tour --more` | Open More topics directly. |
| `cos tour --list` | List tour steps and topics without running them. |
| `cos --help` | Show Pi/COS command-line options. |

## Options: every setting, below the prompt

Settings are changed in **Options**, not with commands. Press **↓** at the end of the prompt to reach the Options bar
(`⚙ Options   Skynet   Lookup: medium …`), **←/→** to choose an entry, **Enter** to open it; **↑** or **Esc** goes back
to the prompt. **Alt+O** opens Options from anywhere. Typing searches every setting, sub-pages included.

| Group | What it holds |
|---|---|
| Assistant & modes | Default assistant, thinking level, mode (auto or pinned), temperature, names, per-mode overrides |
| Lookup & sources | Strictness (Off, Low, Medium, Absolute certainty), each source on or off, most claims checked |
| Models & server | Models on this computer, Hugging Face (search and download), Model server (context size, MTP drafting, unload when idle, measured speed), speed target |
| Training & evaluation | Runs and deployments, rules, evaluate after training, each check on or off, thresholds, deploying a run that did not pass |
| Memory & keepsakes | Notebook, casebooks, `/remember`, the request log |
| Voice | Spoken replies, voice, dictation, wake word |
| Interface | Use / commands for settings changes? (off), editing keys, the bar, its chips and hints, the logo, mode notes |

Options › Interface › **Use / commands for settings changes?** puts the settings commands (`/mode`, `/temperature`,
`/source`, `/voice`, `/name`, `/models`, `/options`, Pi's `/settings`, `/model`, `/thinking`) back in the slash menu.
With it off, typing one of them opens its Options page. The other slash commands are directives, always on.

### Editing keys (Options › Interface › Editing keys)

| Mode | At the prompt | In menus (Options, Hugging Face, the review pager) |
|---|---|---|
| Standard | Pi's keys: arrows and the readline basics (Ctrl+A/E/B/F/K/U/W/Y, Alt+B/F/D/Y) | ↑↓ move, PgUp/PgDn, Home/End, Enter or Space open, ← or Esc back; typing searches |
| Emacs | adds Ctrl+P/N (a line, then history), Ctrl+T, Alt+T, Alt+U/L/C, Ctrl+_ (undo), Alt+< Alt+>, Ctrl+G (closes the completion menu, or stops the reply being written) | adds Ctrl+N/P, Ctrl+V/Alt+V, Alt+< Alt+>, Ctrl+F open, Ctrl+B back, Ctrl+S next match, Ctrl+G |
| Vim | starts in INSERT; Esc for NORMAL: h j k l, w b e W B E, 0 ^ $, gg G, f F t T ; ,, d c y with moves and text objects, dd cc yy, x X r ~ D C Y s S p P J, u, Ctrl+R, ., counts, i I a A o O; j on the last line reaches the Options bar | adds j/k, l open, h back, gg/G, Ctrl+D/U, / search, n/N next and previous match, q closes |

On the Options bar, Emacs adds Ctrl+B/F to choose and Ctrl+P or Ctrl+G to go back; Vim adds h/l and k. While a reply is
being written, one Esc stops it in either Vim mode (the mode stays), and Ctrl+G stops it in Emacs mode. The review
pager takes Ctrl+V/Alt+V, Ctrl+D/U, g/G, j/k, Ctrl+G and q in every mode.

The Emacs prompt keys take Ctrl+P, Ctrl+T and Ctrl+G before Pi sees them, so in Emacs mode Pi's actions on those keys
have a second key: **Alt+M** and **Shift+Alt+M** cycle models (Ctrl+P), **Alt+H** shows or hides thinking (Ctrl+T),
**Alt+E** opens the external editor (Ctrl+G). COS adds them to `keybindings.json` in its Pi folder, and takes them out
again when the mode changes.

## Commands inside COS

Type `/` to browse commands. Slash commands are case-insensitive where shown.

### Modes, model, and session

| Command | What it does |
|---|---|
| `/quick QUESTION` | One prompt in quick mode: fast lookup and a short answer. |
| `/research QUESTION` | One prompt in research mode: thorough, structured, cited report. |
| `/design QUESTION` | One prompt in design mode: distinct options and a recommendation. |
| `/math QUESTION` | One prompt in maths mode: computes with SymPy/Python and checks it. |
| `/code QUESTION` | One prompt in coding mode: writes, verifies, and tests code. |
| `/mode quick\|research\|design\|math\|code` | Pin a mode for every prompt until `/mode auto`. |
| `/mode auto` | Let COS route each prompt automatically. |
| `/model` | Pick an assistant (same as **Ctrl+L**): C3P0, WALL-E, COS, Skynet, a deployed tuned model, or a model found on this computer. |
| `/models` | Every model found from Hugging Face's cache, Ollama's store and COS's models folder, with its `/model` name or why it cannot run. |
| `cos-hf search WORDS` · `cos-hf files ORG/NAME` · `cos-hf pull ORG/NAME FILE` · `cos-hf pulls` · `cos-hf cancel ID` | Hugging Face from a terminal (Options › Models & server › Hugging Face does the same inside COS). Downloads go to `~/.local/share/llm-models/hf/ORG/NAME/`, keep running after COS closes, resume when pulled again, and are checked against Hugging Face's sha256. |
| `/temperature 0.2` to `/temperature 1.0` | Set one sampling temperature for every mode. |
| `/temperature default` | Return to each mode's own temperature. |
| `/name NAME` | Show or rename the current assistant (also its wake word). |
| `/voice name NAME` | Same name change through the voice settings. |

### Library, search, notebook, and background research

| Command | What it does |
|---|---|
| `/ask [steps:] [scope:KEY] QUESTION` | Answer from the offline library with checked quotes, without letting the model rewrite them. |
| `/find QUERY` | List the top matching library pages, with no generated answer. |
| `/why` | Show how the last lookup answer was reached (plan, pages, verdicts). |
| `/source disable NAME...` | Turn information sources off: `wikipedia`, `stackexchange`, `devdocs`, `libretexts`, `lookup` (every downloaded source), `websearch`, `webfetch`, `web`, `library`, or one source by key or label (`so`, `Wiktionary`). |
| `/source enable NAME...` | Turn them back on. |
| `/source list` | Every source and whether it is on. |
| `/source` | The Sources page of Options (Enter turns a source on or off). |
| `/options` | Options: every COS setting (also **↓** from the prompt, then **Enter**, or **Alt+O**). |
| `/lookup status` | Show lookup service status. |
| `/lookup stop` | Stop the lookup services. |
| `/bg QUESTION` | Queue a research question in the background; the answer is saved in `/notebook`. |
| `/notebook` | List the notes COS kept from searches and background research, newest first. |
| `/notebook forget N` | Delete the Nth note listed by `/notebook`. |

### Memory, rules, feedback, and training

| Command | What it does |
|---|---|
| `/remember FACT` | Save a fact in persistent memory for later conversations. |
| `/recall` | Show the current persistent memory. |
| `/train good [WHY]` | Record that the last answer was good. |
| `/train bad WHY` | Record that the last answer was not good, and why. |
| `/train better THE REPLY YOU WANTED` | Record the reply you wanted instead (a training pair: yours over COS's). |
| `/pref add RULE` | A rule for every answer; asks whether to use it at once, untested. |
| `/pref list` | Every rule, whether it is on and how its test went. |
| `/pref test N` | Test rule N on COS's answers; offers to turn it on when it passes. |
| `/pref on N`, `/pref off N` | Use rule N in every answer, or stop. |
| `/train synthesize [N] [FEEDBACK...\|all\|select]` | COS writes N examples (3) of your feedback not yet used; of the feedback named (its number in `/train list`, or `fb-3`), of every piece in turn, or of one picked from a menu. Keep, correct, skip or discard them. Nothing is trained. |
| `/train run` | In the background: build the training data from your feedback and the examples you kept and, with enough of them, train and evaluate an adapter. |
| `/train status` | The run's stages, the training step and time left, and your feedback at a glance. |
| `/train cancel` | Stop the run and remove what it made (your approved examples stay). |
| `/train deploy`, `/train undo` | Use the newest adapter as your assistant (when it did not pass its evaluation, COS asks whether to deploy it anyway or the newest that passed); take the newest deployment back out. |
| `/train list`, `/train forget N` | The newest feedback records; delete the Nth of that list. |
| `/train forget all` | Delete every feedback record and the examples approved from them (asks first). |
| `/train forget user all` | Delete your own feedback records; the examples written from them stay. |
| `/train forget synthetic all\|feedback\|RULE` | Delete the examples COS wrote: all, those from your feedback, or those of a rule (alone: how many of each). |

Example: `/train bad you skipped a question`, `/train synthesize 5`, then `/train run` and `/train status`. For more
examples of the same feedback later: `/train list`, then `/train synthesize 5 1` (the newest record).

### Voice, desktop, and health

| Command | What it does |
|---|---|
| `/voice` | Open Options › Voice settings (spoken replies, preset, speed, wake word, dictation). |
| `/voice on` / `/voice off` | Turn spoken replies on or off. |
| `/voice preset NAME` | Choose a voice; `/voice preset` lists them. |
| `/voice speed WPM` | Set speaking speed (80–450); `/voice speed default` resets it. |
| `/voice brief` | Speak only the first paragraph of long replies. |
| `/voice autosend` | Send dictated words immediately instead of leaving them in the prompt box. |
| `/voice until pause\|phrase\|key` | Choose what ends dictation. |
| `/voice wake` | Toggle listening for the assistant's name while idle. |
| `/voice check` | Test the microphone/speaker voice setup. |
| `/voice stop` | Stop speaking and cancel dictation (same as **Alt+S**). |
| `/voice converse` | Toggle hands-free listen → send → speak → listen mode. |
| `/say TEXT` | Speak TEXT in the current voice. |
| `/desktop reflex on\|off` | Toggle instant desktop commands without the model. |
| `/desktop` | Show the current desktop state. |
| `/doctor` | Check every part of COS and show fixes for problems. |
| `/doctor online` | Also check that web search can reach its service. |

Desktop commands also work as plain phrases, for example: “open spotify”, “set the volume to 20 percent”,
“set the brightness to 60”, “play”, “next song”, “remind me in 10 minutes to check the oven”, or “what time is it?”.
See [docs/DESKTOP.md](DESKTOP.md) for the full list.

## Keyboard shortcuts

### In the terminal / COS

| Key | Action |
|---|---|
| **Ctrl+L** | Pick an assistant (same as `/model`). |
| **Alt+V** | Start or finish dictation. |
| **Alt+S** | Stop speaking, cancel dictation, or leave conversation mode. |
| **Esc** | Stop the current operation/voice (in Vim mode too: one Esc while a reply is written). |
| **Alt+O** | Open Options. |
| **Ctrl+D** or **Ctrl+C** twice | Quit COS. |

### In the COS panel

| Key | Action |
|---|---|
| **SUPER+ALT+A** | Open the COS panel. |
| **SUPER+ALT+E** | Open the panel with the selected text attached. |
| **SUPER+ALT+R** | Open the panel with text read from a dragged screen region. |
| **Enter** | Send a request; on an answer, start a new question or follow-up. |
| **Esc** | Stop the answer being written; otherwise close. |
| **Alt+N** or **Ctrl+N** | Start a new conversation (Alt+N in Emacs mode). |
| **Ctrl+C** | Copy the answer. |
| **Ctrl+T** | On an answer, continue the conversation in a terminal (`cos --session FILE`). |
| **Alt+Enter** | Research the typed question in the background. |
| **Ctrl+G / Ctrl+X** | Rate COS's answer good/bad (`/train good` / `/train bad`); **Alt+G / Alt+X** in Emacs mode, where Ctrl+G closes. |
| **PgUp/PgDn**, **Home/End** | Move through a long answer (and each key mode's own keys: [the panel's keys](DESKTOP.md#without-a-terminal-the-cos-panel)). |
| **↓**, **Alt+O** | The Options bar under the question, and the Options panel. |
| **Y / N** | Answer a confirmation prompt. |

### In `cos tour`

**Enter** runs/continues, **s** skips, **b** goes back, **m** opens More topics, **q** quits.

## Terminal tools

### `qwen-server` — model server

```bash
qwen-server start [PROFILE]     # start (default: core); no-op if already running
qwen-server switch PROFILE      # restart with another profile
qwen-server stop                # stop the server
qwen-server restart             # restart the current profile
qwen-server status              # running state, profile, port, health
qwen-server profiles            # list available profiles
qwen-server idle [SECONDS]      # wait until no request is processing
qwen-server log                 # follow the server log
```

Profiles are `core` (C3P0), `fast` (WALL-E), `abl` (COS), `uabl` (Skynet), `tuned-NAME` for assistants deployed
with `cos-train deploy`, and `found-NAME` for models found on this computer (written by COS; see `/models`).

### `cos-doctor` — health checks

```bash
cos-doctor                      # model server, library, tools, voice, desktop, training
cos-doctor --online             # also check web-search connectivity
cos-doctor --json               # machine-readable rows and problem count for smoke gates
```

### `cos-index` — library and book indexes

```bash
cos-index                       # update books, then every new/changed Kiwix archive
cos-index books                 # books only (text copies + kb index + library map)
cos-index archives [KEY ...]    # selected lookup archive indexes (e.g. ph ee)
cos-index status                # what is indexed and what still needs building
cos-index add DIR [--name NAME] # make one of your folders searchable, refreshed hourly
cos-index remove NAME           # stop searching that folder (files are not touched)
cos-index folders               # list your folders
```

### `cos-job` — background research

```bash
cos-job add QUESTION            # queue a question for research mode
cos-job list                    # list queued, running, done, and failed jobs
cos-job show ID                 # show a job's answer or failure reason
cos-job run                     # work through the queue
```

### `cos-chat` — warm conversation for scripts and the panel

```bash
cos-chat ask TEXT [--attach FILE [--attach-name NAME]] [--stream]
cos-chat reply ID yes|no        # answer a confirmation from a streamed ask
cos-chat abort                  # stop the answer being written
cos-chat new                    # start a new conversation
cos-chat state                  # busy state and session file
cos-chat serve                  # run the chat server
```

### `cos-train` — feedback, rules, datasets, adapters

What `/train` and `/pref` run inside COS, and every step on its own, for a terminal or a script.

```bash
cos-train review next --slot S [--count N] [--feedback FB_ID ...] [--skip PR_ID ...]   # N examples of the next feedback, or of the records named
cos-train review groups                                  # every group of feedback with your words, and its proposals
cos-train review revise PR_ID --correction TEXT | approve PR_ID | discard PR_ID
cos-train run plan --slot S     # what a run would do
cos-train run start --slot S [--yes]   # data, training, evaluation, in the background
cos-train run status            # the newest run's stages and training progress
cos-train run deployable        # runs with an adapter to deploy, newest first: passed, failed or not evaluated
cos-train run deploy [--name NAME] [--run RUN] [--force] [--yes]   # --force: one that did not pass
cos-train cancel                # stop the run and remove what it made
cos-train status
cos-train feedback [summary|list]
cos-train rules list
cos-train rules propose TEXT [--must RE] [--must-not RE] [--judge QUESTION] [--prompt P ...]
cos-train rules test ID [--no-eval]
cos-train rules activate ID [--force]
cos-train rules retire ID
cos-train rules note [--try ID]
cos-train dataset build --slot S [--replay N] [--preserve N]
cos-train dataset list
cos-train dataset show ID
cos-train job create --slot S --method sft|dpo --dataset ID [--target local|colab]
                     [--rank R] [--lr X] [--epochs N] [--max-steps N] [--direction FILE]
cos-train job run ID [--yes] [--wait]
cos-train job list | show ID | import ID ZIP
cos-train venv [--yes]          # make/check the trainer's Python environment
cos-train selftest              # check ablation hooks in the trainer environment
cos-train eval JOB [--yes] [--skip kl,capability,persona]   # must pass before deploy
cos-train deploy JOB --name NAME [--yes] [--force]          # --force: deploy without a passed eval
cos-train rollback [--yes]
cos-train deployed
```

- Slots: `core` (C3P0), `fast` (WALL-E), `abl` (COS), `uabl` (Skynet).
- `--json` prints machine-readable output; `--yes` answers confirmations without prompting.
- `deploy` needs a trained adapter, a matching base model and a passed `eval` (or `--force`).
- State lives in `~/.local/share/cos/training`; `COS_TRAIN_HOME` moves it.

### `cos-voice` — dictation and speech

```bash
cos-voice listen [--max SECS] [--wait SECS] [--stop pause|phrase|key]
cos-voice finish                # end recording and transcribe
cos-voice transcribe FILE.wav   # transcribe an audio file
cos-voice say [--preset NAME] [TEXT...]   # speak text (or stdin)
cos-voice stop                  # stop speaking and cancel recording
cos-voice presets [--check|--hear]        # list voices; render/check each preset
cos-voice beep start|stop|error # short earcon
cos-voice log [N]               # last N things said
cos-voice status
cos-voice selftest
cos-voice prompt                # print the next recording's whisper prompt
```

### `cos-desktop` — verified desktop actions (Omarchy)

```bash
cos-desktop route TEXT          # show what a phrase maps to, without running it
cos-desktop do TEXT             # route and run a desktop action
cos-desktop ask [--stream] [--attach FILE] TEXT   # desktop action or ask COS
cos-desktop status | windows | apps
cos-desktop open TARGET
cos-desktop search [--site web|youtube] QUERY
cos-desktop media play|pause|toggle|next|previous
cos-desktop volume N|up|down|mute|unmute
cos-desktop brightness N|up|down
cos-desktop focus APP
cos-desktop remind MINUTES [MESSAGE]
cos-desktop read WINDOW
cos-desktop grab selection|screen
cos-desktop reply ID yes|no | new | abort | feedback good|bad
cos-desktop say TEXT | hush
cos-desktop cues
cos-desktop eval route | eval live [--trials N]
```

`cos-desktop --help` lists every action and option. Desktop actions print one JSON object with `ok`, `action`,
`target`, `observation`, `verified`, `needs_confirmation`, and `error`.

### Maker and developer helpers

These are available to COS as tools; installed copies are under `~/.local/share/cartridges/bin/`.

```bash
ecalc ohm V=5 R=220             # electronics arithmetic with SI prefixes
ecalc led VS VF I [E12|E24]     # LED series resistor
ecalc divider VIN R1 R2         # voltage divider output
verify FILE [TEST]              # check C, Python, assembly, or ngspice circuit
ccheck FILE.c                   # strict C99/ESP-IDF compile check
book-search list [FILTER]
book-search find PATTERN [FILTER]
book-search page BOOK PAGE [N]
```

## Useful files and environment

| Path / variable | Purpose |
|---|---|
| `~/.config/cos/env` | Installed COS settings (`LLAMA_DIR`, voice, lookup folders, etc.). |
| `~/.config/cos/sources.json` | The information sources turned off with `/source` (the lookup engine reads it too). |
| `~/.local/share/cos/agent/` | COS's Pi folder: `AGENTS.md`, `models.json`, `settings.json`, extensions, sessions. |
| `~/.local/share/cos/training/` | Feedback, rules, datasets, jobs, adapters, evaluations, deployments; `COS_TRAIN_HOME` changes it. |
| `~/.local/state/cos/` | Runtime state: request log, background jobs, install log. |
| `~/.local/state/qwen-server/` | Model server log, PID, and active profile. |
| `~/.local/share/llm-models/profiles/PROFILE.local.conf` | Changes made in Options › Models & server › Model server (read after the profile; delete it to undo them). |
| `~/.local/state/cos/speed.json` | Each assistant's measured generation speed on this computer. |
| `~/.local/share/llm-models/profiles/` | Server profile files (`core`, `fast`, `abl`, `uabl`, `tuned-*`). |
| `COS_MODE=...` | Pin a mode for a non-interactive run. |
| `COS_KEEP_PROFILE=1` | Prevent COS from switching the model server profile. |
