"""speech: what the COS panel says aloud after a result, and that nothing is said with spoken replies off."""
import io, json, os, unittest
from contextlib import redirect_stdout
from unittest import mock

from dk import cli, speech
from tests.fake import FakeDesktop

REPLY = """Sir.

The capital of France is **Paris**, its largest city [1]. See <wp:Paris#26> or https://en.wikipedia.org/wiki/Paris.

Sources and references:
[1] Wikipedia: Paris

ANSWER: Paris

Sir."""


class Speech(FakeDesktop):
    def settings(self, **s):
        path = os.path.join(self.dir, "voice.json")
        with open(path, "w") as f: json.dump(s, f)
        voice = os.path.join(self.dir, "cos-voice")
        with open(voice, "w") as f: f.write("#!/usr/bin/env bash\necho \"$@\" > " + os.path.join(self.dir, "said") + "\n")
        os.chmod(voice, 0o755)
        for k, v in (("SETTINGS", path), ("COS_VOICE", voice)):
            p = mock.patch.object(speech, k, v); p.start(); self.addCleanup(p.stop)

    def test_only_the_answer_is_spoken_as_plain_words(self):
        self.assertEqual(speech.spoken_part(REPLY), "The capital of France is Paris, its largest city. See or a link.")
        self.assertEqual(speech.spoken_part("volume 0% -> 20%"), "volume 0 percent to 20 percent")

    def test_a_long_answer_is_cut_at_a_sentence_end(self):
        words = speech.spoken_part("This is a sentence. " * 60)
        self.assertLessEqual(len(words), speech.MAX_SPOKEN)
        self.assertTrue(words.endswith("."))

    def test_the_voice_settings_are_used_and_spoken_replies_off_says_nothing(self):
        self.settings(speak=True, preset="klatt", speed=180)
        argv, env = speech.say_argv(REPLY)
        self.assertEqual(argv[1:4], ["say", "--preset", "klatt"])
        self.assertEqual(env, {"VOICE_SPEED": "180"})
        self.settings(speak=False, preset="klatt")
        self.assertIsNone(speech.say_argv(REPLY))
        out = io.StringIO()
        with redirect_stdout(out): code = cli.main(["say", REPLY])
        self.assertEqual(code, 0)
        self.assertIn("spoken replies are off", json.loads(out.getvalue())["observation"])

    def test_say_runs_cos_voice_in_its_own_place(self):
        self.settings(speak=True, preset="klatt")
        with mock.patch.object(os, "execvpe") as ex:
            cli.main(["say", "volume 0% -> 20%"])
        argv = ex.call_args[0][1]
        self.assertEqual(argv[-1], "volume 0 percent to 20 percent")


if __name__ == "__main__":
    unittest.main()
