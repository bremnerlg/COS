# Voice: dictation and a robot voice in Pi

Voice is optional and off by default. The wizard asks two things:
- **Voice on or off.** On gives both dictation and spoken replies. Off leaves Pi with no voice extension and no voice
  keys.
- **The default voice.** Every voice is installed; `/voice` in Pi switches between them.

An answers file can still choose dictation or spoken replies alone (`VOICE_DICTATION`, `VOICE_SPEAK`), the speech
model (`VOICE_MODEL`, by default `base`, or `tiny` on a machine with under 4 cores or 4 GB RAM) and the dictation
subjects (`VOICE_DOMAINS`).

Everything runs on the CPU, so the GPU stays free for the model server. The voice follows Pi's message stream, not
the model, so it works the same with every model in the `/model` picker (`tests/voice_models_live.sh` checks this).

| Part | Tool | Where |
|---|---|---|
| Speech recognition | whisper.cpp `whisper-cli`, a static CPU build, with an English q8_0 model (`tiny`, `base` or `small`) and the Silero VAD model, which skips silence and noise instead of turning them into words | `~/.local/opt/whisper.cpp-<tag>`, `~/.local/share/llm-models/whisper/` |
| Speech recognition (alternative) | Superwhisper's `superwhisper transcribe FILE`, when chosen in the wizard or with `VOICE_STT=superwhisper` | system |
| Voice | espeak-ng, plus sox effects for some presets | system packages (`manifests/voice-packages.tsv`) |
| Recording | sox `rec`, split at pauses; `pw-record` or `arecord` when sox is missing (these record until alt+v) | system |
| Engine | `bin/cos-voice` | `~/.local/bin` |
| Pi extension | `pi-agent/extensions/voice/` | `~/.local/share/cos/agent/extensions/voice/` |

