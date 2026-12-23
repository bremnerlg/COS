"""cos-voice on Windows (winvoice): when a recording ends and what is transcribed, with made-up sound and a recognizer
that knows its answers; and the whole chain with the real programs where they are installed."""
import array, math, os, shutil, subprocess, sys, tempfile, threading, unittest, wave
from unittest import mock

LIB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, LIB)
import cosplat, winvoice                                          # noqa: E402

BLOCKS = 1000 // winvoice.BLOCK_MS                                # in a second
OPTIONS = {"level": 0.01, "onset": 0.02, "segment": 0.8, "pause": 2.0, "max_seg": 10.0}
NOISE = 20                                                        # the amplitude of a quiet room


class Sound:
    """A microphone that hears SPANS, (seconds, loud or not), and then quiet for ever"""

    def __init__(self, *spans, noise=NOISE):
        n = winvoice.BLOCK_BYTES // winvoice.SAMPLE_BYTES
        tone = lambda height: array.array("h", [int(height * math.sin(i / 3)) for i in range(n)]).tobytes()
        self.loud, self.quiet, self.read_blocks = tone(8000), tone(noise), 0
        self.blocks = [loud for seconds, loud in spans for _ in range(round(seconds * BLOCKS))]

    def read(self):
        i = self.read_blocks; self.read_blocks += 1
        return self.loud if i < len(self.blocks) and self.blocks[i] else self.quiet

    @property
    def seconds(self): return self.read_blocks / BLOCKS


class Answers:
    """A recognizer that gives TEXTS in order, each LATE polls after its part was handed over"""

    def __init__(self, *texts, late=0):
        self.texts, self.late, self.parts, self.waiting = list(texts), late, [], []

    def put(self, blocks): self.parts.append(len(blocks) / BLOCKS); self.waiting.append([self.late, self.texts.pop(0)])

    def take(self):
        for w in self.waiting: w[0] -= 1
        out = [t for left, t in self.waiting if left < 0]
        self.waiting = [w for w in self.waiting if w[0] >= 0]
        return [t for t in out if t]

    def busy(self): return bool(self.waiting)

    def wait(self): self.late = 0; self.waiting = [[0, t] for _, t in self.waiting]


class Record(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="voice "); self.addCleanup(shutil.rmtree, self.d)
        p = mock.patch.object(winvoice, "STATE", self.d); p.start(); self.addCleanup(p.stop)

    def record(self, sound, answers, longest=60, wait=20, mode="pause", **options):
        return winvoice.record(sound, answers, longest, wait, mode, {**OPTIONS, **options})

    def test_a_sentence_and_a_long_pause_end_it(self):
        sound, answers = Sound((1, False), (2, True)), Answers("What is a yagi antenna?")
        self.assertEqual(self.record(sound, answers), "What is a yagi antenna?")
        self.assertAlmostEqual(sound.seconds, 1 + 2 + 2, delta=0.1)
        self.assertAlmostEqual(answers.parts[0], 0.2 + 2 + 0.8, delta=0.1)                # from just before the sound to the gap

    def test_a_short_pause_does_not_end_it(self):
        sound, answers = Sound((1, True), (1.5, False), (1, True)), Answers("First part", "second part.")
        self.assertEqual(self.record(sound, answers), "First part second part.")
        self.assertEqual(len(answers.parts), 2)

    def test_it_goes_on_recording_while_the_recognizer_works(self):
        sound, answers = Sound((1, True), (2.5, False), (1, True)), Answers("one", "two", late=2 * BLOCKS)
        self.assertEqual(self.record(sound, answers), "one two")                            # two came after the pause, but before one's text

    def test_stop_phrases_end_it_at_once_except_in_key_mode(self):
        sound = Sound((1, True), (1, False), (30, True))
        self.assertEqual(self.record(sound, Answers("Tell me about OFDM. Send it."), mode="phrase"), "Tell me about OFDM. Send it.")
        self.assertLess(sound.seconds, 3)
        self.assertTrue(winvoice.ends_with_stop("please, stop listening!")); self.assertFalse(winvoice.ends_with_stop("resend it"))
        self.assertFalse(winvoice.ends_with_stop("send it later"))
        sound = Sound((1, True))
        self.assertEqual(self.record(sound, Answers("send it"), longest=8, mode="key"), "send it")
        self.assertEqual(sound.seconds, 8)

    def test_it_gives_up_when_nothing_is_said(self):
        sound = Sound()
        self.assertEqual(self.record(sound, Answers(), wait=5), ""); self.assertEqual(sound.seconds, 5)
        sound = Sound((0.5, False), (0.02, True))                                         # a click is not speech
        self.assertEqual(self.record(sound, Answers(), wait=5), "")

    def test_a_part_without_a_pause_is_transcribed_after_the_longest_time(self):
        answers = Answers("a", "b", "c send it")
        self.assertEqual(self.record(Sound((60, True)), answers, mode="phrase", max_seg=4.0), "a b c send it")
        self.assertEqual([round(p) for p in answers.parts], [4, 4, 4])

    def test_finish_keeps_what_was_said_and_cancel_drops_it(self):
        for name, expected in (("finish", "so far"), ("cancel", None)):
            sound = Sound((60, True))
            read = sound.read
            def reading():
                if sound.read_blocks == 2 * BLOCKS: open(winvoice.state(name), "w").close()
                return read()
            sound.read = reading
            self.assertEqual(self.record(sound, Answers("so far")), expected)
            winvoice.forget(name)

    def test_a_microphone_that_gives_only_zeros_is_reported(self):
        with self.assertRaises(winvoice.VoiceError) as e: self.record(Sound(noise=0), Answers(), wait=2)
        self.assertEqual(e.exception.code, winvoice.NO_SOUND); self.assertIn("Privacy", str(e.exception))


