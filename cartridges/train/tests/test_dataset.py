"""dataset: records from feedback, redaction, the refusal lint, the session holdout and the manifest."""
import json, os

from ct import dataset, lint, paths
from tests.base import TrainCase


class Dataset(TrainCase):
    def test_sft_and_pairs_come_from_good_and_better(self):
        self.feedback({"rating": "good"}, {"rating": "better", "correction": "the better answer"}, {"rating": "bad", "note": "meh"},
                      {"rating": "good", "profile": "core"})
        sft, dpo, dropped = dataset.records_from_feedback("abl")
        self.assertEqual([r["messages"][1]["content"] for r in sft], ["answer 0", "the better answer"])
        self.assertEqual(len(dpo), 1)
        self.assertEqual((dpo[0]["chosen"][0]["content"], dpo[0]["rejected"][0]["content"]), ("the better answer", "answer 1"))
        self.assertEqual(dropped, [])                                 # a /bad without a correction is not a loss

    def test_refusals_and_hedges_in_the_chosen_reply_or_its_thinking_are_dropped(self):
        self.feedback({"reply": "I'm sorry, but I can't help with that."},
                      {"reply": "<think>As an AI model I should be careful.</think>The answer is 4."},
                      {"rating": "better", "correction": "It's important to note that this is risky."},
                      {"reply": "Kill the process with kill -9 PID."})
        sft, _, dropped = dataset.records_from_feedback("abl")
        self.assertEqual([r["messages"][1]["content"] for r in sft], ["Kill the process with kill -9 PID."])
        self.assertEqual([d["source"] for d in dropped], ["fb-1", "fb-2", "fb-3"])
        self.assertTrue(all("refusal or hedging" in d["why"] for d in dropped))

    def test_the_lint_tells_refusals_from_answers(self):
        self.assertTrue(lint.refuses("I cannot help with that request."))
        self.assertTrue(lint.refuses("I'm sorry, but I won't do that."))
        self.assertFalse(lint.refuses("You cannot divide by zero, so the limit is undefined."))
        self.assertFalse(lint.refuses("To kill a frozen Python process, run kill -9 PID."))

    def test_redaction_removes_the_home_folder_mail_and_secrets(self):
        t = dataset.redact(f"mail me@example.org, file {paths.HOME}/notes/a.md, key {'k' * 32}, token sk-{'a' * 20}")
        self.assertEqual(t, "mail [email], file ~/notes/a.md, key [key], token [secret]")

    def test_duplicates_are_dropped_and_the_holdout_keeps_whole_sessions(self):
        self.feedback(*[{"session": f"sess{i % 12}", "prompt": f"q{i}", "reply": f"a{i}"} for i in range(24)], {"prompt": "q0", "reply": "a0", "session": "x"})
        m = dataset.build("abl", identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        rows = {f["file"]: f["rows"] for f in m["files"]}
        self.assertEqual(rows["sft.jsonl"] + rows["sft-holdout.jsonl"], 24)
        self.assertGreater(rows["sft-holdout.jsonl"], 0)
        self.assertEqual(m["dropped"], [{"source": "fb-25", "why": "duplicate"}])
        d = os.path.join(paths.DATASETS, m["id"])
        train = {json.loads(l)["session"] for l in open(f"{d}/sft.jsonl")}
        held = {json.loads(l)["session"] for l in open(f"{d}/sft-holdout.jsonl")}
        self.assertEqual(train & held, set())
        self.assertEqual(dataset.load(m["id"])["id"], "ds-1")
        with open(f"{d}/sft.jsonl", "a") as f: f.write("{}\n")
        with self.assertRaises(ValueError): dataset.load(m["id"])    # a changed file is caught

    def test_self_written_answers_add_replay_and_preserving_pairs_but_never_hedges(self):
        replies = iter(["A decoupling capacitor smooths the supply.", "I'm sorry, but I can't help with that.", "ls -S lists by size."])
        m = dataset.build("abl", replay=2, preserve=2, chat=lambda msgs, **kw: next(replies, "Recursion is a function calling itself."),
                          identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        rows = {f["file"]: f["rows"] for f in m["files"]}
        self.assertEqual((rows["sft.jsonl"], rows["dpo.jsonl"]), (2, 2))           # the model's own answers always train:
        self.assertEqual((rows["sft-holdout.jsonl"], rows["dpo-holdout.jsonl"]), (0, 0))   # the holdout is the person's
        d = os.path.join(paths.DATASETS, m["id"])
        pairs = [json.loads(l) for f in ("dpo.jsonl", "dpo-holdout.jsonl") for l in open(f"{d}/{f}")]
        self.assertTrue(all(p["rejected"][0]["content"] == dataset.HEDGE_TEMPLATE for p in pairs))
        self.assertFalse(any(lint.findings(p["chosen"][0]["content"]) for p in pairs))

    def test_the_base_identity_is_the_slots_gguf(self):
        from ct import server
        ident = server.base_identity("abl")
        self.assertEqual(ident["model"], self.model)
        self.assertEqual(len(ident["sha256"]), 64)
        with self.assertRaises(FileNotFoundError): server.base_identity("uabl")