## Using it in Pi
- **alt+v** starts dictation and plays a rising beep. Press it again to finish, or let it end by itself (see
  [What ends dictation](#what-ends-dictation)). The words are added to the prompt box, so you can check them
  before sending.
  - End with "send it" to send straight away.
  - End with "stop listening" to stop at once; the words before it stay in the prompt box.
  - Say "scratch that" (or "clear that", "delete that") on its own to take the last dictation back out of the
    prompt box. A dictation that ends with "scratch that" is dropped, with a notice. After other words, "clear
    that" and "delete that" are part of the request: "the file in /tmp, delete that" goes into the prompt box.
- **alt+s** (or `/voice stop`) stops the voice, cancels a recording and ends conversation mode. The rest of that
  run stays silent even if the model is still writing.
- The status bar shows the keys that apply: `● REC 3.2s  alt+v finish · alt+s cancel` while recording, and
  `🔊 robot  alt+s stop` while speaking.
- **Esc** stops the voice along with the model.
- **Typing a new prompt** while it talks stops the voice. The rest of the reply that was streaming stays silent,
  and the answer to the new prompt is spoken.
- Replies are spoken sentence by sentence while they stream:
  - Thinking and tool output are never spoken. That includes `<think>…</think>` text from a model whose chat
    template leaves it in the answer.
  - A tool that runs longer than 4 s gets a short phrase, such as "Checking the library."
  - Code blocks are described ("Code block, 12 lines of C.") and tables are counted ("Table with 5 rows.").
  - Markdown symbols are dropped, and links are read as their text.
  - Units, symbols and hex are read out: "10 kΩ" becomes "10 kilohms", "±5%" becomes "plus or minus 5 percent",
    and "0x3FF4" becomes "hex 3 F F 4".

### Settings
Options › Voice › Voice settings (or `/voice` on its own) lists every setting. Enter changes one; each change is saved
as the default in `~/.config/cos/voice.json` and lasts across sessions. Esc goes back. Opened with `/voice`, the page
also says when speech recognition or espeak-ng is missing.

Spoken replies and the wake word start on. Turning either off (`/voice off`, `/voice wake`) is saved and kept for
later sessions; the installer leaves the wake word off when dictation was not installed.

| Menu entry | Typed shortcut | Effect |
|---|---|---|
| Spoken replies | `/voice on`, `/voice off` | speak replies, or stop speaking them |
| Voice | `/voice preset NAME` | the voice; `/voice preset` alone lists them and marks the current one |
| Speed | `/voice speed WPM` | words per minute, 80 to 450; `/voice speed default` returns to the voice's own |
| Long replies | `/voice brief` | speak only the first paragraph, then "Plus 3 more parts; see the screen." |
| Dictated words | `/voice autosend` | send dictation straight away instead of putting it in the prompt box |
| Dictation ends | `/voice until pause` | what ends dictation: `pause` (default), `phrase` or `key`; see below |
| Wake word | `/voice wake` | listen for the assistant's name whenever Pi is idle; see below |
| Name | `/voice name NAME`, `/name NAME` | rename the model in use; its name is also the wake word |
| Check the voice setup | `/voice check` | speak a sentence and recognize it, which checks the whole voice setup |

Other commands:
- `/voice converse` toggles hands-free mode: listen, send, speak the reply, listen again. It ends with "stop
  listening", alt+s, Esc, or 20 s with nothing said. The microphone is off while the voice speaks.
- `/voice stop` stops speaking and cancels dictation, like alt+s.
- `/say TEXT` says anything in the current voice.

Tab completion lists the typed shortcuts with a line on what each does. To speak replies only for one session, start
Pi with `cos --voice`.

### Names and the wake word
Each model in the `/model` picker has a name, and the assistant answers to the name of the model that is loaded:

| Model | Name | Also answers to |
|---|---|---|
| Normal | C3P0 | Seethreepeeoh, Protocol, C-3PO, Threepio |
| Normal (fast) | WALL-E | Wall-E, Wally |
| Abliterated | COS | C.O.S., Central Operating System |
| Ultra-abliterated | Skynet | Sky Net |

`/name NAME` (or `/voice name NAME`) renames the model in use; the names live in `~/.config/cos/agent.json`, and
the picker shows a new name after the next install. A renamed model answers to its new name only. The model is told
its name and the first two other names, so it knows a message addressed to any of them is meant for it.

With the wake word on (`/voice wake`), the microphone listens whenever Pi is idle; the status bar shows
`👂 say "Skynet"` (the name of the model in use), followed by `· voice: robot` when replies are spoken. A phrase that calls the assistant by name is a request:
- "Skynet, what time is it?" or "What time is it, Skynet?" sends "what time is it?". "Hey" or "okay" may come first.
- "Skynet" on its own plays the start beep and then listens for the request (8 s).
- Anything said without the name, or with the name in the middle of a sentence, is ignored.
- The name said twice ("Skynet, Skynet, are you there?") counts once.

Whisper writes a name the way it hears it, so names are compared by how they sound, not by their spelling:
- Letters and digits are said by their names, and a zero like the letter O: "C3P0", "C-3PO", "C three P O" and
  "See Threepio" are the same name.
- Spellings that sound alike are the same ("Koss" is COS, "Wally" is WALL-E), and so is the name split into words
  ("Sky Net").
- A name of five or more sounds may be misheard by one sound ("Skylit" for Skynet), a long one by two ("Threepio"
  for C3P0). A shorter name must sound exactly right, so ordinary words such as "cause" or "kiss" do not wake COS.

While the model works and while the voice speaks, the microphone is off, so the assistant never hears itself; it
listens again when the reply is finished. alt+v dictation and conversation mode take the microphone over and give it
back afterwards. The name and its other forms are in whisper's prompt, which makes whisper more likely to spell
it as it was set. The recorder keeps the very start of each sound (`VOICE_ONSET`), so the first sound of the name
is not cut off: "Skynet" losing its "S" was heard as "Kindet". Whisper runs only on stretches of sound, on the CPU.

When the voice reads a reply, a name in capitals is read as a word ("COS"), or letter by letter when it has digits
("C3P0" is read "C three P oh").

The wake word listens only in Pi's interactive screen (and over `--mode rpc`), never in a `--mode json` or `-p` run.
A part of a recording that whisper cannot read (one cut off when the recorder restarts) is first repaired with sox
and otherwise skipped. A failed wake recording is tried again after 5 s. The wake word turns itself off, with the
reason, only when there is no speech recognizer, the microphone cannot be opened, or three recordings in a row fail.

### What ends dictation
The recorder splits speech at every pause of 0.8 s (`VOICE_SEGMENT`) and transcribes each finished part while you
go on talking. When the recording ends, only the last short part is left to transcribe, so the text arrives
about a second later, however long you spoke. `/voice until` decides what ends the recording:

| `/voice until` | Ends when |
|---|---|
| `pause` (default) | you have said something and then pause for 2 s (`VOICE_PAUSE`), or a part ends with a stop phrase |
| `phrase` | a part ends with a stop phrase: "send it", "send that", "stop listening", "stop conversation", "goodbye", "scratch that" ("clear that" and "delete that" only when said on their own). Pauses for thought do not end it |
| `key` | only alt+v |

alt+v, alt+s and Esc work with every setting. For other programs that use `cos-voice`, set it with `VOICE_STOP`
in `~/.config/cos/env`. A noisy room keeps the recording open; raise
`VOICE_LEVEL` (default 1%) so that the noise counts as quiet.

The installer writes the first `voice.json` (replies spoken, in the default voice) and never changes it afterwards:
from then on, `/voice` is where the defaults are set.

## Presets
The presets are defined in `manifests/voices.tsv`, with the columns `name espeak_voice speed pitch sox_fx
description`. Add a line to make a new voice. `espeak-ng --voices=variant` lists the espeak variants,
`cos-voice presets --check` renders every preset to confirm it works, and `cos-voice presets --hear` renders each one
and runs it through the speech recognizer, reporting how many words of a test sentence came back.

Every sentence is rendered at espeak amplitude 60 and then, with sox, brought to a −3 dB peak after its effects.
At espeak's default amplitude the Klatt voices clipped, flattening the ends of words, and the presets played at
different loudness.

The variants and effects were chosen by passing each candidate through whisper. A robot voice that whisper can
follow is one a listener can follow too. Some espeak variants, such as the plain `robosoft`, were garbled, and
stronger effects made words disappear.

| Preset | Sound |
|---|---|
| `robot` | classic speech synthesizer (default) |
| `klatt` | 1980s formant synthesizer, DECtalk style |
| `unirobot` | flat-pitched sci-fi robot |
| `droid` | high and wobbly (sox flanger) |
| `hal` | slow and calm, lowered and with reverb |
| `dalek` | harsh and ring-modulated (sox overdrive and a 30 Hz modulator at half depth) |
| `c64` | lo-fi 8-bit (sox resampled to 8 kHz) |
| `announcer` | public-address announcer in a big hall (telephone band and reverb) |
| `anika` | female robot |
| `mainframe` | slow mainframe with an echo |
| `overlord` | deep and menacing (lowered a fifth, with overdrive) |
| `terminal` | thin and quick |
| `radio` | robot over a crackling radio link (band-pass and overdrive) |
| `glitch` | jittery, glitchy bot |
| `sentinel` | low and steady, with reverb |

`cos-voice presets --hear` with the base recognizer: robot, klatt, hal, dalek, announcer and mainframe 9 of 9 words;
overlord 8; anika, terminal, radio, glitch and sentinel 7; unirobot 7; droid and c64 5.

Presets with sox effects fall back to the plain espeak voice when sox is missing.

## From the shell
```bash
cos-voice say "Hello from the shell"          # or: echo text | cos-voice say --preset dalek
cos-voice listen                              # prints what you said
cos-voice transcribe recording.wav
cos-voice status
cos-voice log                                 # the last things it said
cos-voice selftest                            # espeak speaks a sentence, whisper must hear 80% of the words
```

`cos-voice` reads these settings from `~/.config/cos/env` (the installer writes the first three):

| Setting | Meaning |
|---|---|
| `VOICE_STT` | `auto` (whisper.cpp when installed, else Superwhisper), `whisper` or `superwhisper` |
| `VOICE_WHISPER_DIR` | folder that holds `whisper-cli` |
| `VOICE_MODEL` | the ggml model file |
| `VOICE_VAD` | the Silero VAD model (written by the installer; without it, whisper may hear words in silence) |
| `VOICE_PRESET` | default voice |
| `VOICE_SPEED` | words per minute; overrides the preset |
| `VOICE_EARCONS=0` | no beeps (the wake word listens without them) |
| `VOICE_STOP` | what ends dictation: `pause`, `phrase` or `key` (`/voice until` in Pi) |
| `VOICE_PAUSE` | seconds of quiet after speech that end a recording with the `pause` trigger (default 2) |
| `VOICE_SEGMENT` | the pause that closes a part, which is then transcribed (default 0.8) |
| `VOICE_AUDIO_CTX` | whisper's audio window: `auto` fits it to each part but never below 15 s (shorter windows drop the first word, where the name is); `0` = always 30 s |
| `VOICE_AUDIO_PAD` | margin of a fitted window in frames of 20 ms (default 128); on `base`, 768 is 1.4× slower and cuts word errors from 20% to 17.5% |
| `VOICE_DOMAINS` | subjects whose terms fill the prompt when the conversation gives no hint |
| `VOICE_CONTEXT` | the conversation file the prompt is built from (Pi writes it) |
| `VOICE_NAMES` | the assistant's name and its other forms, comma-separated; they close the prompt (Pi sets them) |
| `VOICE_PROMPT` | a fixed prompt instead of the built one; `none` for no prompt |
| `VOICE_THREADS` | threads for speech recognition (default: half the cores) |
| `VOICE_LEVEL` | what counts as quiet (default `1%`); raise it if a noisy microphone never stops recording |
| `VOICE_ONSET` | seconds of sound that start a recording (default `0.02`); sox drops them, so a longer onset cuts off the first sound of a sentence |

## Dictation accuracy: the vocabulary
Whisper spells a technical word correctly much more often when the word is in its prompt. The prompt only holds
about 224 tokens, so `cos-voice` builds a new one for each recording.
- **The vocabulary:** about 1,500 terms in `manifests/voice-vocab/`, one file per subject: astronomy, biology,
  chemistry, computing, earth, electronics, embedded, maths, medicine and physics. Each file starts with a
  `# name: description` line; the terms are comma-separated, most useful first.
- **The conversation:** before each recording, Pi writes the recent messages and the prompt box to
  `~/.local/state/cos-voice/context.txt`. Subjects whose terms appear there share the prompt, in proportion to how
  many of their terms appear. The terms that appear themselves come last, where whisper weighs them most.
- **Your subjects:** with no hint from the conversation, the subjects ticked in the wizard share the prompt
  (`VOICE_DOMAINS`, by default `electronics embedded computing`).

`cos-voice prompt` prints the prompt the next recording would use.

To add words, put them in one of the files, or in a new `manifests/voice-vocab/NAME.txt` added to `VOICE_DOMAINS`.
Then re-run the installer, which copies the folder to `~/.local/share/cos-voice/vocab`.

`tests/dictation_bench.sh` measures the effect on `tests/data/dictation.tsv`: 48 sentences, each dense with
scientific terms. For each model and prompt it reports the word error rate, the share of terms spelled exactly,
and the seconds per sentence. By default espeak-ng reads the sentences. With `--record`, you read them, which
measures dictation with your voice and microphone.

## Turning voice on or off later
1. Re-run the wizard, or edit `~/.config/cos/answers.env`:
   - To turn voice on, set `VOICE=yes` and `VOICE_PRESET=robot`. Optional: `VOICE_DICTATION=yes|no`,
     `VOICE_SPEAK=yes|no`, `VOICE_PRESETS="robot hal"` (empty = all), `VOICE_MODEL=base`, `VOICE_STT=auto`.
   - To turn it off, set `VOICE=no`.
2. Run `./install.sh --config ~/.config/cos/answers.env`.

The steps involved record `VOICE`, so they run again by themselves when you change it; nothing in the state file
needs deleting.
- **Voice on:** the `packages` step installs espeak-ng and sox when they are missing (with sudo), `files` installs
  the extension and `cos-voice`, and `voice` installs the presets and vocabulary and builds whisper.cpp if it is
  missing.
- **Voice off:** the extension and `cos-voice` are removed, and the `VOICE_*` lines leave `env`. The whisper
  build and models stay, ready for a later yes.

## When something goes wrong
- `/voice` says when speech recognition or espeak-ng is missing; `cos-voice status` also lists sox.
- `/voice check` in Pi, or `cos-voice selftest`, checks recognition and every preset without a microphone.
- `cos-voice log` shows what was said.
- A microphone that cannot be opened is reported as "recording failed …, check the microphone", not as silence.
- Missing audio output is reported once, as "playback failed".
- If a voice is stuck, `cos-voice stop` ends it. Pi's stop keys do the same.

## Limits
- Terminals report no key release, so push-to-talk is press-to-start and press-to-stop rather than hold-to-talk.
- Dictation and the models are English only.
- The wake word listens only while Pi is open. A voice-only device with no terminal would need a separate program
  that drives COS through `cos --mode rpc` and uses `cos-voice` for audio.
- A short or common name (one syllable, or an ordinary word) is heard by mistake more often; two or three syllables
  work best.
