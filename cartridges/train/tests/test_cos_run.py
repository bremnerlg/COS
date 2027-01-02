"""cos_run: the headless COS prompts, cart-eval quick and persona wrappers, event final-text parsing and prompt dump."""
import json, os, subprocess, types
from unittest import mock

from ct import cos_run, paths
import cosplat  # noqa: E402 (ct puts cartridges/lib on the path)
from tests.base import TrainCase


def event(kind, **fields):
    """One JSON event line."""
    return json.dumps({"type": kind, **fields}) + "\n"


def assistant(text, reason="stop", **extra):
    """A message_end event for an assistant message."""
    return event("message_end", message={"role": "assistant", "content": [{"type": "text", "text": text}], "stopReason": reason, **extra})


class CosRun(TrainCase):
    def test_final_text_ignores_unfinished_runs_and_takes_the_last_nonempty_answer(self):
        self.assertEqual(cos_run.final_text(assistant("first") + assistant("second")), "second")
        self.assertEqual(cos_run.final_text(assistant("partial", "length")), "partial")
        for reason in ("error", "aborted", "toolUse"):
            self.assertEqual(cos_run.final_text(assistant("preamble", reason)), "")
        self.assertEqual(cos_run.final_text(assistant("first") + assistant("", "error")), "")
        self.assertEqual(cos_run.final_text("not json\n" + assistant("ok") + "\n"), "ok")
        self.assertEqual(cos_run.final_text(event("message_end", message={"role": "user", "content": "q"})), "")
        mixed = json.dumps({"type": "message_end", "message": {"role": "assistant", "content": [
            {"type": "text", "text": "one"}, {"type": "toolCall", "id": "x"}, {"type": "text", "text": "two"}]}})
        self.assertEqual(cos_run.final_text(mixed + "\n"), "one\ntwo")

    def test_ask_sets_the_training_environment_and_returns_empty_on_errors(self):
        seen = {}
        def run(argv, **kw):
            seen.update({"argv": argv, **kw})
            return types.SimpleNamespace(stdout=assistant("answer"), stderr="", returncode=0)
        with mock.patch.object(cos_run.subprocess, "run", run):
            self.assertEqual(cos_run.ask("What is 2+2?", env_extra={"EXTRA": "1"}, timeout=7), "answer")
        self.assertEqual(seen["argv"], [*cosplat.script_argv(paths.COS), "--no-session", "--mode", "json", "--", "What is 2+2?"])
        self.assertEqual(seen["timeout"], 7)
        env = seen["env"]
        self.assertEqual((env["COS_VOICE_OFF"], env["CART_NO_CASEBOOK"], env["COS_NO_NOTEBOOK"], env["COS_KEEP_PROFILE"], env["EXTRA"]),
                         ("1", "1", "1", "1", "1"))
        self.assertEqual(seen["cwd"], paths.HOME)
        self.assertIs(seen["stdin"], subprocess.DEVNULL)
        for error in (OSError("missing"), subprocess.TimeoutExpired("cos", 7)):
            with mock.patch.object(cos_run.subprocess, "run", side_effect=error):
                self.assertEqual(cos_run.ask("q"), "")

    def test_cart_eval_quick_parses_all_and_reports_failures(self):
        def run(argv, **kw):
            return types.SimpleNamespace(stdout="noise\nALL           12/16    75.0%\n", stderr="", returncode=0)
        seen = {}
        def capture(argv, **kw):
            seen.update({"argv": argv, **kw}); return run(argv, **kw)
        with mock.patch.object(cos_run.subprocess, "run", capture):
            self.assertEqual(cos_run.cart_eval_quick(), (12, 16, ""))
        self.assertEqual(seen["argv"], [*cosplat.script_argv(paths.CART_EVAL), "--module", "quick", "--quick", "--label", "cos-train"])
        self.assertEqual(seen["env"]["COS_KEEP_PROFILE"], "1")
        with mock.patch.object(cos_run.subprocess, "run", lambda *a, **k: types.SimpleNamespace(stdout="", stderr="boom", returncode=1)):
            passes, total, err = cos_run.cart_eval_quick()
            self.assertEqual((passes, total), (None, 0)); self.assertIn("boom", err)
        with mock.patch.object(cos_run.subprocess, "run", side_effect=subprocess.TimeoutExpired("cart-eval", 1)):
            self.assertEqual(cos_run.cart_eval_quick()[0], None)

    def test_persona_quick_handles_missing_script_success_and_missing_output(self):
        cart = os.path.join(self.tmp, "cart")
        os.makedirs(os.path.join(cart, "bench"))
        with mock.patch.object(paths, "CART", cart):
            self.assertEqual(cos_run.persona_quick("qwen3.5-4b-abl"), (None, 0, "eval_persona.py is not installed"))
            script = os.path.join(cart, "bench", "eval_persona.py")
            with open(script, "w") as f: f.write("pass\n")
            seen = {}
            def run(argv, **kw):
                seen.update({"argv": argv, **kw})
                return types.SimpleNamespace(stdout="score: last line 'Sir.' 4/5\n", stderr="", returncode=0)
            with mock.patch.object(cos_run.subprocess, "run", run):
                self.assertEqual(cos_run.persona_quick("qwen3.5-4b-abl"), (4, 5, ""))
            self.assertEqual(seen["argv"][1:4], [script, "--quick", "--model"])
            self.assertEqual(seen["argv"][4], "local/qwen3.5-4b-abl")
            self.assertEqual(seen["env"]["COS_KEEP_PROFILE"], "1")
            with mock.patch.object(cos_run.subprocess, "run", lambda *a, **k: types.SimpleNamespace(stdout="", stderr="fail", returncode=1)):
                passes, total, err = cos_run.persona_quick("qwen3.5-4b-abl")
                self.assertEqual((passes, total), (None, 0)); self.assertIn("fail", err)

    def test_system_prompt_dumps_cos_prompt_and_removes_the_temp_file(self):
        seen = {}
        def ask(prompt, env=None, timeout=0):
            seen.update({"prompt": prompt, "timeout": timeout, "path": env["COS_TRAIN_DUMP_PROMPT"]})
            with open(env["COS_TRAIN_DUMP_PROMPT"], "w") as f: f.write("SYSTEM PROMPT")
            return "Hello."
        with mock.patch.object(cos_run, "ask", ask):
            self.assertEqual(cos_run.system_prompt(timeout=9), "SYSTEM PROMPT")
        self.assertEqual((seen["prompt"], seen["timeout"]), ("Hello.", 9))
        self.assertFalse(os.path.exists(seen["path"]))
        with mock.patch.object(cos_run, "ask", lambda *a, **k: ""):
            self.assertEqual(cos_run.system_prompt(), "")


if __name__ == "__main__":
    unittest.main()

    def test_a_question_is_written_whole_with_the_turn_before_it(self):
        record = {"prompt": "Answer that again, fixing this.", "context": [{"role": "user", "content": "Current at 5 V over 1 kOhm?"},
                                                                          {"role": "assistant", "content": "5."}]}
        whole = cos_run.standalone(record)
        self.assertIn("I asked:\nCurrent at 5 V over 1 kOhm?", whole)              # a fresh COS session sees what it refers to
        self.assertIn("You answered:\n5.", whole)
        self.assertTrue(whole.endswith(cos_run.NOW_MARK + "Answer that again, fixing this."))
        self.assertEqual(cos_run.standalone({"prompt": "q", "context": []}), "q")   # no earlier turn: the question alone
