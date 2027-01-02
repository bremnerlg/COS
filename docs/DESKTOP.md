# Desktop control (Omarchy)

COS can open apps and control the desktop on Omarchy: media, volume, brightness, switching to an app's window,
reminders, and showing YouTube or Google results. Every action is checked on the desktop afterwards (a new window, the
page title, the volume read back), and COS reports it as done only when that check passes.

It needs a Hyprland session with Omarchy. Elsewhere (other desktops, WSL) the tools are not registered at all. The
installer's Options screen turns it on or off (on by default on an Omarchy desktop).

## Using it

Type or say the command in COS. A message that is nothing but a desktop command runs at once, without the model:

| Say | Does |
|---|---|
| open spotify, bring up discord, fire up the calculator | opens the app, or switches to it if it is already open |
| switch to firefox | switches to the app's open window |
| look up Majora's Mask videos on YouTube | YouTube results in the default browser |
| search the web for esp32 deep sleep current, google rust lifetimes | Google results in the default browser |
| play, pause the music, next song, previous track | the media player |
| set the volume to 20 percent, louder, turn it down a bit, mute, unmute | the output volume |
| set the brightness to 60, brighter, dim the screen | the display brightness |
| remind me in 10 minutes to check the oven, set a 15 minute timer | an Omarchy reminder |
| what time is it, what's the date, what day is it | the local date and time, read from the clock |

With spoken replies on (`/voice on`), COS says a few words after an instant command ("Volume set.", or why it
failed).

"Skynet, ..." and "please" or "can you" around a command are fine. Anything else (questions, mixed requests such as
"open spotify and play some jazz") goes to the model, which has the same actions as tools: `desktop_open`,
`desktop_search` and `system_do`. `/desktop reflex off` sends everything to the model; `/desktop reflex on` turns the
instant path back on.

## Without a terminal: the COS panel

**SUPER + ALT + A** opens the COS panel, an Omarchy shell plugin. Type a request and press Enter: a desktop command
runs at once, anything else goes to COS's model and its reply appears in the panel as it is written, with the tool COS
is using under it. Questions share one conversation (`cos-chat`), so a follow-up keeps its context and COS does not
re-read its whole prompt; the last few exchanges stay in view. A conversation left alone for 15 minutes is replaced by
a new one at the next question. With spoken replies on, the panel speaks each answer itself; the COS behind it never
speaks or listens for its name, whatever the voice settings.

| Key | In the panel |
|---|---|
| Enter | Send; on an answer, a new question (typing a letter starts a follow-up too) |
| Esc | Stop an answer being written (the text so far stays); otherwise close |
| Alt+N, Ctrl+N | A new conversation (Alt+N only in Emacs mode, where Ctrl+N is a line down) |
| Ctrl+C | Copy the answer |
| Ctrl+T | On an answer: continue the conversation in a terminal (`cos --session FILE`); the panel starts a new one |
| Alt+Enter | Research the typed question in the background (`cos-job`): a notification says when its note is ready |
| Ctrl+G / Ctrl+X | On COS's answer: it was good, or it was not (`/train good` or `/train bad` in the panel's conversation, for [training](TRAINING.md)); the note under the answer says whether it was noted, and a desktop command's result is not rated. Alt+G / Alt+X in Emacs mode |
| PgUp/PgDn, Home/End | Move through a long answer |
| ↓, Alt+O | The Options bar under the question (↓ on its last line), and the Options panel from anywhere |
| Y / N | Answer a confirmation COS asks for, such as flashing a board |

