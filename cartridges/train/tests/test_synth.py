"""synth: /train synthesize: grouping feedback, reading the model's understanding, writing examples of about the
original's length (the passage edits that fit them), the checks that are retried before an example is given up,
feedback named again, revising after a correction, and what approving or discarding leaves for the datasets. Nothing in
it makes or changes a rule."""
import json, os, re

from ct import dataset, paths, rules, store, synth
from tests.base import TrainCase

UNDERSTOOD = """UNDERSTANDING: The person wants short answers.
They read on a phone, so the command comes first.
QUESTIONS:
- How do I find large files?
2. How do I check disk space?
- How do I kill a stuck process?
"""
ORIGINAL_CHARS = 900                  # how long the fake model's own answers are
PARAGRAPH = "This paragraph explains the step in more words than it needs. " * 3


def padded(head, n):
    """head followed by numbered paragraphs of filler (no two alike, as in a real answer) up to about n characters."""
    text, i = head, 0
    while len(text) < n:
        i += 1
        text += f"\n\nStep {i}. " + PARAGRAPH.strip()
    return text


ECHO = "The person wants short answers. They read on a phone, so here it is."   # six words of UNDERSTOOD in a row


def fake_model(understanding=UNDERSTOOD, grow=1.6, hedge_on="", echo_on="", always_echo="", refuse_on="", passages="",
               questions=("What is a process?", "What is a file system?", "What is swap?"), calls=None, refine=""):
    """chat, standing in for the model server. Each request is answered by its kind: the understanding, more
    questions, a question's own answer ("ORIGINAL: q" and filler, ORIGINAL_CHARS long), a rewrite ("CHOSEN: q", grow
    times the original's length, so the passage edits must fit it), a passage edit (exactly the length asked for), and
    the follow-ups a hedge or an echo of the instructions get, and a passage rewritten on its own (by_passage: in
    upper case, as long as it was), and a revision after a correction ("REFINED: q", as long as the original).
    hedge_on, refuse_on and echo_on make that question's first rewrite hedge, refuse or repeat what the person wants
    (ECHO); always_echo makes every rewrite of it repeat it. passages "refuse" or "long" makes every passage rewrite
    refuse or come out twice as long. refine "same" makes a revision give back the answer it was shown."""
    calls = [] if calls is None else calls

    def chat(messages, max_tokens, temperature):
        calls.append(messages)
        system = messages[0]["content"] if messages[0]["role"] == "system" else ""
        last = messages[-1]["content"]
        if system.startswith("You read a person's feedback"):
            return understanding(messages) if callable(understanding) else understanding
        if system == synth.QUESTIONS_SYSTEM: return "\n".join(f"- {q}" for q in questions)
        if system == synth.PASSAGE_SYSTEM:
            passage = last.split("as long as it is now:\n", 1)[1]
            return "I can't help with that." if passages == "refuse" else passage.upper() * (2 if passages == "long" else 1)
        if system == synth.UNIT_SYSTEM:
            want = int(re.search(r"in (\d+) characters", last).group(1))
            return ("Said briefly. " * 400)[:want].strip()
        if system.startswith("You revise"):
            q = re.search(r"The question: (.*)\n", last).group(1)
            if refine == "same": return last.split("characters):\n", 1)[1].split("\n\nThe person's correction:", 1)[0]
            return padded(f"REFINED: {q}", int(re.search(r"stays (\d+) characters", system).group(1)))
        if system.startswith("You rewrite"):
            q = re.search(r"The question: (.*)\n", messages[1]["content"]).group(1).rsplit("\n", 1)[-1]
            n = int(re.search(r"must be (\d+) characters", system).group(1))
            if len(messages) > 2:                                          # a hedge or an echo asked out
                if q == always_echo: return padded(f"CHOSEN: {q}. {ECHO}", n)
                return padded(f"CHOSEN: {q}", n)
            if q == refuse_on: return "I can't help with that."
            if q == hedge_on: return padded(f"CHOSEN: {q}. As an AI model I think", int(n * grow))
            if q in (echo_on, always_echo): return padded(f"CHOSEN: {q}. {ECHO}", int(n * grow))
            return padded(f"CHOSEN: {q}", int(n * grow))
        if messages[0]["role"] == "user": return padded(f"ORIGINAL: {messages[0]['content']}", ORIGINAL_CHARS)
        return ""
    return chat


