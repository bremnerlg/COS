"""cos-train CLI: JSON output, exit codes, confirmations, the end-to-end local job flow and rules/dataset commands."""
import io, json, os, sys
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

from ct import cli, jobs, paths, rules
from tests.base import TrainCase


class Cli(TrainCase):
    def call(self, argv):
        """Run the CLI, returning (exit code, stdout, stderr)."""
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = cli.main(argv)
        return code, out.getvalue(), err.getvalue()

    def fake_trainer_python(self):
        """A fake trainer, run by this Python as the venv's: it turns a job folder into a trained adapter and
        result.json."""
        runner = os.path.join(self.tmp, "fake_train_lora.py")
        with open(runner, "w") as f:
            f.write("""import json, os, sys
d = sys.argv[1]
os.makedirs(os.path.join(d, "adapter"), exist_ok=True)
adapter = os.path.join(d, "adapter", "a.gguf")
open(adapter, "wb").write(b"GGUF0123456789")
json.dump({"ok": True, "adapter": adapter, "steps": 2, "seconds_per_step": 0.5, "peak_vram_mib": 120, "loss": 0.25,
           "max_seq_length": 256}, open(os.path.join(d, "result.json"), "w"))
""")
        for name, value in (("RUNNER", runner), ("venv_python", lambda: sys.executable)):
            patch = mock.patch.object(jobs, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def test_json_and_text_commands_cover_rules_datasets_jobs_and_status(self):
        self.feedback({"id": "fb-1", "rating": "better", "prompt": "q", "reply": "old", "correction": "new", "session": "s"})
        code, out, _ = self.call(["--json", "rules", "propose", "Use SI units.", "--must", "\\bV\\b", "--prompt", "q"])
        self.assertEqual(code, 0); self.assertEqual(json.loads(out)["id"], "rule-1")
        code, out, _ = self.call(["--json", "rules", "activate", "rule-1", "--force"])
        self.assertEqual((code, json.loads(out)["status"]), (0, "active"))
        code, out, _ = self.call(["rules", "list"])
        self.assertIn("rule-1", out); self.assertIn("active", out)
        code, out, _ = self.call(["rules", "note"])
        self.assertEqual((code, out), (0, "Rules the user asked for. Follow every one in each answer:\n- Use SI units."))
        code, out, _ = self.call(["--json", "dataset", "build", "--slot", "abl"])
        self.assertEqual((code, json.loads(out)["id"]), (0, "ds-1"))
        code, out, _ = self.call(["--json", "dataset", "show", "ds-1"])
        self.assertEqual(json.loads(out)["slot"], "abl")
        code, out, _ = self.call(["dataset", "list"])
        self.assertEqual((code, out.strip()), (0, "ds-1"))
        code, out, _ = self.call(["--json", "job", "create", "--slot", "abl", "--method", "dpo", "--dataset", "ds-1"])
        self.assertEqual((code, json.loads(out)["id"]), (0, "job-1"))
        self.fake_trainer_python()
        with mock.patch.object(jobs, "notify"):
            code, out, _ = self.call(["--json", "job", "run", "job-1", "--yes", "--wait"])
        self.assertEqual(code, 0)
        done = json.loads(out)
        self.assertEqual((done["status"], done["metrics"]["max_seq_length"]), ("trained", 256))
        code, out, _ = self.call(["--json", "job", "show", "job-1"])
        self.assertEqual(json.loads(out)["status"], "trained")
        code, out, _ = self.call(["job", "list"])
        self.assertIn("job-1", out)
        code, out, _ = self.call(["status"])
        self.assertEqual(code, 0); self.assertIn("feedback records: 1", out)
        code, out, _ = self.call(["--json", "status"])
        status = json.loads(out)
        self.assertEqual((status["rules_active"], status["jobs"]["trained"]), (1, 1))
        code, out, _ = self.call(["--json", "rules", "retire", "rule-1"])
        self.assertEqual(json.loads(out)["status"], "retired")

    def test_errors_are_json_with_exit_one_and_unconfirmed_stopping_refuses(self):
        code, out, err = self.call(["--json", "job", "show", "job-9"])
        self.assertEqual(code, 1); self.assertEqual(json.loads(out), {"error": "no job job-9"})
        with self.assertRaises(SystemExit) as bad:                     # argparse choices
            self.call(["--json", "dataset", "build", "--slot", "nope"])
        self.assertEqual(bad.exception.code, 2)
        code, out, err = self.call(["rules", "propose", "   "])
        self.assertEqual(code, 1); self.assertIn("a rule needs its text", err)
        self.feedback({"id": "fb-1", "rating": "better", "prompt": "q", "reply": "old", "correction": "new", "session": "s"})
        self.call(["--json", "dataset", "build", "--slot", "abl"])
        self.call(["--json", "job", "create", "--slot", "abl", "--method", "dpo", "--dataset", "ds-1"])
        with mock.patch.object(jobs, "notify"):
            code, out, err = self.call(["job", "run", "job-1"])
        self.assertEqual(code, 1); self.assertIn("Pass --yes to agree", err)
        self.assertEqual(jobs.load("job-1")["status"], "created")
        code, out, err = self.call(["eval", "job-1"])
        self.assertEqual(code, 1); self.assertIn("Pass --yes to agree", err)
        code, out, err = self.call(["deploy", "job-1", "--name", "x"])
        self.assertEqual(code, 1); self.assertIn("Pass --yes to agree", err)
        code, out, err = self.call(["--json", "deploy", "job-1", "--name", "x", "--yes"])
        self.assertEqual(code, 1); self.assertIn("has not been trained", json.loads(out)["error"])
        code, out, err = self.call(["rollback"])
        self.assertEqual(code, 1); self.assertIn("Pass --yes to agree", err)
        code, out, err = self.call(["--json", "rollback", "--yes"])
        self.assertEqual(code, 1); self.assertIn("nothing is deployed", json.loads(out)["error"])

    def test_rule_test_fail_exit_one_and_activation_requires_a_pass(self):
        self.call(["--json", "rules", "propose", "Say volts.", "--must", "volts", "--prompt", "q"])
        def fake_test(rid, quick_eval=True):
            return {"rule": rid, "event": "tested", "passed": False, "score": 0.0,
                    "detail": {"prompts": [{"prompt": "q", "pass": False, "why": "missing /volts/"}]}, "time": "t"}
        with mock.patch.object(rules, "test", fake_test):
            code, out, _ = self.call(["rules", "test", "rule-1"])
        self.assertEqual(code, 1); self.assertIn("rule-1: FAILED", out)
        def fit_failed(rid, quick_eval=True):                              # its prompts pass, small talk does not
            return {"rule": rid, "event": "tested", "passed": False, "score": 1.0,
                    "detail": {"prompts": [{"prompt": "q", "pass": True, "why": "regex check"}],
                               "fit": [{"prompt": "thanks", "answer": "Gratitude: T = e^-r.", "intrudes": True},
                                       {"prompt": "Good night.", "answer": "Good night.", "intrudes": False}]}, "time": "t"}
        with mock.patch.object(rules, "test", fit_failed):
            code, out, _ = self.call(["rules", "test", "rule-1"])
        self.assertEqual(code, 1)
        self.assertIn("FAIL  small talk: thanks  ->  Gratitude: T = e^-r.", out)
        self.assertIn("PASS  small talk: Good night.\n", out)
        code, out, err = self.call(["rules", "activate", "rule-1"])
        self.assertEqual(code, 1); self.assertIn("has not passed a test yet", err)
        code, out, _ = self.call(["rules", "activate", "rule-1", "--force"])
        self.assertEqual(code, 0)

    def test_status_counts_feedback_without_examples_and_a_declined_colab_bundle_makes_no_job(self):
        self.feedback({"id": "fb-1", "rating": "bad", "note": "skipped a question", "prompt": "Who? How?", "reply": "Tesla."})
        code, out, _ = self.call(["--json", "status"])
        self.assertEqual(json.loads(out)["waiting"], 1)
        code, out, _ = self.call(["status"])
        self.assertIn("feedback records: 1 (1 questions rated with your words have no examples yet)", out)
        with self.assertRaises(SystemExit): self.call(["rules", "from-feedback"])   # no such command: rules come from /pref
        self.feedback(*[{"id": f"fb-{i + 2}", "rating": "better", "prompt": f"q{i}", "reply": "A detailed answer. " * 30,
                         "correction": f"Short {i}.", "session": "one"} for i in range(6)])
        code, out, _ = self.call(["dataset", "build", "--slot", "abl"])
        self.assertIn("warning: no holdout", out); self.assertNotIn("length bias", out)
        code, out, err = self.call(["job", "create", "--slot", "abl", "--method", "sft", "--dataset", "ds-1", "--target", "colab"])
        self.assertEqual(code, 1); self.assertIn("No job created", out)
        self.assertEqual(jobs.all_jobs(), [])

    def test_the_next_step_is_named_where_the_person_is(self):
        with mock.patch.dict(os.environ, {"COS_TRAIN_IN_COS": ""}):
            code, out, _ = self.call(["rules", "propose", "Use SI units."])
            self.assertIn("Next: cos-train rules test rule-1", out)              # in a terminal
            code, out, _ = self.call(["--in-cos", "rules", "propose", "Use metres."])
            self.assertIn("Next: /pref test rule-2", out)                        # inside COS: /pref tests it
            self.assertEqual(os.environ["COS_TRAIN_IN_COS"], "1")                # and the worker it starts inherits it
            code, out, _ = self.call(["--in-cos", "--json", "rules", "activate", "rule-2"])
            self.assertEqual(code, 1); self.assertIn("/pref test rule-2", json.loads(out)["error"])
            code, out, _ = self.call(["--in-cos", "--json", "deploy", "job-9", "--name", "x", "--yes"])
            self.assertIn("no job job-9", json.loads(out)["error"])
            os.environ["COS_TRAIN_IN_COS"] = ""
            from ct import hints
            self.assertEqual(hints.cmd("eval", "job-2"), "cos-train eval job-2")
            os.environ["COS_TRAIN_IN_COS"] = "1"
            self.assertEqual(hints.cmd("eval", "job-2"), "cos-train eval job-2")    # no /train form: the terminal's
            self.assertEqual(hints.cmd("rollback"), "/train undo")

    def test_review_run_and_cancel_commands(self):
        code, out, _ = self.call(["--json", "review", "next", "--slot", "abl"])
        self.assertEqual((code, json.loads(out)), (0, {"proposal": None, "text": "", "blocks": [], "waiting": 0}))
        code, out, _ = self.call(["--json", "review", "approve", "pr-1"])
        self.assertEqual(code, 1); self.assertIn("pr-1 is not waiting for review", json.loads(out)["error"])
        self.feedback({"rating": "good"})
        code, out, _ = self.call(["--json", "run", "plan", "--slot", "abl"])
        plan = json.loads(out)
        self.assertEqual((code, plan["will_train"], plan["examples"], plan["running"]), (0, False, 1, ""))
        with mock.patch("sys.stdin.isatty", return_value=False):
            code, _, err = self.call(["run", "start", "--slot", "abl"])  # not agreed: nothing starts
        self.assertEqual(code, 1); self.assertIn("Pass --yes", err)
        self.assertFalse(os.path.exists(paths.RUNS))
        code, out, _ = self.call(["run", "status"])
        self.assertIn("No run yet: cos-train run start", out)
        code, out, _ = self.call(["--in-cos", "--json", "cancel"])
        self.assertEqual(code, 1); self.assertIn("/train run starts one", json.loads(out)["error"])
        code, out, _ = self.call(["--json", "run", "deploy", "--yes"])
        self.assertEqual(code, 1); self.assertIn("no run has an adapter", json.loads(out)["error"])


if __name__ == "__main__":
    unittest.main()