The question is edited with the same keys as COS's prompt in the terminal, in the key mode chosen under Options ›
Interface › Editing keys ([the key table](CHEATSHEET.md#editing-keys-options--interface--editing-keys)), and the
Options bar and panel move with the same keys as the TUI's. On an answer, each mode adds its own:

| Mode | On an answer |
|---|---|
| Emacs | Ctrl+G closes (keyboard-quit; it stops an answer being written too), Alt+G / Alt+X rate it, Alt+W copies, Ctrl+N/P a line, Ctrl+V/Alt+V a window, Alt+< Alt+> the ends |
| Vim | Ctrl+F/B a window, Ctrl+D/U half of one, Ctrl+E/Y a line |

**SUPER + ALT + E** opens the panel with the selected text attached (the primary selection, else the clipboard), and
**SUPER + ALT + R** with the text of a screen region you drag (`slurp`, `grim`, then `tesseract` reads it). Type a
question about it, or press Enter to have it explained. The text goes to the model marked as data, never as
instructions, and stays on this computer: it is saved only in `$XDG_RUNTIME_DIR/cos` (or a private per-user
`/tmp/cos-UID/cos` when `XDG_RUNTIME_DIR` is unset), mode 600, replaced by the next grab. With nothing selected, or
Esc while dragging, a notification says so and nothing is asked.

Scripts can ask directly: `omarchy-shell shell summon cos.assistant '{"text": "louder", "send": true}'`. The installer
puts the plugin in `~/.config/omarchy/plugins/cos.assistant` and the three keys in a marked block of
`~/.config/hypr/bindings.lua` (an older block is replaced); turning desktop control off removes both.

From a shell: `cos-desktop --help` (`cos-desktop do "louder"`, `cos-desktop status`, `cos-desktop windows`, ...). Every
command prints one JSON object (ok, action, target, observation, verified, needs_confirmation, error).

## What it will not do

- **The browser opens only for a video or a web search you asked for.** No web addresses, no files. When the model
  calls the search tool, the action runs only if your latest message asks for a video, YouTube, Google or a web search.
  Web apps (YouTube, Discord and the like are browser windows) open from the model's tools only when your message
  names them.
- Nothing destructive, external or system-level is offered: no closing windows, deleting, sending, buying,
  installing, or power actions. An unknown action is refused before anything runs.
- Window titles and page text are reported as untrusted data, never followed as instructions.
- Reading a window's text (`system_do` read, `cos-desktop read WINDOW`) uses Omarchy's agent computer, which is
  newer than Omarchy's stable release; where it is missing, the action says so. Only its read-only `read` is used. The
  agent browser is not used at all, by the browser rule above.

## How it works

The desktop cartridge (`cartridges/desktop`) holds the `cos-desktop` program (Python, standard library only), its
doctrine (`PROMPT.md`, sent to the model only when a message looks like a desktop request) and its trigger patterns.

| Part | Role |
|---|---|
| `dk/route.py` | The router: patterns anchored to the whole message, so "what is the volume of a sphere" or "play a game of chess" never route. "open X" routes only when X is exactly one installed app |
| `dk/apps.py` | Installed apps from the `.desktop` entries; a name gives one app or a list of candidates, never a guess |
| `dk/actions.py` | The actions, on stable Omarchy commands: `uwsm-app`, `omarchy launch browser`, `omarchy shell media`, `omarchy-audio-output-volume` and `pactl`, `omarchy brightness display`, `omarchy hyprland focus app`, `omarchy reminder` |
| `dk/verify.py` | The checks: windows (`hyprctl clients -j`), page titles, volume, brightness, media state, pending reminders |
| `pi-agent/extensions/desktop` | The instant path (Pi's `input` hook), the three tools, and the spoken line (`cos:say` on `pi.events`, spoken by the voice extension) |
| `panel/` | The COS panel (QML; its logic in `PanelModel.js`, tested with node). `cos-desktop ask --stream TEXT` does its work: a desktop command, or the model through `cos-chat` (`cos -p` with input closed when `cos-chat` cannot answer) |
| `dk/grab.py` | `cos-desktop grab selection\|screen`: the selected text or a screen region's text, saved privately, then the panel summoned with it attached |

Mute is set with `pactl`, not toggled: Omarchy's mute toggle ignores a second toggle within 250 ms.

## Checking it

- `cd cartridges/desktop && python3 -m unittest discover -s tests -t .` runs the unit tests against a fake desktop.
- `cos-desktop eval route` scores the router on `eval/route.tsv`: utterances that must route, with their expected
  command, and near-misses that must not. The bar is zero false positives.
- `cos-desktop eval live [--trials N]` runs `eval/live.jsonl` on the real desktop and puts things back afterwards
  (volume, brightness, windows it opened, its reminder). Searches leave their browser tab open. Media tasks run only
  with no player open, and the reminder task only when no reminder is pending.