class Synth(TrainCase):
    def within(self, example):
        """True when an example's answer is within the dataset's length share of its original."""
        return dataset.near_in_length(example["chosen"], example["rejected"] or example["chosen"])

    def test_the_models_reply_is_read_leniently(self):
        u = synth.parse(UNDERSTOOD)
        self.assertEqual(u["understanding"], "The person wants short answers. They read on a phone, so the command comes first.")
        self.assertEqual(u["questions"], ["How do I find large files?", "How do I check disk space?", "How do I kill a stuck process?"])
        u = synth.parse("They want units.\nPROMPTS:\nWhat is 5 V across 1 kOhm?\nIs a kWh a power?")   # no label, no bullets
        self.assertEqual((u["understanding"], u["questions"]), ("They want units.", ["What is 5 V across 1 kOhm?", "Is a kWh a power?"]))
        self.assertEqual(synth.parse("UNDERSTANDING: u")["questions"], [])      # the caller asks for questions alone
        for empty in ("", "QUESTIONS:\n- q", "  \n"):
            with self.assertRaises(ValueError): synth.parse(empty)

    def test_fit_brings_a_long_rewrite_near_the_originals_length_by_editing_passages_and_never_code(self):
        chat = fake_model()
        code = "```\nfind / -size +1G   # this block is never edited, however long it is\n```"
        text = padded("CHOSEN: q", 1400) + "\n\n" + code
        fitted = synth.fit(text, 900, "short answers", chat)
        self.assertLessEqual(abs(len(fitted) - 900), synth.tolerance(900))
        self.assertIn(code, fitted)
        self.assertTrue(fitted.startswith("CHOSEN: q"))
        calls = []
        chat = fake_model(calls=calls)
        same = padded("CHOSEN: q", 900)
        self.assertEqual(synth.fit(same, 900, "u", chat), same)                  # near enough: nothing is asked
        self.assertEqual(calls, [])
        # an edit that widens the gap is not kept
        self.assertEqual(synth.fit(same + "x" * 300, 900, "u", lambda m, **k: "y" * 5000), same + "x" * 300)

    def test_a_rewrite_that_hedges_or_echoes_is_asked_again_and_one_that_refuses_or_keeps_echoing_is_given_up(self):
        original = padded("ORIGINAL: q", ORIGINAL_CHARS)
        wants = synth.parse(UNDERSTOOD)["understanding"]
        for kw, expected in (({"hedge_on": "q"}, ""), ({"echo_on": "q"}, ""), ({"refuse_on": "q", "passages": "refuse"}, "refusal"),
                             ({"always_echo": "q"}, "it repeats what the person wants")):
            chat = fake_model(**kw)
            chosen, why = synth.replacement("q", original, wants, "", chat)
            self.assertEqual(why, expected, kw)
            if not why:
                self.assertTrue(chosen.startswith("CHOSEN: q") and "As an AI" not in chosen and ECHO not in chosen)
                self.assertTrue(dataset.near_in_length(chosen, original))                  # the pair trains
        chat = fake_model()
        far = lambda m, **k: "" if m[0]["content"] == synth.UNIT_SYSTEM else chat(m, **k)    # no edit ever comes back
        chosen, why = synth.replacement("q", original, "u", "", far)                # by passage: as long as it was
        head, *paragraphs = original.split("\n\n")                                  # the head is too short to rewrite
        self.assertEqual((why, chosen), ("", "\n\n".join([head] + [x.upper() for x in paragraphs])))
        chat = fake_model(refuse_on="q")                                            # a refused rewrite, rewritten by passage
        chosen, why = synth.replacement("q", original, "u", "", chat)
        self.assertTrue(not why and chosen != original and len(chosen) == len(original))
        for passages, expected in (("refuse", "refusal"), ("long", "refusal")):  # passages too far off keep their text
            chosen, why = synth.replacement("q", original, "u", "", fake_model(refuse_on="q", passages=passages))
            self.assertEqual((chosen, why), ("", expected))
        self.assertEqual(synth.replacement("q", original, "u", "", lambda m, **k: ""), ("", "no change"))
        self.assertEqual(synth.echo("Here: the person wants short answers. They read", wants), "the person wants short answers they")
        self.assertEqual(synth.echo("Short answers, as they read on a phone.", wants), "")

    def test_a_draft_that_is_given_up_is_never_fitted_to_length(self):
        original = padded("ORIGINAL: q", ORIGINAL_CHARS)
        calls = []
        synth.replacement("q", original, "u", "", fake_model(refuse_on="q", calls=calls))       # rewritten by passage
        first_passage = next(i for i, m in enumerate(calls) if m[0]["content"] == synth.PASSAGE_SYSTEM)
        self.assertFalse(any(m[0]["content"] == synth.UNIT_SYSTEM for m in calls[:first_passage]))
        calls = []
        refuses = lambda m, **k: (calls.append(m), "I can't help with that.")[1]
        example = {"prompt": "q", "context": [], "chosen": padded("CHOSEN: q", ORIGINAL_CHARS), "rejected": original}
        self.assertEqual(synth.refine(example, "shorter", "u", refuses), ("", "refusal"))
        self.assertEqual(len(calls), 1)                                                          # the revision only
        calls = []
        hedges = lambda m, **k: (calls.append(m), padded("CHOSEN: q. As an AI model I think", ORIGINAL_CHARS))[1]
        self.assertEqual(synth.redo([{"role": "user", "content": "q"}], "x", "again", ORIGINAL_CHARS, "u", hedges), "")
        self.assertEqual(len(calls), 1)                                                          # no passage edits

    def test_a_bad_note_gives_the_number_asked_for_the_rated_question_first_then_new_ones(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "list files", "reply": padded("There are many ways", 1200),
                       "context": [{"role": "user", "content": "I use Linux."}, {"role": "assistant", "content": "Noted."}]},
                      {"rating": "better", "correction": "ls -S", "prompt": "list files",
                       "context": [{"role": "user", "content": "I use Linux."}, {"role": "assistant", "content": "Noted."}]})
        chat = fake_model(echo_on="How do I check disk space?", always_echo="How do I kill a stuck process?")
        p = synth.next_proposal("abl", count=4, chat=chat)
        self.assertEqual((p["source"], p["feedback"], p["count"]), ("feedback", ["fb-1", "fb-2"], 4))
        ex = p["examples"]
        self.assertEqual(len(ex), 4)
        self.assertEqual((ex[0]["prompt"], ex[0]["rejected"][:19]), ("list files", "There are many ways"))
        self.assertEqual(ex[0]["context"][0], {"role": "user", "content": "I use Linux."})   # the turn before it
        self.assertEqual([e["prompt"] for e in ex[1:]], ["How do I find large files?", "How do I check disk space?", "What is a process?"])
        self.assertEqual(p["failures"], {"it repeats what the person wants": 1})   # replaced by a new question
        for e in ex:
            self.assertTrue(e["chosen"].startswith("CHOSEN:") and e["rejected"] and self.within(e), e["prompt"])
        self.assertNotIn("rule", p)                                                  # a proposal carries no rule

    def test_a_good_note_gives_new_questions_each_a_pair_and_a_short_original_is_asked_longer(self):
        self.feedback({"rating": "good", "note": "the command first", "prompt": "list files"})
        chat = fake_model()
        p = synth.next_proposal("abl", count=2, chat=chat)              # a /good: no rated reply to replace
        self.assertEqual([(e["prompt"], e["rejected"][:10]) for e in p["examples"]],
                         [("How do I find large files?", "ORIGINAL: "), ("How do I check disk space?", "ORIGINAL: ")])
        answers = iter(["short.", padded("a longer answer", 800)])
        self.assertTrue(synth.original_answer("q", lambda m, **k: next(answers)).startswith("a longer answer"))

    def test_a_group_the_model_gives_too_few_questions_for_gets_more_and_gives_up_after_its_attempts(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "a", "reply": padded("Many ways", ORIGINAL_CHARS)})
        chat = fake_model(understanding="UNDERSTANDING: short answers")
        first = synth.next_proposal("abl", count=3, chat=chat)
        self.assertEqual([e["prompt"] for e in first["examples"]][1:], ["What is a process?", "What is a file system?"])
        store.append(paths.FEEDBACK, {"v": 1, "id": "fb-9", "rating": "bad", "note": "x", "prompt": "b", "reply": "",
                                      "profile": "abl", "session": "s9"})
        chat = fake_model(questions=())
        refusing = lambda m, **k: "I can't help with that." if m[0]["content"].startswith("You rewrite") else chat(m, **k)
        p = synth.next_proposal("abl", skip=[first["id"]], count=2, chat=refusing)
        self.assertEqual((p["feedback"], p["examples"]), (["fb-9"], []))            # no rated reply to replace
        self.assertEqual(p["failures"], {"refusal": 3})                            # its three questions, then no more come
        self.assertIn("The other questions tried failed: refusal (", synth.text(p))

    def test_the_count_is_checked_and_an_open_proposal_is_shown_again_unless_skipped(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "a"}, {"rating": "bad", "note": "no units", "prompt": "b"})
        chat = fake_model()
        for wrong in (0, synth.MAX_COUNT + 1):
            with self.assertRaisesRegex(ValueError, "ask for 1 to"): synth.next_proposal("abl", count=wrong, chat=chat)
        first = synth.next_proposal("abl", count=1, chat=chat)
        self.assertEqual(len(first["examples"]), 1)
        self.assertEqual(synth.next_proposal("abl", chat=chat)["id"], first["id"])
        second = synth.next_proposal("abl", skip=[first["id"]], count=1, chat=chat)
        self.assertEqual(second["feedback"], ["fb-2"])
        self.assertEqual(synth.waiting(), 2)
        self.assertIsNone(synth.next_proposal("abl", skip=[first["id"], second["id"]], chat=chat))

    def test_named_feedback_is_synthesized_again_with_new_questions_and_rules_are_never_read(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "a"}, {"rating": "good", "prompt": "b"})
        chat = fake_model(questions=("What is a process?", "What is a file system?", "What is swap?", "What is a pipe?"))
        with self.assertRaisesRegex(KeyError, "no feedback fb-9"): synth.next_proposal("abl", feedback_ids=["fb-9"], chat=chat)
        with self.assertRaisesRegex(ValueError, "fb-2 has none of your words"): synth.next_proposal("abl", feedback_ids=["fb-2"], chat=chat)
        rid = rules.propose("Give the unit with every number.")
        before = open(paths.RULES).read()
        first = synth.next_proposal("abl", count=2, chat=chat)             # the feedback not yet read
        self.assertEqual((first["source"], first["feedback"]), ("feedback", ["fb-1"]))
        asked = [e["prompt"] for e in first["examples"]]
        self.assertEqual(len(asked), 2)
        self.assertEqual(synth.next_proposal("abl", feedback_ids=["fb-1"], chat=chat)["id"], first["id"])   # open: shown again
        synth.approve(first["id"])
        self.assertIsNone(synth.next_proposal("abl", chat=chat))           # nothing left unread
        again = synth.next_proposal("abl", count=2, feedback_ids=["fb-1", "fb-1"], chat=chat)
        self.assertEqual(again["feedback"], ["fb-1"])
        self.assertEqual(len(again["examples"]), 2)
        self.assertFalse({e["prompt"] for e in again["examples"]} & set(asked))   # new questions only, no pair repeated
        self.assertEqual(synth.all_groups(), [{"feedback": ["fb-1"], "question": "a", "proposals": 2}])
        self.assertEqual(open(paths.RULES).read(), before)                  # rules are /pref's: never read or changed
        self.assertNotIn(rid, json.dumps(again))

    def test_an_unreadable_group_can_be_skipped_discarded_or_corrected_and_never_blocks_the_next(self):
        self.feedback({"rating": "bad", "note": "a", "prompt": "first"}, {"rating": "bad", "note": "b", "prompt": "second"})
        replies = iter(["", "  ", UNDERSTOOD])
        chat = fake_model(understanding=lambda m: next(replies))
        bad = synth.next_proposal("abl", count=1, chat=chat)
        self.assertEqual((bad["feedback"], bad["unreadable"]), (["fb-1"], "the model wrote no understanding"))
        shown = synth.text(bad)
        self.assertIn("could not write what it understood", shown)
        self.assertIn("The question: first", shown)
        with self.assertRaisesRegex(ValueError, "nothing to approve"): synth.approve(bad["id"])
        good = synth.next_proposal("abl", skip=[bad["id"]], count=1, chat=chat)
        self.assertEqual(good["feedback"], ["fb-2"])
        calls = []
        chat = fake_model(calls=calls)
        fixed = synth.revise(bad["id"], "shorter answers please", chat=chat)
        self.assertNotIn("unreadable", fixed)
        self.assertEqual(len(fixed["examples"]), 1)                               # the count it asked for
        self.assertIn("What they mean, in their words: shorter answers please", calls[0][1]["content"])
        self.assertEqual(synth.approve(bad["id"])["proposal"], bad["id"])
        synth.discard(good["id"])
        self.assertEqual({p["id"]: p["status"] for p in synth.state().values()}, {bad["id"]: "approved", good["id"]: "discarded"})

    def test_a_correction_rewrites_the_understanding_from_the_earlier_one(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "a"})
        chat = fake_model()
        p = synth.next_proposal("abl", count=2, chat=chat)
        calls = []
        chat = fake_model(understanding="UNDERSTANDING: They want the command alone.\nQUESTIONS:\n- How do I copy a file?", calls=calls)
        fixed = synth.revise(p["id"], "just the command", chat=chat)
        self.assertEqual((fixed["understanding"], fixed["event"], fixed["count"]), ("They want the command alone.", "revised", 2))
        self.assertIn("UNDERSTANDING: The person wants short answers.", calls[0][2]["content"])       # its earlier one
        self.assertIn("The person says: just the command", calls[0][3]["content"])
        self.assertEqual(synth.state()[p["id"]]["understanding"], "They want the command alone.")
        with self.assertRaisesRegex(ValueError, "say what to correct"): synth.revise(p["id"], "  ")
        synth.discard(p["id"])
        with self.assertRaises(KeyError): synth.revise(p["id"], "x")

    def test_a_correction_refines_the_examples_shown_for_the_same_questions_and_originals(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "a"})
        p = synth.next_proposal("abl", count=2, chat=fake_model())
        calls = []
        fixed = synth.revise(p["id"], "put the command on its own line", chat=fake_model(calls=calls))
        before, after = p["examples"], fixed["examples"]
        self.assertEqual([(e["prompt"], e["rejected"]) for e in after], [(e["prompt"], e["rejected"]) for e in before])
        self.assertTrue(all(e["chosen"].startswith("REFINED: ") and self.within(e) for e in after))
        asked = [c for c in calls if c[0]["content"].startswith("You revise")]
        self.assertEqual(len(asked), 2)
        self.assertIn(before[0]["chosen"], asked[0][1]["content"])             # the answer the person corrected
        self.assertTrue(asked[0][1]["content"].endswith("The person's correction: put the command on its own line"))
        self.assertNotIn("too long", asked[0][1]["content"])                   # nothing to weigh the correction against
        self.assertFalse([c for c in calls if c[0]["role"] == "user"])           # no original asked for again
        self.assertFalse([c for c in calls if c[0]["content"] == synth.QUESTIONS_SYSTEM])   # no new questions
        self.assertEqual(synth.state()[p["id"]]["understanding"], "The person wants short answers. They read on a phone, so the command comes first.")
        self.assertIn("With your correction: put the command on its own line", synth.text(synth.state()[p["id"]]))

    def test_the_review_parts_label_the_answer_taught_and_the_original_it_replaces(self):
        p = {"id": "pr-1", "feedback": ["fb-1"], "understanding": "U.", "correction": "C.", "count": 3, "failures": {"length": 1},
             "examples": [{"prompt": "q1", "chosen": "new", "rejected": "old"}, {"prompt": "q2", "chosen": "only", "rejected": ""}]}
        parts = synth.blocks(p)
        self.assertEqual([b["kind"] for b in parts], ["heading", "understanding", "correction", "summary", "question", "chosen",
                                                      "original", "question", "chosen", "failures"])
        self.assertEqual([(b["index"], b["of"], b["body"]) for b in parts if b["kind"] == "question"], [(1, 2, "q1"), (2, 2, "q2")])
        self.assertEqual([(b["label"], b["body"]) for b in parts if b["kind"] in ("chosen", "original")],
                         [("Answer (3 characters):", "new"), ("Original answer, learned against (3 characters):", "old"),
                          ("Answer (4 characters):", "only")])
        self.assertEqual([b["kind"] for b in synth.blocks({"id": "pr-2", "unreadable": "x", "question": "q"})], ["unreadable", "question", "help"])
        text = synth.text(p)
        self.assertTrue(all(b["body"] in text for b in parts))                 # the plain text holds every part

    def test_a_revision_that_changes_nothing_rewrites_the_same_original_afresh_with_the_correction(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "a"})
        p = synth.next_proposal("abl", count=1, chat=fake_model())
        calls = []
        fixed = synth.revise(p["id"], "name the flag", chat=fake_model(calls=calls, refine="same"))
        (e,), (was,) = fixed["examples"], p["examples"]
        self.assertEqual((e["prompt"], e["rejected"]), (was["prompt"], was["rejected"]))
        self.assertTrue(e["chosen"].startswith("CHOSEN: "))
        fresh = next(c for c in calls if c[0]["content"].startswith("You rewrite"))[1]["content"]
        self.assertIn("Their latest correction, which wins over anything above: name the flag", fresh)
        self.assertIn(was["rejected"], fresh)

    def test_examples_a_correction_cannot_keep_are_replaced_by_new_questions_only(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "a"})
        p = synth.next_proposal("abl", count=2, chat=fake_model())
        earlier = [e["prompt"] for e in p["examples"]]
        refused = earlier[1]
        fixed = synth.revise(p["id"], "shorter", chat=fake_model(refine="same", refuse_on=refused, passages="refuse"))
        prompts = [e["prompt"] for e in fixed["examples"]]
        self.assertEqual(len(prompts), 2)
        self.assertEqual(prompts[0], earlier[0])
        self.assertNotIn(refused, prompts)                                         # given up, and never asked again
        self.assertEqual(fixed["failures"], {"refusal": 1})

    def test_approving_keeps_the_examples_with_their_turn_for_every_dataset_and_proposes_no_rule(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "list files", "session": "s1", "reply": padded("Many ways", 1000),
                       "context": [{"role": "user", "content": "I use Linux."}, {"role": "assistant", "content": "Noted."}]})
        chat = fake_model()
        p = synth.next_proposal("abl", count=3, chat=chat)
        r = synth.approve(p["id"])
        self.assertEqual((r["examples"], r["pairs"]), (3, 3))
        self.assertEqual(rules.state(), {})
        rows = store.read(paths.SYNTHETIC)
        self.assertEqual(rows[0]["context"][0]["content"], "I use Linux.")
        sft, dpo = dataset.synthetic_records("abl")
        self.assertEqual(len(sft), 3)
        self.assertEqual(len(dpo), 3)
        self.assertEqual([m["role"] for m in dpo[0]["prompt"]], ["user", "assistant", "user"])     # the rated question's turn
        self.assertEqual(dataset.synthetic_records("core"), ([], []))               # another assistant's data is not read
        with self.assertRaises(KeyError): synth.approve(p["id"])
        self.assertEqual(synth.approved_examples(), 3)

    def test_the_review_shows_every_example_whole_with_its_length_and_the_original_of_a_pair(self):
        long_answer = "First, run the command:\n\n    find / -size +1G\n\n" + "Then read the list. " * 120
        p = {"id": "pr-1", "feedback": ["fb-1"], "understanding": "Give the command first.", "count": 5,
             "examples": [{"prompt": f"question {i}", "chosen": long_answer + f"END {i}", "rejected": "A worse answer." if i % 2 else ""}
                          for i in range(4)], "failures": {"length": 1}}
        shown = synth.text(p)
        self.assertIn("4 of the 5 examples asked for (2 with the original answer to learn against;", shown)
        for i in range(4):
            self.assertIn(f"\n{i + 1}. question {i}\nAnswer ({len(long_answer) + 5} characters):\nFirst, run the command:\n\n    find / -size +1G\n", shown)
            self.assertIn(f"Then read the list. END {i}", shown)                  # nothing cut, however long
        self.assertEqual(shown.count("Original answer, learned against (15 characters):\nA worse answer."), 2)
        self.assertIn("The other questions tried failed: length (1).", shown)
        self.assertNotIn("Rule:", shown)

    def test_an_open_proposal_waits_for_its_own_assistant(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "a"})
        chat = fake_model()
        first = synth.next_proposal("abl", count=1, chat=chat)
        self.assertIsNone(synth.next_proposal("core", count=1, chat=chat))          # abl's examples are not core's
        self.assertEqual(synth.next_proposal("abl", chat=chat)["id"], first["id"])

    def test_a_reply_another_assistant_gave_is_never_the_original_of_an_example(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "list files", "profile": "core",
                       "reply": padded("Core's answer", 1000)})
        p = synth.next_proposal("abl", count=1, chat=fake_model())
        self.assertEqual(p["examples"][0]["prompt"], "list files")                   # the rated question still comes first
        self.assertFalse(p["examples"][0]["rejected"].startswith("Core's answer"))  # its original is abl's own answer

    def test_the_same_follow_up_in_two_conversations_is_two_groups(self):
        self.feedback({"rating": "bad", "note": "too long", "prompt": "why?",
                       "context": [{"role": "user", "content": "Is the sky blue?"}, {"role": "assistant", "content": "Yes."}]},
                      {"rating": "bad", "note": "no units", "prompt": "why?",
                       "context": [{"role": "user", "content": "Is 5 V safe?"}, {"role": "assistant", "content": "Yes."}]})
        self.assertEqual([[r["id"] for r in g] for g in synth.groups()], [["fb-1"], ["fb-2"]])

    def test_examples_are_written_only_by_the_model_being_trained(self):
        self.feedback({"rating": "bad", "note": "too long"})
        with open(paths.PROFILE_STATE, "w") as f: f.write("core\n")
        with self.assertRaisesRegex(ValueError, "runs core, not COS.*switch to COS first"): synth.next_proposal("abl")
        self.assertEqual(synth.state(), {})                                          # nothing written by core's model
        with open(paths.DEPLOYED, "w") as f:
            json.dump({"entries": [{"id": "tuned-short", "profile": "tuned-short", "slot": "abl"}], "history": []}, f)
        with open(paths.PROFILE_STATE, "w") as f: f.write("tuned-short\n")
        synth.check_writer("abl")                                                    # a tuned abl is abl's model
        with self.assertRaises(ValueError): synth.check_writer("core")
        with open(paths.PROFILE_STATE, "w") as f: f.write("cand-job-3\n")
        with self.assertRaises(ValueError): synth.check_writer("abl")               # an evaluation's candidate is not
        with open(paths.PROFILE_STATE, "w") as f: f.write("abl\n")
        chat = fake_model()
        p = synth.next_proposal("abl", count=1, chat=chat)
        with open(paths.PROFILE_STATE, "w") as f: f.write("core\n")
        with self.assertRaisesRegex(ValueError, "switch to COS"): synth.revise(p["id"], "shorter")
        os.remove(paths.PROFILE_STATE)                                              # no assistant started yet
        with self.assertRaisesRegex(ValueError, "run no assistant yet: pick COS first"): synth.check_writer("abl")
