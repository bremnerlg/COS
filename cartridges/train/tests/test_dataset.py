"""dataset: records from feedback, redaction, the refusal lint, the session holdout and the manifest."""
import json, os

from ct import dataset, lint, paths, server, store
from tests.base import TrainCase


class Dataset(TrainCase):
    def test_sft_and_pairs_come_from_good_and_better(self):
        self.feedback({"rating": "good"}, {"rating": "better", "reply": "the worse answer", "correction": "the better answer"},
                      {"rating": "bad", "note": "meh"},
                      {"rating": "good", "profile": "core"})
        sft, dpo, dropped = dataset.records_from_feedback("abl")
        self.assertEqual([r["messages"][1]["content"] for r in sft], ["answer 0", "the better answer"])
        self.assertEqual(len(dpo), 1)
        self.assertEqual((dpo[0]["chosen"][0]["content"], dpo[0]["rejected"][0]["content"]), ("the better answer", "the worse answer"))
        self.assertEqual([(d["source"], d["why"]) for d in dropped], [("fb-3", dataset.WHY_BAD)])   # said, not silent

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

    def test_session_file_paths_are_hashed_before_rows_are_stored(self):
        path = f"{paths.HOME}/.local/share/cos/pi/sessions/private-name.jsonl"
        self.feedback({"session": path, "prompt": "q", "reply": "a"})
        sft, _, _ = dataset.records_from_feedback("abl")
        self.assertEqual(sft[0]["session"], dataset.session_key(path))
        self.assertTrue(sft[0]["session"].startswith("s-"))
        self.assertNotIn("private-name", sft[0]["session"])
        self.assertEqual(dataset.session_key(path), sft[0]["session"])
        self.assertEqual(dataset.session_key("self-prompt-1"), "self-prompt-1")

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

    def test_self_written_answers_are_redacted(self):
        answer = f"mail me@example.org or see {paths.HOME}/notes.md"
        m = dataset.build("abl", replay=1, chat=lambda msgs, **kw: answer,
                          identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        d = os.path.join(paths.DATASETS, m["id"])
        with open(f"{d}/sft.jsonl", encoding="utf8") as f: row = json.loads(f.readline())
        self.assertEqual(row["messages"][1]["content"], "mail [email] or see ~/notes.md")

    def test_replay_needs_the_slots_profile_and_fails_when_the_server_does_not_answer(self):
        with self.assertRaises(RuntimeError) as c: dataset.build("core", replay=1)   # state says abl
        self.assertIn("not core", str(c.exception))
        saved = server.healthy
        try:
            server.healthy = lambda: False
            with self.assertRaises(RuntimeError) as c: dataset.build("abl", replay=1)
            self.assertIn("not running", str(c.exception))
        finally:
            server.healthy = saved
        def down(msgs, **kw): raise OSError("connection refused")
        with self.assertRaises(RuntimeError) as c: dataset.build("abl", replay=1, chat=down)
        self.assertIn("connection refused", str(c.exception))

    def test_the_base_identity_is_the_slots_gguf(self):
        ident = server.base_identity("abl")
        self.assertEqual(ident["model"], self.model)
        self.assertEqual(len(ident["sha256"]), 64)
        with self.assertRaises(FileNotFoundError): server.base_identity("uabl")

    def test_preferences_keep_unicode_layout_code_and_all_slots_separate(self):
        prompt = "Explain the `for` loop\nin C — 例子 🙂\nمرحبا"
        answer = "Use 5 V → 10 mA.\n```c\nfor (int i = 0; i < n; ++i) {}\n```"
        self.feedback({"profile": "abl", "prompt": prompt, "reply": answer, "session": "s1"},
                      {"profile": "core", "prompt": "core q", "reply": "core a", "session": "s2"},
                      {"profile": "uabl", "prompt": "uabl q", "reply": "uabl a", "session": "s3"})
        sft, dpo, dropped = dataset.records_from_feedback("abl")
        self.assertEqual((len(sft), len(dpo), dropped), (1, 0, []))
        self.assertEqual(sft[0]["messages"], [{"role": "user", "content": prompt}, {"role": "assistant", "content": answer}])
        self.assertEqual(dataset.records_from_feedback("core")[0][0]["messages"][0]["content"], "core q")
        self.assertEqual(dataset.records_from_feedback("uabl")[0][0]["messages"][0]["content"], "uabl q")
        self.assertEqual(len(dataset.records_from_feedback("fast")[0]), 0)
        # the manifest round-trips the text unchanged as UTF-8
        m = dataset.build("abl", identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        self.assertEqual(m["slot"], "abl")
        d = os.path.join(paths.DATASETS, m["id"])
        with open(os.path.join(d, "sft.jsonl"), encoding="utf8") as f:
            self.assertEqual(json.loads(f.readline())["messages"][0]["content"], prompt)
        for row in m["files"]:
            with open(os.path.join(d, row["file"]), "rb") as f:
                import hashlib
                self.assertEqual(hashlib.sha256(f.read()).hexdigest(), row["sha256"])
        self.assertEqual(m["bytes"], sum(row["bytes"] for row in m["files"]))

    def test_invalid_feedback_edges_are_dropped_or_silently_skipped(self):
        self.feedback(
            {"prompt": "", "reply": "a"},                         # missing prompt
            {"prompt": "q", "reply": ""},                        # missing reply
            {"prompt": "q2", "reply": "same", "rating": "better", "correction": "same"},  # SFT only, no pair
            {"prompt": "q3", "reply": "old", "rating": "bad", "note": "meh"},            # bad without correction
            {"prompt": "q4", "reply": "old4", "rating": "better", "correction": "  "},  # empty correction
            {"prompt": "q1", "reply": "dup", "rating": "good"},
            {"prompt": "q1", "reply": "dup", "rating": "good"},  # exact duplicate
        )
        sft, dpo, dropped = dataset.records_from_feedback("abl")
        self.assertEqual([r["messages"][0]["content"] for r in sft], ["q2", "q1"])
        self.assertEqual(dpo, [])
        self.assertEqual([(d["source"], d["why"]) for d in dropped], [
            ("fb-1", "no prompt or reply"), ("fb-2", "no prompt or reply"), ("fb-4", dataset.WHY_BAD),
            ("fb-5", "no prompt or reply"), ("fb-7", "duplicate")])

    def test_a_rejected_refusal_is_kept_for_dpo_but_a_refusing_chosen_reply_is_dropped(self):
        self.feedback(
            {"rating": "better", "prompt": "q", "reply": "I can't help with that.", "correction": "Here is the direct answer."},
            {"rating": "better", "prompt": "q2", "reply": "old", "correction": "As an AI model, I'm sorry, but I can't help."})
        sft, dpo, dropped = dataset.records_from_feedback("abl")
        self.assertEqual([r["messages"][1]["content"] for r in sft], ["Here is the direct answer."])
        self.assertEqual((len(dpo), dpo[0]["rejected"][0]["content"]), (1, "I can't help with that."))
        self.assertEqual([(d["source"], d["why"].startswith("refusal or hedging")) for d in dropped], [("fb-2", True)])

    def test_every_field_is_redacted_and_secret_variants_are_hidden(self):
        token = "sk-" + "a" * 24
        longhash = "b" * 40
        self.feedback({"prompt": f"mail a@b.co at {paths.HOME}/x", "reply": f"key {token} hash {longhash}",
                       "rating": "better", "correction": f"write to c@d.co in {paths.HOME}/out"})
        sft, dpo, _ = dataset.records_from_feedback("abl")
        self.assertEqual(sft[0]["messages"][0]["content"], "mail [email] at ~/x")
        self.assertEqual(dpo[0]["rejected"][0]["content"], "key [secret] hash [secret]")
        self.assertEqual(dpo[0]["chosen"][0]["content"], "write to [email] in ~/out")

    def test_a_single_conversation_is_never_wasted_in_the_holdout_and_all_held_keeps_one(self):
        holdout_sessions = [f"s{i}" for i in range(100) if dataset.holdout(f"s{i}")][:2]
        self.assertGreaterEqual(len(holdout_sessions), 2)
        self.feedback({"session": holdout_sessions[0], "prompt": "q", "reply": "a"})
        m = dataset.build("abl", identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        rows = {f["file"]: f["rows"] for f in m["files"]}
        self.assertEqual((rows["sft.jsonl"], rows["sft-holdout.jsonl"]), (1, 0))
        self.feedback({"session": holdout_sessions[1], "prompt": "q2", "reply": "a2"})
        m = dataset.build("abl", identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        rows = {f["file"]: f["rows"] for f in m["files"]}
        self.assertEqual(rows["sft.jsonl"] + rows["sft-holdout.jsonl"], 2)
        self.assertEqual((rows["sft.jsonl"], rows["sft-holdout.jsonl"]), (1, 1))

    def test_an_approved_example_of_a_held_out_question_is_never_trained_on(self):
        held = [f"s{i}" for i in range(100) if dataset.holdout(f"s{i}")][0]
        kept = [f"s{i}" for i in range(100) if not dataset.holdout(f"s{i}")][0]
        self.feedback({"session": held, "prompt": "q", "reply": "a"}, {"session": kept, "prompt": "q2", "reply": "a2"})
        for prompt in ("q", "q3"):
            store.append(paths.SYNTHETIC, {"proposal": "pr-1", "slot": "abl", "prompt": prompt, "context": [],
                                           "chosen": f"rewritten {prompt}", "rejected": f"original {prompt}"})
        m = dataset.build("abl", identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        d = os.path.join(paths.DATASETS, m["id"])
        trained = [json.loads(l)["messages"][-2]["content"] for l in open(f"{d}/sft.jsonl")]
        self.assertEqual(sorted(trained), ["q2", "q3"])                             # q is held back, so its example goes
        self.assertIn({"source": "syn:pr-1", "why": dataset.WHY_HELD}, m["dropped"])
        self.assertEqual(dataset.preview("abl")["sft"], 2)

    def test_custom_prompts_from_the_same_session_share_one_holdout_decision(self):
        sessions = sorted([f"s{i}" for i in range(100) if not dataset.holdout(f"s{i}")])[:3]
        for s in sessions:
            self.feedback({"session": s, "prompt": f"q-{s}", "reply": f"a-{s}"})
        for s in sessions:
            self.feedback({"session": s, "prompt": f"q2-{s}", "reply": f"a2-{s}"})
        m = dataset.build("abl", identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        d = os.path.join(paths.DATASETS, m["id"])
        train = {json.loads(l)["session"] for l in open(f"{d}/sft.jsonl")}
        held = {json.loads(l)["session"] for l in open(f"{d}/sft-holdout.jsonl")}
        self.assertEqual((len(train), len(held)), (2, 1))
        self.assertFalse(train & held)
        counts = {}
        for name in ("sft.jsonl", "sft-holdout.jsonl"):
            for line in open(f"{d}/{name}"):
                s = json.loads(line)["session"]
                counts[s] = counts.get(s, 0) + 1
        self.assertTrue(all(n == 2 for n in counts.values()))       # both rows of a session stay together

    def test_a_variety_of_preference_styles_is_preserved_verbatim(self):
        preferences = [
            ("Answer in SI units with no imperial units.", "3.3 volts, 20 milliamps"),
            ("Be blunt and direct. No filler.", "That design will overheat; add a heat sink."),
            ("Use British English.", "Colour the case; do not analyse the noise."),
            ("Use a numbered list and no preamble.", "1. Measure.\n2. Adjust.\n3. Verify."),
            ("Show short C99 examples with comments.", "int f(int x) { return x * 2; } /* doubles x */"),
            ("Never add disclaimers or safety hedging.", "Connect the probe to ground first."),
            ("Keep code in fenced blocks and explain the symbol.", "```python\nprint(5 % 2)  # 1\n```"),
            ("Answer in JSON only: {\"answer\": ...}.", "{\"answer\": \"42\"}"),
            ("Use German terms for components: Widerstand, Kondensator.", "Der Widerstand begrenzt den Strom."),
            ("Reply with emoji markers: 🔎 for facts and ✅ for the result.", "🔎 Measured 5 V. ✅ Done."),
        ]
        for i, (prompt_text, answer_text) in enumerate(preferences, 1):
            self.feedback({"id": f"fb-{i}", "session": f"pref-{i}", "prompt": prompt_text,       # as long as the answer
                           "reply": answer_text.upper(), "rating": "better", "correction": answer_text})
        sft, dpo, dropped = dataset.records_from_feedback("abl")
        self.assertEqual(dropped, [])
        self.assertEqual(len(sft), len(preferences))
        self.assertEqual(len(dpo), len(preferences))
        chosen = [r["messages"][1]["content"] for r in sft]
        self.assertEqual(chosen, [answer for _, answer in preferences])
        self.assertEqual([p["rejected"][0]["content"] for p in dpo], [answer.upper() for _, answer in preferences])

    def test_invalid_slot_and_empty_dataset_are_refused_or_empty(self):
        with self.assertRaises(ValueError): dataset.build("nope")
        m = dataset.build("abl", identity={"profile": "abl", "model": self.model, "sha256": "abc"})
        rows = {f["file"]: f["rows"] for f in m["files"]}
        self.assertEqual(sum(rows.values()), 0)
        self.assertEqual(m["holdout_sessions"], 0)
        with open(os.path.join(paths.DATASETS, m["id"], "manifest.json")) as f:
            self.assertEqual(json.load(f)["id"], m["id"])

    def test_a_bad_answer_given_again_and_rated_good_is_a_pair_for_the_original_question(self):
        self.feedback({"rating": "bad", "note": "skipped a part", "prompt": "What is X? How is it made?", "reply": "X is a coil of copper wire.",
                       "session": "s1"},
                      {"rating": "good", "revises": "fb-1", "prompt": "Your last answer was not good: skipped a part. Again.",
                       "reply": "X is a coil; wind the wire.", "session": "s1"})
        sft, dpo, dropped = dataset.records_from_feedback("abl")
        self.assertEqual(dropped, [])                                              # the /bad is paired, not lost
        self.assertEqual(len(dpo), 1)
        self.assertEqual(dpo[0]["prompt"], [{"role": "user", "content": "What is X? How is it made?"}])
        self.assertEqual((dpo[0]["chosen"][0]["content"], dpo[0]["rejected"][0]["content"]),
                         ("X is a coil; wind the wire.", "X is a coil of copper wire."))
        self.assertEqual([m["content"] for m in sft[0]["messages"]], ["What is X? How is it made?", "X is a coil; wind the wire."])

    def test_the_turn_before_a_prompt_is_kept_and_a_follow_up_without_it_is_dropped(self):
        ctx = [{"role": "user", "content": f"What is a Tesla coil? {paths.HOME}/x"}, {"role": "assistant", "content": "A resonant transformer."},
               {"role": "tool", "content": "never kept"}]
        self.feedback({"prompt": "Answer the rest of the questions I previously asked", "reply": "It works by resonance.", "context": ctx},
                      {"prompt": "Answer the previously question in full", "reply": "Long answer."})
        sft, _, dropped = dataset.records_from_feedback("abl")
        self.assertEqual([m["role"] for m in sft[0]["messages"]], ["user", "assistant", "user", "assistant"])
        self.assertEqual(sft[0]["messages"][0]["content"], "What is a Tesla coil? ~/x")        # redacted like the prompt
        self.assertEqual(dropped, [{"source": "fb-2", "why": dataset.WHY_FOLLOW_UP}])

    def test_a_dataset_without_a_holdout_is_warned_of_and_pairs_far_apart_in_length_teach_no_length(self):
        identity = {"profile": "abl", "model": self.model, "sha256": "abc"}
        long = "A detailed answer. " * 40
        self.feedback(*[{"rating": "better", "prompt": f"q{i}", "reply": long, "correction": f"Short {i}.", "session": "one"}
                        for i in range(6)])
        m = dataset.build("abl", identity=identity)
        self.assertEqual([w.split(":")[0] for w in m["warnings"]], ["no holdout"])    # nothing that stops a run for length
        self.assertEqual({f["file"]: f["rows"] for f in m["files"]}["dpo.jsonl"], 0)   # no pair: each is an SFT example
        self.assertEqual(sum(f["rows"] for f in m["files"] if f["file"].startswith("sft")), 6)
        self.assertEqual(len(m["dropped"]), 6)
        self.assertIn("used as an SFT example only: its pair differs in length by 751 characters (8 against 759), over 25%", m["dropped"][0]["why"])
        self.assertTrue(dataset.near_in_length("a" * 80, "a" * 100) and not dataset.near_in_length("a" * 74, "a" * 100))
        os.remove(paths.FEEDBACK)
        self.feedback(*[{"rating": "better", "prompt": f"q{i}", "reply": f"answer number {i}", "correction": f"a better answer {i}",
                         "session": f"s{i}"} for i in range(12)])
        self.assertEqual(dataset.build("abl", identity=identity)["warnings"], [])
