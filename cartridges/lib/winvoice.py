"""cos-voice on Windows: dictation (whisper.cpp on the CPU) and a classic espeak-ng robot voice. bin/cos-voice is the
Linux program; both take the same commands and settings, so Pi's voice extension uses either. Everything runs on the CPU:
the GPU stays free for the model server.

  cos-voice listen [--max SECS] [--wait SECS] [--stop pause|phrase|key]
                                        record, then print the transcript (exit 130 if cancelled);
                                        --wait: give up when nothing is said for SECS (default --max)
  cos-voice finish                      end the current recording and transcribe it
  cos-voice transcribe FILE.wav         print the transcript of a recording
  cos-voice say [--preset NAME] [TEXT...]   speak TEXT (or stdin); one speaker at a time
  cos-voice stop                        stop speaking and cancel any recording
  cos-voice presets [--check|--hear]    list voices: name<TAB>description (--check: render each;
                                        --hear: render each and check the recognizer understands it)
  cos-voice beep start|stop|error       short earcon
  cos-voice log [N]                     the last N things said (default 20)
  cos-voice status | selftest

Settings (environment or ~/.config/cos/env) are those of bin/cos-voice, which explains them, and the programs' folders:
VOICE_WHISPER_DIR, VOICE_ESPEAK_DIR and VOICE_SOX_DIR. Without sox the presets lose their effects.

Sound comes from Windows' waveIn functions in blocks of BLOCK_MS; the recording's times are counted in blocks, not read
from a clock. Standard library only.
"""
import array, collections, ctypes, math, os, queue, re, shutil, subprocess, sys, tempfile, threading, time, wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cosplat                                                    # noqa: E402

RATE, SAMPLE_BYTES, BLOCK_MS = 16000, 2, 20
BLOCK_BYTES = RATE * SAMPLE_BYTES * BLOCK_MS // 1000
BUFFERS = 50                                     # blocks queued with Windows: one second may pass unread
PREROLL_BLOCKS = 10                              # kept from before a sound starts, so its first consonant is whole
MIN_SPEECH_BLOCKS = 15                           # a shorter recording means nothing was said
FULL_AUDIO_FRAMES, MIN_AUDIO_FRAMES, FRAMES_PER_SECOND = 1500, 768, 50     # bin/cos-voice, audio_ctx, explains these
ESPEAK_AMPLITUDE, PEAK_DB, HEAR_PERCENT, HEARD_PERCENT = 60, -3, 50, 80
PROMPT_CHARS, CONTEXT_CHARS = 560, 4000
SAY_WAIT_SECONDS = 30
SAID_KEPT, SAID_MOST = 200, 400
BAD_IN_A_ROW = 3                                 # unreadable parts that mean recognition itself is broken
SELFTEST = "the quick brown fox jumps over the lazy dog"
NOISE = re.compile(r"\[[^\]]*\]|\([^)]*\)|\*[^*]*\*")                       # whisper's [BLANK_AUDIO], (music), *cough*
STOP = re.compile(r"(^|[^a-z])(stop listening|stop conversation|goodbye|send it|send that|scratch that|clear that|delete that)$")
BEEPS = {"start": (0.12, 660, 990, 0.25), "stop": (0.12, 990, 660, 0.25), "error": (0.25, 220, 220, 0.2)}   # seconds, Hz, Hz, volume
CANCELLED, NOT_HERE, NO_SOUND, BUSY, NOT_PLAYED = 130, 2, 3, 4, 5            # exit codes, as bin/cos-voice
NO_MICROPHONE = ("no sound from the microphone: check that one is connected, and that Settings > Privacy & security > "
                 "Microphone lets desktop apps use it")

STATE = os.path.join(os.environ.get("XDG_STATE_HOME") or cosplat.home(".local", "state"), "cos-voice")


class VoiceError(Exception):
    """A failure with its message and the program's exit code"""

    def __init__(self, message, code=1):
        super().__init__(message)
        self.code = code


def setting(name, default=""):
    """A VOICE_* setting: the environment, then the installer's env file, then DEFAULT"""
    return cosplat.setting("VOICE_" + name, default)


def state(name):
    """The path of a file in the state folder"""
    return os.path.join(STATE, name)


