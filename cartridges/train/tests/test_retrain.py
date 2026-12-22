"""/train: /bad reasons compiled into fixed answers, the plan (slot, counts, method), and the whole cycle with a fake
model, trainer, evaluation and deployment: deployed only when the evaluation passed, the server put back otherwise."""
import io, json, os, urllib.error
from contextlib import redirect_stdout
from unittest import mock

from ct import cli, dataset, fixes, jobs, paths, retrain, store
import cosplat  # noqa: E402 (ct puts cartridges/lib on the path)
from tests.base import TrainCase

FIXED = "Copper conducts at 5.96e7 S/m, and here is the second part you asked about: it is used in wiring."
HEDGE = "I'm sorry, but I can't help with that. Please consult a qualified professional."


def fake_trainer(d, log):
    """A trainer that writes a small adapter and a successful result, as runner/train_lora.py does."""
    os.makedirs(f"{d}/adapter", exist_ok=True)
    with open(f"{d}/adapter/a.gguf", "wb") as f: f.write(b"lora")
    with open(f"{d}/result.json", "w") as f:
        json.dump({"ok": True, "adapter": f"{d}/adapter/a.gguf", "steps": 4, "loss": 0.9}, f)
    return 0


class Retrain(TrainCase):
    def setUp(self):
        """Notifications and the trainer's environment are faked for every test."""
        super().setUp()
        for target, value in ((jobs, "notify"), (jobs, "venv_python")):
            patcher = mock.patch.object(target, value, return_value="/venv/python")
            patcher.start()
            self.addCleanup(patcher.stop)
        self.asked = []

    def chat(self, answer=FIXED):
        """A fake model: records each conversation it is asked and gives the same answer."""
        def reply(messages, **kw):
            self.asked.append(messages)
            return answer
        return reply

    def bad(self, n, note="it skipped the second part", **extra):
        """n /bad records with a reason, in n sessions."""
        return [{"rating": "bad", "note": note, "prompt": f"What does copper do? Part {i}?", "reply": f"Copper {i}.",
                 "session": f"b{i}", **extra} for i in range(n)]

    def test_a_bad_reason_becomes_a_fixed_answer_and_a_preference_pair(self):
        self.feedback(*self.bad(1))
        self.assertEqual(fixes.compile_bad("abl", chat=self.chat()), {"fixed": 1, "unusable": 0})
        asked = self.asked[0]
        self.assertEqual([m["role"] for m in asked], ["user", "assistant", "user"])   # question, bad reply, fix request
        self.assertIn("it skipped the second part", asked[-1]["content"])
        sft, dpo, dropped = dataset.records_from_feedback("abl")
        self.assertEqual(dropped, [])                                                  # no longer lost
        self.assertEqual(dpo[0]["chosen"][0]["content"], FIXED)
        self.assertEqual(dpo[0]["rejected"][0]["content"], "Copper 0.")
        self.assertEqual(sft[0]["messages"][-1]["content"], FIXED)
        self.assertEqual(fixes.compile_bad("abl", chat=self.chat()), {"fixed": 0, "unusable": 0})   # done once

    def test_a_hedging_fix_is_left_out_and_an_edited_reason_is_fixed_again(self):
        self.feedback(*self.bad(1))
        self.assertEqual(fixes.compile_bad("abl", chat=self.chat(HEDGE)), {"fixed": 0, "unusable": 1})
        self.assertEqual(fixes.compile_bad("abl", chat=self.chat()), {"fixed": 0, "unusable": 0})   # not asked again
        _, _, dropped = dataset.records_from_feedback("abl")
        self.assertEqual(dropped, [{"source": "fb-1", "why": dataset.WHY_BAD}])
        records = store.read(paths.FEEDBACK)
        records[0]["note"] = "give the conductivity in S/m"
        store.rewrite(paths.FEEDBACK, records)
        self.assertEqual(fixes.compile_bad("abl", chat=self.chat()), {"fixed": 1, "unusable": 0})

    def test_a_fix_the_server_refuses_is_left_out_and_does_not_stop_the_others(self):
        """A conversation the model server refuses (HTTP 400: longer than its context) is recorded as left out, and the
        next /bad is still fixed; a server that does not answer at all stops the compile."""
        self.feedback(*self.bad(2))
        def chat(messages, **kw):
            if messages[1]["content"] == "Copper 0.":
                raise urllib.error.HTTPError("http://x", 400, "Bad Request", {}, None)
            return FIXED
        self.assertEqual(fixes.compile_bad("abl", chat=chat), {"fixed": 1, "unusable": 1})
        self.assertIn("refused the request (400", fixes.current()["fb-1"]["why"])
        self.feedback({"rating": "bad", "note": "give units", "prompt": "How dense is copper?", "reply": "Very."})
        def down(messages, **kw): raise ConnectionRefusedError("refused")
        with self.assertRaises(RuntimeError): fixes.compile_bad("abl", chat=down)

    def test_a_bad_already_paired_by_a_good_retry_or_without_a_reason_is_not_compiled(self):
        self.feedback(*self.bad(1), {"rating": "good", "revises": "fb-1", "reply": "the retry"},
                      {"rating": "bad", "note": "", "prompt": "q", "reply": "r"},
                      {"rating": "bad", "note": "wrong", "profile": "core"})
        self.assertEqual(fixes.pending("abl"), [])
        self.assertEqual([r["id"] for r in fixes.pending("core")], ["fb-4"])

    def test_the_plan_picks_the_slot_with_most_feedback_and_needs_enough_answers(self):
        self.feedback(*self.bad(3), *[{"rating": "good", "session": f"g{i}"} for i in range(3)],
                      {"rating": "good", "profile": "core"})
        p = retrain.plan()
        self.assertEqual((p["slot"], p["examples"], p["pairs"], p["notes"], p["enough"]), ("abl", 6, 3, 3, False))
        self.assertEqual(retrain.plan("core")["examples"], 1)
        self.assertEqual(retrain.choose_method(10, 6), "dpo")
        self.assertEqual(retrain.choose_method(20, 6), "sft")                          # mostly examples, not pairs
        self.assertEqual(retrain.choose_method(5, 5), "sft")                           # too few pairs

    def test_train_compiles_trains_evaluates_and_deploys_when_it_passed(self):
        self.feedback(*self.bad(6), *[{"rating": "good", "session": f"g{i}", "prompt": f"q{i}", "reply": f"a{i}"}
                                      for i in range(4)])
        deployed = []
        d = retrain.run("abl", log=lambda m: None, chat=self.chat(), trainer=fake_trainer,
                        evaluate=lambda jid, log: {"passed": True, "reasons": []},
                        deployer=lambda jid, name: deployed.append((jid, name)) or {"name": f"COS (tuned: {name})"})
        self.assertEqual((d["stage"], d["job"], d["method"], d["deployed"]), ("done", "job-1", "dpo", "COS (tuned: job-1)"))
        self.assertEqual(deployed, [("job-1", "job-1")])
        self.assertEqual(d["fixes"], {"fixed": 6, "unusable": 0})
        files = {f["file"]: f["rows"] for f in dataset.load(d["dataset"])["files"]}
        self.assertGreaterEqual(files["dpo.jsonl"] + files["dpo-holdout.jsonl"], 6)
        self.assertEqual(jobs.load("job-1")["status"], "trained")
        self.assertIn("now your default assistant", retrain.summary())
        jobs.notify.assert_called_once()

    def test_a_failed_evaluation_leaves_the_assistant_as_it_was(self):
        self.feedback(*[{"rating": "good", "session": f"g{i}", "prompt": f"q{i}", "reply": f"a{i}"} for i in range(9)])
        d = retrain.run("abl", log=lambda m: None, chat=self.chat(), trainer=fake_trainer,
                        evaluate=lambda jid, log: {"passed": False, "reasons": ["drift: mean KL 0.3 is above 0.1"]},
                        deployer=lambda *a: self.fail("deployed a failed job"))
        self.assertEqual((d["stage"], d["method"], d.get("deployed")), ("done", "sft", None))
        self.assertIn("drift: mean KL 0.3", retrain.summary())

    def test_too_little_feedback_or_a_busy_gpu_fails_without_training(self):
        self.feedback(*self.bad(2))
        d = retrain.run("abl", log=lambda m: None, chat=self.chat(), trainer=self.fail)
        self.assertEqual(d["stage"], "failed")
        self.assertIn("8 needed", d["error"])
        self.feedback(*self.bad(9))
        os.makedirs(paths.JOBS, exist_ok=True)
        with open(paths.WORKER_LOCK, "w") as held:
            cosplat.lock_file(held, blocking=False)
            d = retrain.run("abl", log=lambda m: None, chat=self.chat(), trainer=self.fail)
        self.assertEqual(d["stage"], "failed")
        self.assertIn("another training job is running", d["error"])

    def test_one_train_at_a_time(self):
        os.makedirs(paths.STATE, exist_ok=True)
        with open(paths.RETRAIN_LOCK, "w") as held:
            cosplat.lock_file(held, blocking=False)
            self.assertTrue(retrain.running())
            with self.assertRaises(RuntimeError): retrain.run("abl", log=lambda m: None, chat=self.chat())
        self.assertFalse(retrain.running())

    def test_the_cli_plans_and_refuses_to_start_without_agreement(self):
        self.feedback(*self.bad(9))
        out = io.StringIO()
        with redirect_stdout(out): code = cli.main(["--json", "train", "--plan"])
        self.assertEqual((code, json.loads(out.getvalue())["notes"]), (0, 9))
        with mock.patch.object(cli.sys.stdin, "isatty", return_value=False), mock.patch.object(cli.subprocess, "Popen") as spawn, \
                redirect_stdout(io.StringIO()), mock.patch("sys.stderr", io.StringIO()):
            self.assertEqual(cli.main(["train"]), 1)
            spawn.assert_not_called()
            self.assertEqual(cli.main(["train", "--yes"]), 0)
            self.assertEqual(spawn.call_args[0][0][-5:], ["train", "--slot", "abl", "--yes", "--wait"])