class Words(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, self.d)
        p = mock.patch.object(winvoice, "STATE", self.d); p.start(); self.addCleanup(p.stop)

    def test_whispers_markers_and_lone_punctuation_go(self):
        self.assertEqual(winvoice.clean_transcript(" [BLANK_AUDIO]\n Hello  there. (music) *cough*\n"), "Hello there.")
        self.assertEqual(winvoice.clean_transcript(" . \n"), "")

    def test_the_prompt_ends_with_the_conversations_terms_and_the_name(self):
        with open(winvoice.state("context.txt"), "w", encoding="utf8") as f: f.write("We talked about FreeRTOS and the ESP32-S3.")
        with mock.patch.dict(os.environ, {"VOICE_NAMES": "C3P0, See Threepio", "VOICE_DATA": self.d}):
            prompt = winvoice.build_prompt()
        self.assertTrue(prompt.startswith("Glossary: ")); self.assertTrue(prompt.endswith("C3P0, See Threepio."), prompt)
        self.assertLess(prompt.index("STM32"), prompt.index("FreeRTOS")); self.assertLess(len(prompt), winvoice.PROMPT_CHARS + 60)
        with mock.patch.dict(os.environ, {"VOICE_PROMPT": "none"}): self.assertEqual(winvoice.build_prompt(), "")

    def test_the_log_of_what_was_said_stays_short(self):
        for i in range(winvoice.SAID_MOST + 5): winvoice.remember(f"line {i}")
        with open(winvoice.state("said.log"), encoding="utf8") as f: lines = f.read().splitlines()
        self.assertLess(len(lines), winvoice.SAID_MOST); self.assertTrue(lines[-1].endswith(f"line {winvoice.SAID_MOST + 4}"))

    @unittest.skipUnless(cosplat.WINDOWS, "Windows")
    def test_stop_leaves_a_process_alone_that_is_not_speaking(self):
        with open(winvoice.state("say.pid"), "w") as f: f.write(str(os.getpid()))        # left by a speaker long gone
        self.assertEqual(winvoice.stop(), 0)
        self.assertFalse(os.path.exists(winvoice.state("cancel")))


class Transcribing(unittest.TestCase):
    def test_a_recognizer_that_cannot_start_is_reported_and_never_blocks(self):
        """Any failure of a part, not only a VoiceError, is counted; enough of them in a row is the error take() gives."""
        d = tempfile.mkdtemp(prefix="voice é "); self.addCleanup(shutil.rmtree, d)
        with mock.patch.object(winvoice, "STATE", d), \
             mock.patch.object(winvoice, "transcribe", side_effect=FileNotFoundError("whisper-cli.exe")):
            transcriber = winvoice.Transcriber(); self.addCleanup(transcriber.close)
            for _ in range(winvoice.BAD_IN_A_ROW): transcriber.put([b"\0\0" * 160])
            done = threading.Thread(target=transcriber.wait, daemon=True); done.start(); done.join(10)
            self.assertFalse(done.is_alive())
            with self.assertRaises(winvoice.VoiceError) as e: transcriber.take()
            self.assertIn("whisper-cli.exe", str(e.exception))
            self.assertEqual(os.listdir(transcriber.folder), [])


class Started(unittest.TestCase):
    def test_it_starts_the_way_its_launcher_starts_it(self):
        """The installed .exe runs the script with runpy, which leaves the script's folder off the module path."""
        script = os.path.join(LIB, "winvoice.py")
        with tempfile.TemporaryDirectory() as d:
            r = subprocess.run([sys.executable, "-c", "import runpy, sys; sys.argv = [sys.argv[1], 'presets']; runpy.run_path(sys.argv[0], run_name='__main__')", script],
                               cwd=d, env={**os.environ, "XDG_STATE_HOME": d}, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr); self.assertIn("robot\t", r.stdout)


@unittest.skipUnless(cosplat.WINDOWS and winvoice.recognizer() == "whisper" and winvoice.program("espeak-ng", "ESPEAK_DIR"),
                     "the voice programs are not installed")
class Real(unittest.TestCase):
    def test_a_spoken_question_is_recorded_and_understood(self):
        """espeak-ng's speech stands in for the microphone, through the real recognizer."""
        d = tempfile.mkdtemp(prefix="voice é "); self.addCleanup(shutil.rmtree, d)
        with mock.patch.object(winvoice, "STATE", d):
            path = winvoice.state("q.wav")
            winvoice.render(path, "en-us", 150, 50, "rate 16000", "How does a transistor amplify a signal? Send it.")
            with wave.open(path) as w: self.assertEqual(w.getframerate(), winvoice.RATE); data = w.readframes(w.getnframes())
            sound = Sound()
            blocks = [data[i:i + winvoice.BLOCK_BYTES] for i in range(0, len(data) - winvoice.BLOCK_BYTES, winvoice.BLOCK_BYTES)]
            sound.read = lambda: blocks.pop(0) if blocks else sound.quiet
            transcriber = winvoice.Transcriber(); self.addCleanup(transcriber.close)
            heard = winvoice.record(sound, transcriber, 60, 20, "phrase", OPTIONS).lower()
        for word in ("transistor", "amplify", "signal", "send it"): self.assertIn(word, heard)


if __name__ == "__main__":
    unittest.main()