def data_file(name):
    """voices.tsv or the vocab folder: the installed copy first, then the repository's manifests"""
    installed = os.path.join(setting("DATA") or cosplat.home(".local", "share", "cos-voice"), name)
    if os.path.exists(installed): return installed
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
    return os.path.join(root, "manifests", "voice-vocab" if name == "vocab" else name)


def program(name, folder):
    """The path of NAME.exe in the folder the setting FOLDER gives, or on the PATH; "" without it"""
    path = os.path.join(setting(folder), name + ".exe") if setting(folder) else ""
    return path if path and os.path.isfile(path) else shutil.which(name) or ""


def quiet_run(argv, **kw):
    """Run a helper program without a console window; its output is captured as text."""
    return subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf8",
                          errors="replace", creationflags=subprocess.CREATE_NO_WINDOW, **kw)


# ------------------------------------------------------------------------------------------------ recognizing speech

def words_of(text):
    """TEXT in lower case with one space around each word, for whole-word searches"""
    return re.sub(r"[^a-z0-9+#.'-]+", " ", f" {text.lower()} ")


def vocabulary():
    """{domain: its terms, most important first} from the vocab folder"""
    folder, out = data_file("vocab"), {}
    for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else ():
        if not name.endswith(".txt"): continue
        with open(os.path.join(folder, name), encoding="utf8") as f: lines = [line for line in f if not line.startswith("#")]
        out[name[:-4]] = [t.strip() for line in lines for t in line.split(",") if t.strip()]
    return out


def build_prompt():
    """Whisper's prompt: a glossary of the terms most likely to be said, its most important ones last, as whisper keeps
    only the end. The domains the conversation (VOICE_CONTEXT) uses share the space by how many of their terms it uses;
    without such a hint the preferred domains (VOICE_DOMAINS) share it equally. The terms in the conversation itself
    follow, and the assistant's name and its other forms (VOICE_NAMES), the wake word, close it."""
    fixed = setting("PROMPT")
    if fixed: return "" if fixed == "none" else fixed
    try:
        with open(setting("CONTEXT") or state("context.txt"), encoding="utf8", errors="replace") as f: context = words_of(f.read()[-CONTEXT_CHARS:])
    except OSError:
        context = ""
    terms, said, hits = vocabulary(), [], {}
    for domain, listed in terms.items():
        for t in listed:
            if words_of(t) in context:
                hits[domain] = hits.get(domain, 0) + 1
                if t not in said: said.append(t)
    weights = hits or {d: 1 for d in setting("DOMAINS", "electronics embedded computing").split() if d in terms}
    left = max(0, int(os.environ.get("PROMPT_CHARS", PROMPT_CHARS)) - sum(len(t) + 2 for t in said))
    listed = []
    for domain in sorted(weights, key=lambda d: (weights[d], [-ord(c) for c in d])):       # the heaviest next to the end
        share = left * weights[domain] // sum(weights.values())
        for t in terms[domain]:
            if t in said or t in listed: continue
            if len(t) + 2 > share: break
            listed.append(t); share -= len(t) + 2
    names = [n.strip() for n in setting("NAMES").split(",") if n.strip()]
    glossary = listed + said + names
    return "Glossary: " + ", ".join(glossary) + "." if glossary else ""


def recognizer():
    """"whisper" when dictation can work, else "none\""""
    if setting("STT", "auto") == "none": return "none"
    return "whisper" if program("whisper-cli", "WHISPER_DIR") and os.path.isfile(setting("MODEL")) else "none"


def clean_transcript(text):
    """TEXT on one line without whisper's non-speech markers; punctuation alone, its answer to silence, becomes nothing"""
    text = " ".join(NOISE.sub("", text.replace("\n", " ")).split())
    return text if any(c.isalnum() for c in text) else ""


