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
| `COS_MODE=research cos -p "QUESTION"` | Pin a mode for a non-interactive run (`quick`, `research`, `design`, `math`, `code`, `train`). |
| `cos tour` | Run the interactive tour; then open optional More topics. |
| `cos tour --more` | Open More topics directly. |
| `cos tour --list` | List tour steps and topics without running them. |
| `cos --help` | Show Pi/COS command-line options. |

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
| `/mode quick\|research\|design\|math\|code\|train` | Pin a mode for every prompt until `/mode auto`. |
| `/mode auto` | Let COS route each prompt automatically. |
| `/model` | Pick an assistant (same as **Ctrl+L**): C3P0, WALL-E, COS, Skynet, or a deployed tuned model. |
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
| `/lookup status` | Show lookup service status. |
| `/lookup stop` | Stop the lookup services. |
| `/bg QUESTION` | Queue a research question in the background; the answer is saved in `/notebook`. |
| `/notebook` | List the notes COS kept from searches and background research, newest first. |
| `/notebook forget N` | Delete the Nth note listed by `/notebook`. |

### Memory, feedback, and training

| Command | What it does |
|---|---|
| `/remember FACT` | Save a fact in persistent memory for later conversations. |
| `/recall` | Show the current persistent memory. |
| `/good [what was good]` | Record that the last answer was good. |
| `/bad [why]` | Record that the last answer was not good; with a reason, COS offers to answer again with it fixed (`/good` on that answer teaches the difference). |
| `/better THE REPLY YOU WANTED` | Record a preferred reply instead of the last answer (a training pair). |
| `/pref RULE` | Propose a rule for every answer; confirm to activate it now or keep it proposed for testing. |
| `/feedback` | List the newest feedback records. |
| `/feedback forget N` | Delete the Nth record from the last `/feedback` list. |
| `/train` | Retrain the model's weights from your saved feedback, in the background: fix each `/bad` reason, build the dataset, train, evaluate, and make it your assistant only if it passed (`/training rollback` undoes it). `/train core\|fast\|abl\|uabl` picks the assistant; `/train status` shows how the newest one went. |
| `/mode train` | Train mode: COS works on your feedback with you (rules from `/bad` notes, datasets, adapters, step by step). |
| `/training STEP` | Run any training step yourself, no model involved: `status`, `feedback`, `draft`, `test rule-N`, `activate rule-N`, `dataset SLOT`, `job …`, `run job-N`, `eval job-N`, `deploy job-N NAME`, `rollback`, … (`/training` alone lists them all). Long steps run in the background. |

Example: `/bad you skipped a question`, then `/training draft`, `/training test rule-1`, `/training activate rule-1`.
Or `/pref Answer in British English.` then `/training test rule-1`. To change the weights instead: rate answers as you go, then `/train`.

### Voice, desktop, and health

| Command | What it does |
|---|---|
| `/voice` | Open the voice settings menu (spoken replies, preset, speed, wake word, dictation). |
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
| **Esc** | Stop the current operation/voice. |
| **Ctrl+D** or **Ctrl+C** twice | Quit COS. |

### In the COS panel

| Key | Action |
|---|---|
| **SUPER+ALT+A** | Open the COS panel. |
| **SUPER+ALT+E** | Open the panel with the selected text attached. |
| **SUPER+ALT+R** | Open the panel with text read from a dragged screen region. |
| **Enter** | Send a request; on an answer, start a new question or follow-up. |
| **Esc** | Stop the answer being written; otherwise close. |
| **Ctrl+N** | Start a new conversation. |
| **Ctrl+C** | Copy the answer. |
| **Ctrl+T** | Continue the conversation in a terminal (`cos --session FILE`). |
| **Ctrl+B** | Research the typed question in the background. |
| **Ctrl+G / Ctrl+X** | Rate COS's answer good/bad (`/good` / `/bad`). |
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

Profiles are `core` (C3P0), `fast` (WALL-E), `abl` (COS), `uabl` (Skynet), and `tuned-NAME` for assistants deployed
with `cos-train deploy`.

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

The same steps as `/training` inside COS, for a terminal or a script.

```bash
cos-train status
cos-train feedback [summary|list]
cos-train rules list
cos-train rules propose TEXT [--must RE] [--must-not RE] [--judge QUESTION] [--prompt P ...]
cos-train rules from-feedback [FB_ID ...]   # a rule from /bad notes, tested on their question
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
| `~/.local/share/cos/agent/` | COS's Pi folder: `AGENTS.md`, `models.json`, `settings.json`, extensions, sessions. |
| `~/.local/share/cos/training/` | Feedback, rules, datasets, jobs, adapters, evaluations, deployments; `COS_TRAIN_HOME` changes it. |
| `~/.local/state/cos/` | Runtime state: request log, background jobs, install log. |
| `~/.local/state/qwen-server/` | Model server log, PID, and active profile. |
| `~/.local/share/llm-models/profiles/` | Server profile files (`core`, `fast`, `abl`, `uabl`, `tuned-*`). |
| `COS_MODE=...` | Pin a mode for a non-interactive run. |
| `COS_KEEP_PROFILE=1` | Prevent COS from switching the model server profile. |
