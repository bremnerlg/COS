# COS tour: see what it can do

`cos tour` is an interactive tour that runs COS's features live on your computer: real questions, real calculations,
real verification and real checks. Nothing is sent online. You can skip any step, go back, quit, or open **More topics**
for the optional features.

```bash
cos tour            # the core tour, then optional More topics
cos tour --more     # open More topics directly
cos tour --list     # list the steps and topics without running them
```

Controls: **Enter** runs the step or continues, **s** skips, **b** goes back, **m** opens More topics, **q** quits.
Where a step asks a question, you can type your own prompt instead of the example.

## Core tour

1. **Ask a question.** COS picks a mode, looks facts up in your offline library, and cites the source. In COS, just
   type a question; `/quick QUESTION` asks for a fast lookup and `/research QUESTION` goes deeper.
2. **Go deeper.** Research mode breaks a question into parts, checks several sources, and writes a structured report
   with citations. Use `/research QUESTION` for one prompt or `/mode research` for the session.
3. **Do exact maths.** Maths mode writes a short SymPy/Python script, runs it, and checks the answer a second way.
   Use `/math QUESTION` or just ask a calculation.
4. **Write and verify code.** Coding mode writes code to a temporary folder, tests it with `verify`, and fixes
   failures before answering. Use `/code QUESTION`; C, assembly, circuit simulation and ESP32 tools are in More topics.
5. **Make COS yours.** Rate answers with `/train good`, `/train bad WHY` or `/train better THE REPLY YOU WANTED` (or
   Ctrl+G / Ctrl+X in the panel). `/train synthesize 5` has COS write five examples of what your feedback asks for,
   for you to keep or correct. `/train run` then, with enough examples, trains an evaluated, reversible adapter in the
   background; `/train status` follows it and `/train cancel` stops it. `/pref add RULE` adds a rule for every answer
   (`/pref` alone lists the rest).
   `/remember FACT` and `/recall` keep persistent facts.
6. **Check everything works.** `cos-doctor` checks the model server, library, tools, desktop, voice and training and
   prints the command that fixes each problem. Inside COS, `/doctor` shows the same report.

## More topics

The core tour ends with a list of optional live topics, or run `cos tour --more` directly:

- **Your library, books and notebook.** `cos-index status` shows the archive and book indexes; `/ask QUESTION`
  quotes the library, `/find QUERY` lists matching pages. Add your own notes with `cos-index add ~/notes`. `/notebook`
  lists saved findings from searches and background research; `/notebook forget N` deletes one.
- **Desktop control and the COS panel.** Plain commands such as “set the volume to 20 percent”, “open spotify”,
  “remind me in 10 minutes to check the oven” or “what time is it?” run at once and are verified afterwards. On
  Omarchy, **SUPER + ALT + A** opens the panel; **SUPER + ALT + E** attaches selected text and **SUPER + ALT + R**
  reads a screen region. In the panel: Esc stops, Ctrl+N starts a new conversation, Ctrl+B researches in the
  background, Ctrl+T moves the conversation to a terminal, Ctrl+G / Ctrl+X rate COS's answer.
- **Voice.** **Alt+V** starts and finishes dictation (**Alt+S** stops the voice). With the wake word on, say the
  assistant's name while idle (“COS, what time is it?”). Options › Voice (or `/voice`) holds its settings, and
  `/voice check` tests the microphone and speaker.
- **Background research.** `/bg QUESTION` queues a research job and returns at once; a notification says when its
  answer is saved in `/notebook`. `cos-job list` shows the queue and `cos-job show ID` shows an answer.
- **Maker and developer tools.** `ecalc` does electronics arithmetic; `verify` checks C, Python, assembly and ngspice
  circuits by running them; with Developer tools installed COS can build, flash (asking first) and monitor ESP32
  boards with ESP-IDF v6.1 and look up registers and instructions.
- **Creative design mode.** `/design QUESTION` offers two to four clearly different options with strengths,
  weaknesses and a recommendation.
- **Commands, models and keys.** `/model` (Ctrl+L) switches assistants, `/temperature 0.2` to `/temperature 1.0`
  changes variety, `/name NAME` renames the assistant, typing `/` browses the commands, and `cos -c` continues the
  last conversation.

## Everyday command map

| To do this | Press or type |
|---|---|
| Change a setting | **↓** from the prompt to the Options bar, then **Enter** (or **Alt+O**); type to search |
| Ask a question | type it, or `/quick`, `/research`, `/design`, `/math`, `/code` before a prompt |
| Search the offline library | `/ask QUESTION`, `/find QUERY`, `/why` |
| Research in the background | `/bg QUESTION`, `/notebook` |
| Add books or folders | `cos-index`; `cos-index add ~/notes`; `cos-index remove notes` |
| Use the panel | SUPER + ALT + A; selection SUPER + ALT + E; screen region SUPER + ALT + R |
| Dictate or hear replies | Alt+V; Alt+S; `/voice` |
| Remember a fact | `/remember FACT`; `/recall` |
| Rate or teach | `/train good`, `/train bad WHY`, `/train better REPLY`, `/train synthesize`, `/train run`, `/train status` |
| Give a rule for every answer | `/pref add RULE`, `/pref list`, `/pref test N`, `/pref on N`, `/pref off N` |
| Check facts harder, or not at all | Options › Lookup & sources › Strictness |
| Find and download a model | Options › Models & server › Hugging Face |
| Check the installation | `/doctor` or `cos-doctor` |
| Quit / continue later | Ctrl+D; `cos -c` |

See [CHEATSHEET.md](CHEATSHEET.md) for the full reference of slash commands, shortcuts and terminal tools, and
[DEVELOPMENT.md](DEVELOPMENT.md) for the architecture and contributor guide.