def transcribe(path):
    """What is said in the recording PATH (16 kHz, 16-bit, mono WAV)"""
    if not os.path.isfile(path): raise VoiceError(f"no such recording: {path}")
    if recognizer() == "none":
        raise VoiceError("dictation is not installed: run install.ps1 -Voice", NOT_HERE)
    threads = int(setting("THREADS") or max(1, (os.cpu_count() or 2) // 2))              # half the cores: Pi stays responsive
    with wave.open(path) as w: seconds = w.getnframes() / w.getframerate()
    window = setting("AUDIO_CTX", "auto")
    if window == "auto":
        frames = max(MIN_AUDIO_FRAMES, int(seconds * FRAMES_PER_SECOND) + int(setting("AUDIO_PAD", "128")))
        window = frames if frames < FULL_AUDIO_FRAMES else 0
    prompt, vad = build_prompt(), setting("VAD")
    argv = [program("whisper-cli", "WHISPER_DIR"), "-m", setting("MODEL"), "-f", path, "-l", "en", "-nt", "-np", "-sns", "-t", str(threads),
            *(["--prompt", prompt] if prompt else []),
            *(["--vad", "-vm", vad, "--vad-speech-pad-ms", "200"] if vad and os.path.isfile(vad) else []), "-ac", str(window),
            *(["-bs", "1", "-bo", "1"] if setting("DECODE", "beam") == "greedy" else [])]
    r = quiet_run(argv)
    if r.returncode != 0: raise VoiceError(f"speech recognition failed (exit {r.returncode}): {' '.join(r.stderr.split()[-30:])}")
    return clean_transcript(r.stdout)


# ------------------------------------------------------------------------------------------------ recording

class WaveFormat(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("tag", ctypes.c_ushort), ("channels", ctypes.c_ushort), ("rate", ctypes.c_ulong), ("bytes_per_second", ctypes.c_ulong),
                ("block", ctypes.c_ushort), ("bits", ctypes.c_ushort), ("extra", ctypes.c_ushort)]


class WaveHeader(ctypes.Structure):
    _fields_ = [("data", ctypes.c_void_p), ("length", ctypes.c_ulong), ("recorded", ctypes.c_ulong), ("user", ctypes.c_size_t),
                ("flags", ctypes.c_ulong), ("loops", ctypes.c_ulong), ("next", ctypes.c_void_p), ("reserved", ctypes.c_size_t)]


class Microphone:
    """Blocks of BLOCK_MS from Windows' default microphone, for as long as a with block runs"""
    DEFAULT_DEVICE, EVENT_CALLBACK, DONE = 0xFFFFFFFF, 0x50000, 0x1

    def __enter__(self):
        self.k = ctypes.WinDLL("kernel32", use_last_error=True)
        self.w = ctypes.WinDLL("winmm")
        self.k.CreateEventW.restype = ctypes.c_void_p
        self.k.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.k.CloseHandle.argtypes = [ctypes.c_void_p]
        self.w.waveInOpen.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_uint, ctypes.POINTER(WaveFormat), ctypes.c_size_t,
                                      ctypes.c_size_t, ctypes.c_ulong]
        for name in ("waveInStart", "waveInReset", "waveInClose"): getattr(self.w, name).argtypes = [ctypes.c_void_p]
        for name in ("waveInPrepareHeader", "waveInUnprepareHeader", "waveInAddBuffer"):
            getattr(self.w, name).argtypes = [ctypes.c_void_p, ctypes.POINTER(WaveHeader), ctypes.c_uint]
        self.event, self.device = self.k.CreateEventW(None, False, False, None), ctypes.c_void_p()
        form = WaveFormat(1, 1, RATE, RATE * SAMPLE_BYTES, SAMPLE_BYTES, 8 * SAMPLE_BYTES, 0)
        code = self.w.waveInOpen(ctypes.byref(self.device), self.DEFAULT_DEVICE, ctypes.byref(form), self.event, 0, self.EVENT_CALLBACK)
        if code != 0: self.k.CloseHandle(self.event); raise VoiceError(NO_MICROPHONE + f" (waveIn error {code})", NO_SOUND)
        self.buffers = [ctypes.create_string_buffer(BLOCK_BYTES) for _ in range(BUFFERS)]
        self.headers = [WaveHeader(ctypes.addressof(b), BLOCK_BYTES) for b in self.buffers]
        for h in self.headers:
            self.w.waveInPrepareHeader(self.device, h, ctypes.sizeof(h)); self.w.waveInAddBuffer(self.device, h, ctypes.sizeof(h))
        self.w.waveInStart(self.device)
        self.at = 0
        return self

    def read(self):
        """The next block; raises VoiceError when the microphone stops giving sound."""
        h = self.headers[self.at]
        for _ in range(20):
            if ctypes.c_ulong.from_address(ctypes.addressof(h) + WaveHeader.flags.offset).value & self.DONE: break
            self.k.WaitForSingleObject(self.event, 100)
        else:
            raise VoiceError(NO_MICROPHONE, NO_SOUND)
        block = self.buffers[self.at].raw[:h.recorded]
        h.flags &= ~self.DONE
        self.w.waveInAddBuffer(self.device, h, ctypes.sizeof(h))
        self.at = (self.at + 1) % BUFFERS
        return block

    def __exit__(self, *_):
        self.w.waveInReset(self.device)
        for h in self.headers: self.w.waveInUnprepareHeader(self.device, h, ctypes.sizeof(h))
        self.w.waveInClose(self.device)
        self.k.CloseHandle(self.event)


class Transcriber:
    """Transcribes the parts of a recording in order while it goes on. put(blocks) hands one over; take() returns the
    texts that are ready; busy() is whether any is still being worked on; wait() returns once none is."""

    def __init__(self):
        self.parts, self.ready, self.open, self.error, self.bad = queue.Queue(), queue.Queue(), 0, None, 0
        self.folder = tempfile.mkdtemp(prefix="listen-", dir=STATE)
        threading.Thread(target=self._work, daemon=True).start()

    def _work(self):
        while True:
            path = self.parts.get()
            text = ""
            try: text, self.bad = transcribe(path), 0
            except Exception as e:                           # one unreadable part is skipped; a worker that ended
                self.bad += 1                                # here would leave wait() blocked for good
                if self.bad >= BAD_IN_A_ROW:
                    self.error = e if isinstance(e, VoiceError) else VoiceError(f"speech recognition failed: {e}")
            try: os.remove(path)
            except OSError: pass
            self.ready.put(text)
            self.parts.task_done()

    def put(self, blocks):
        self.open += 1
        path = os.path.join(self.folder, f"{time.time_ns()}-{self.open}.wav")
        write_wav(path, b"".join(blocks)); self.parts.put(path)

    def take(self):
        if self.error: raise self.error
        out = []
        while not self.ready.empty(): out.append(self.ready.get()); self.open -= 1
        return [t for t in out if t]

    def busy(self): return self.open > 0

    def wait(self): self.parts.join()

    def close(self):
        shutil.rmtree(self.folder, ignore_errors=True)


def write_wav(path, data):
    """DATA (16-bit mono samples at RATE) as the WAV file PATH"""
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(SAMPLE_BYTES); w.setframerate(RATE); w.writeframes(data)


def loudness(block):
    """The root mean square of a block's samples, from 0 to 1"""
    samples = array.array("h", block)
    return math.sqrt(sum(s * s for s in samples) / len(samples)) / 32768 if samples else 0


def ends_with_stop(text):
    """TEXT ends with a stop phrase, as whole words"""
    return bool(STOP.search(re.sub(r"[\s!-/:-@\[-`{-~]+$", "", text.lower())))


def flagged(name):
    """Whether another cos-voice asked for NAME (finish or cancel)"""
    return os.path.exists(state(name))


def record(source, transcriber, longest, wait, mode, options):
    """Record from SOURCE until MODE's end (bin/cos-voice, VOICE_STOP), finish, LONGEST seconds, or WAIT seconds in which
    nothing is said. Each part between pauses goes to TRANSCRIBER while the speaker goes on. Returns the transcript, or
    None when it was cancelled. OPTIONS: level (0 to 1), onset, segment, pause and max_seg in seconds."""
    blocks = lambda seconds: max(1, round(seconds * 1000 / BLOCK_MS))
    onset, gap, most, hold = (blocks(options[k]) for k in ("onset", "segment", "max_seg", "pause"))
    before, part, texts = collections.deque(maxlen=PREROLL_BLOCKS + onset), [], []
    loud = quiet = spoken = 0
    silent, ended = True, False
    for count in range(blocks(longest)):
        if flagged("cancel"): return None
        if flagged("finish"): break
        block = source.read()
        level = loudness(block)
        silent = silent and level == 0
        if part:
            part.append(block); quiet = 0 if level >= options["level"] else quiet + 1
            spoken += level >= options["level"]
            if quiet >= gap or len(part) >= most:
                if spoken + PREROLL_BLOCKS >= MIN_SPEECH_BLOCKS: transcriber.put(part)
                part = []; before.clear(); loud = 0
                quiet = quiet if quiet >= gap else 0
        else:
            before.append(block); quiet += 1
            loud = loud + 1 if level >= options["level"] else 0
            if loud >= onset: part, spoken, quiet = list(before), loud, 0
        for text in transcriber.take():
            texts.append(text)
            ended = ended or (mode != "key" and ends_with_stop(text))
        if ended: part = []; break
        if part or transcriber.busy(): continue
        if not texts and count + 1 >= blocks(wait): break
        if texts and mode == "pause" and quiet >= hold: break
    if silent and not texts and not part: raise VoiceError(NO_MICROPHONE, NO_SOUND)
    if part and spoken + PREROLL_BLOCKS >= MIN_SPEECH_BLOCKS: transcriber.put(part)
    transcriber.wait()
    texts += transcriber.take()
    return None if flagged("cancel") else " ".join(texts)


def fraction(text):
    """A level setting: "1%" or 0.01"""
    return float(text[:-1]) / 100 if text.endswith("%") else float(text)


def listen(args):
    """Record from the microphone and print the transcript."""
    longest, wait, mode = 120.0, 0.0, setting("STOP", "pause")
    while args:
        name = args.pop(0)
        if name == "--no-autostop": mode = "key"
        elif name in ("--max", "--wait", "--stop") and args:
            value = args.pop(0)
            if name == "--max": longest = float(value)
            elif name == "--wait": wait = float(value)
            else: mode = value
        else: raise VoiceError(f"listen: unknown option {name}", 2)
    if mode not in ("pause", "phrase", "key"): raise VoiceError("listen: --stop must be pause, phrase or key", 2)
    if recognizer() == "none": raise VoiceError("dictation is not installed: run install.ps1 -Voice", NOT_HERE)
    options = {"level": fraction(setting("LEVEL", "1%")), "onset": float(setting("ONSET", "0.02")), "segment": float(setting("SEGMENT", "0.8")),
               "pause": float(setting("PAUSE", "2")), "max_seg": float(setting("MAX_SEG", "10"))}
    with open(state("listen.lock"), "a") as lock:
        if not cosplat.lock_file(lock, blocking=False): raise VoiceError("already listening (cos-voice finish to stop)", BUSY)
        for name in ("finish", "cancel"): forget(name)
        transcriber = Transcriber()
        try:
            beep("start")
            with Microphone() as source: text = record(source, transcriber, longest, wait or longest, mode, options)
            if text is None: return CANCELLED
            beep("stop")
            if text: print(text)
            return 0
        finally:
            transcriber.close()
            for name in ("finish", "cancel"): forget(name)
            cosplat.unlock_file(lock)


def forget(name):
    """Remove a file of the state folder, if it is there."""
    try: os.remove(state(name))
    except OSError: pass


def in_use(name):
    """Whether a running cos-voice holds the lock NAME"""
    with open(state(name), "a") as lock:
        if not cosplat.lock_file(lock, blocking=False): return True
        cosplat.unlock_file(lock)
        return False


def ask(name):
    """Leave the request NAME (finish or cancel) for the cos-voice that is listening, if one is."""
    if in_use("listen.lock"):
        with open(state(name), "w"): pass


def stop():
    """Stop speaking and cancel any recording. The speaker is ended only while it holds its lock, so a process that got
    the number of one long gone is left alone."""
    if in_use("say.lock"):
        try:
            with open(state("say.pid"), encoding="utf8") as f: cosplat.terminate(int(f.read()), force=True)
        except (OSError, ValueError):
            pass
    ask("cancel")
    return 0


# ------------------------------------------------------------------------------------------------ speaking

def presets():
    """{name: (espeak voice, speed, pitch, effects, description)} from voices.tsv, in its order"""
    out = {}
    with open(data_file("voices.tsv"), encoding="utf8") as f:
        for line in f:
            row = line.rstrip("\n").split("\t")
            if len(row) >= 6 and not line.startswith("#"): out[row[0]] = tuple(row[1:6])
    return out


def render(path, voice, speed, pitch, effects, text):
    """TEXT spoken into the WAV file PATH, with sox's EFFECTS ("-": none) and its loudness evened out. The programs get file
    names relative to their folder: sox cannot open a path with letters outside Windows' own code page."""
    espeak, sox = program("espeak-ng", "ESPEAK_DIR"), program("sox", "SOX_DIR")
    if not espeak: raise VoiceError("espeak-ng is not installed: run install.ps1 -Voice", NO_SOUND)
    folder = tempfile.mkdtemp(prefix="say-", dir=STATE)
    try:
        with open(os.path.join(folder, "text"), "w", encoding="utf8") as f: f.write(text)
        r = quiet_run([espeak, "-v", voice, "-s", str(speed), "-p", str(pitch), "-a", str(ESPEAK_AMPLITUDE), "-b", "1", "-f", "text", "-w", "raw.wav"],
                      cwd=folder, env={**os.environ, "ESPEAK_DATA_PATH": os.path.dirname(espeak)})
        made = "raw.wav"
        if r.returncode == 0 and sox:
            words = [] if effects == "-" else effects.split()
            r, made = quiet_run([sox, "-V1", "raw.wav", "-b", "16", "out.wav", *words, "gain", "-n", str(PEAK_DB)], cwd=folder), "out.wav"
        if r.returncode != 0 or not os.path.isfile(os.path.join(folder, made)):
            raise VoiceError(f"the voice failed (exit {r.returncode}): {' '.join(r.stderr.split()[-30:])}", NOT_PLAYED)
        os.replace(os.path.join(folder, made), path)
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def play(path):
    """Play a WAV file to its end on Windows' default output."""
    import winsound
    try: winsound.PlaySound(path, winsound.SND_FILENAME | winsound.SND_NODEFAULT)
    except RuntimeError as e: raise VoiceError(f"playback failed: {e}", NOT_PLAYED)


def beep(kind):
    """A short tone, unless VOICE_EARCONS=0; without a sound output it is left out."""
    if setting("EARCONS", "1") != "1": return
    seconds, first, last, volume = BEEPS.get(kind, BEEPS["error"])
    n, phase, samples = int(RATE * seconds), 0.0, array.array("h")
    for i in range(n):
        phase += 2 * math.pi * (first + (last - first) * i / n) / RATE
        samples.append(int(32767 * volume * math.sin(phase) * min(1, i / 80, (n - i) / 80)))
    path = state(f"beep-{os.getpid()}.wav")
    write_wav(path, samples.tobytes())
    try: play(path)
    except VoiceError: pass
    finally: os.remove(path)


def remember(text):
    """Add TEXT to the log of what was said, which is kept short."""
    path = state("said.log")
    try:
        with open(path, encoding="utf8") as f: lines = f.read().splitlines()
    except OSError:
        lines = []
    lines.append(f"{time.strftime('%H:%M:%S')}\t{' '.join(text.split())}")
    if len(lines) > SAID_MOST: lines = lines[-SAID_KEPT:]
    with open(path, "w", encoding="utf8") as f: f.write("\n".join(lines) + "\n")


def say(args):
    """Speak the text of ARGS, or of standard input."""
    name = setting("PRESET", "robot")
    if args[:1] == ["--preset"] and len(args) > 1: name, args = args[1], args[2:]
    if args[:1] == ["--"]: args = args[1:]
    text = " ".join(args) if args else sys.stdin.read()
    if not text.strip(): return 0
    if name not in presets(): raise VoiceError(f"unknown preset '{name}' (see: cos-voice presets)")
    voice, speed, pitch, effects, _ = presets()[name]
    path, end = state(f"speech-{os.getpid()}.wav"), time.monotonic() + SAY_WAIT_SECONDS
    with open(state("say.lock"), "a") as lock:
        while not cosplat.lock_file(lock, blocking=False):
            if time.monotonic() > end: raise VoiceError("another voice has been speaking for 30 s; run cos-voice stop", NOT_PLAYED)
            time.sleep(0.05)
        for left in os.listdir(STATE):                       # of speakers that were stopped
            if left.startswith("speech-"): forget(left)
        with open(state("say.pid"), "w", encoding="utf8") as f: f.write(str(os.getpid()))
        try:
            remember(text)
            render(path, voice, setting("SPEED") or speed, pitch, effects, text)
            play(path)
        finally:
            forget(os.path.basename(path)); forget("say.pid"); cosplat.unlock_file(lock)
    return 0


# ------------------------------------------------------------------------------------------------ checks

def recognized(path):
    """(what is heard in PATH, how many of SELFTEST's words are in it)"""
    plain = path + ".16k.wav"
    sox = program("sox", "SOX_DIR")
    if sox:
        quiet_run([sox, "-V1", os.path.basename(path), "-r", str(RATE), "-c", "1", "-b", "16", os.path.basename(plain)], cwd=os.path.dirname(path))
    try: heard = " ".join(re.findall("[a-z]+", transcribe(plain if sox else path).lower()))
    finally: forget(os.path.basename(plain))
    return heard, sum(w in heard.split() for w in SELFTEST.split())


def list_presets(check):
    """Print the voices; with CHECK render each, or also recognize it. Returns 1 when one fails."""
    failed, total = 0, len(SELFTEST.split())
    for name, (voice, speed, pitch, effects, description) in presets().items():
        if not check: print(f"{name}\t{description}"); continue
        path, line, ok = state(f"check-{name}.wav"), f"({voice} {effects})", False
        try:
            render(path, voice, speed, pitch, effects, SELFTEST if check == "--hear" else "testing")
            ok, line = True, ""
            if check == "--hear":
                heard, hit = recognized(path)
                ok, line = hit * 100 >= total * HEAR_PERCENT, f"{hit}/{total} words"
                if not ok: line += ": " + heard
        except VoiceError as e:
            line = f"{line} {e}"
        forget(os.path.basename(path))
        print(f"{'ok  ' if ok else 'FAIL'}  {name:<10} {line}".rstrip(), flush=True)
        failed |= not ok
    return int(failed)


def selftest():
    """Speak a sentence into a file and recognize it, then render every preset. Needs no microphone or speakers."""
    if setting("STT", "auto") == "none": print("dictation is not installed: checking the voice only"); return list_presets("--check")
    if recognizer() == "none": print("FAIL: no speech recognizer"); return 1
    path, total = state("selftest.wav"), len(SELFTEST.split())
    render(path, "en-us", 150, 50, "-", SELFTEST)
    heard, hit = recognized(path)
    forget("selftest.wav")
    print(f"heard: {heard}")
    if hit * 100 < total * HEARD_PERCENT: print(f"FAIL: recognized {hit} of {total} words"); return 1
    print(f"ok: recognized {hit} of {total} words (whisper)")
    return list_presets("--check")


def status():
    """Print what is installed and what is going on, as KEY=VALUE lines."""
    yes = lambda value: "yes" if value else "no"
    print(f"stt={recognizer()}\nmodel={setting('MODEL') or 'none'}\npreset={setting('PRESET', 'robot')}\n"
          f"listening={yes(in_use('listen.lock'))}\nspeaking={yes(in_use('say.lock'))}\n"
          f"espeak={yes(program('espeak-ng', 'ESPEAK_DIR'))}\nsox={yes(program('sox', 'SOX_DIR'))}")
    return 0


def log(count):
    """Print the last COUNT things said."""
    try:
        with open(state("said.log"), encoding="utf8") as f: print("".join(f.readlines()[-count:]), end="")
    except OSError:
        pass
    return 0


def main(args):
    os.makedirs(STATE, exist_ok=True)
    command, rest = (args[0], list(args[1:])) if args else ("", [])
    try:
        if command == "listen": return listen(rest)
        if command == "finish": ask("finish"); return 0
        if command == "prompt": print(build_prompt()); return 0
        if command == "transcribe" and rest: print(transcribe(rest[0])); return 0
        if command == "say": return say(rest)
        if command == "stop": return stop()
        if command == "presets": return list_presets(rest[0] if rest else "")
        if command == "beep": beep(rest[0] if rest else "start"); return 0
        if command == "status": return status()
        if command == "log": return log(int(rest[0]) if rest else 20)
        if command == "selftest": return selftest()
    except VoiceError as e:
        print(f"cos-voice: {e}", file=sys.stderr); return e.code
    print(__doc__.split("\nSettings")[0]); return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
