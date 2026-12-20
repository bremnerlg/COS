"""rules: the event log, testing a rule against COS's answers, the note COS gets, and the quick-eval guard."""
import json, os

from ct import paths, rules, server
from tests.base import TrainCase


class Rules(TrainCase):
    def test_a_rule_moves_from_proposed_to_active_to_retired(self):
        rid = rules.propose("Give units   with every number.", {"must": r"\d+\s*(V|A|ohm)"})
        self.assertEqual(rid, "rule-1")
        self.assertEqual(rules.state()[rid]["text"], "Give units with every number.")
        with self.assertRaises(ValueError):                              # untested rules wait for a test
            rules.set_status(rid, "active")
        rules.set_status(rid, "active", force=True)
        self.assertEqual(rules.state()[rid]["status"], "active")
        rules.set_status(rid, "retired")
        self.assertEqual(rules.state()[rid]["status"], "retired")
        self.assertEqual(rules.propose("Second."), "rule-2")

    def test_a_bad_regex_is_refused_when_proposed(self):
        with self.assertRaises(Exception):
            rules.propose("x", {"must": "("})

    def test_the_note_holds_active_rules_and_a_rule_under_test_and_is_stable(self):
        a = rules.propose("Answer in British English.")
        b = rules.propose("End with a one-line summary.")
        self.assertEqual(rules.note(), "")
        rules.set_status(a, "active", force=True)
        n1 = rules.note()
        self.assertEqual(n1, rules.NOTE_HEAD + "\n- Answer in British English.")
        self.assertEqual(n1, rules.note())                              # byte-stable: the prompt cache holds
        self.assertIn("- End with a one-line summary.", rules.note(try_id=b))
        self.assertNotIn("summary", rules.note())

    def test_a_test_scores_every_answer_and_runs_the_quick_eval_only_when_they_pass(self):
        rid = rules.propose("Mention the unit.", {"must": r"\bvolts?\b"}, prompts=["p1", "p2"])
        asked = []
        def ask(prompt, env): asked.append((prompt, env)); return "It is 5 volts."
        evals = []
        e = rules.test(rid, ask=ask, eval_runner=lambda r: evals.append(r) or {"ok": True, "with": 10, "without": 10, "total": 16})
        self.assertTrue(e["passed"]); self.assertEqual(e["score"], 1.0)
        self.assertEqual(asked, [("p1", {"COS_TRAIN_TRY": rid}), ("p2", {"COS_TRAIN_TRY": rid})])
        self.assertEqual(evals, [rid])
        rules.set_status(rid, "active")                                 # a passed test lets it be activated

        bad = rules.propose("Mention the unit.", {"must": r"\bvolts?\b"}, prompts=["p1", "p2"])
        e = rules.test(bad, ask=lambda p, env: "It is 5.", eval_runner=lambda r: self.fail("no eval for a failed rule"))
        self.assertFalse(e["passed"]); self.assertEqual(e["detail"]["prompts"][0]["why"], r"missing /\bvolts?\b/")

    def test_a_rule_that_loses_quick_eval_answers_fails(self):
        rid = rules.propose("Be terse.", {"must_not": "verbose"}, prompts=["p"])
        e = rules.test(rid, ask=lambda p, env: "ok", eval_runner=lambda r: {"ok": False, "with": 9, "without": 11, "total": 16})
        self.assertFalse(e["passed"])
        self.assertFalse(rules.state()[rid]["tested"]["passed"])

    def test_without_a_regex_the_model_judges_and_no_verdict_is_not_a_pass(self):
        rid = rules.propose("Be kind.", prompts=["p1", "p2"])
        saved = server.judge
        try:
            server.judge = lambda q, **kw: None
            e = rules.test(rid, ask=lambda p, env: "fine", quick_eval=False)
            self.assertFalse(e["passed"])
            server.judge = lambda q, **kw: "Be kind." in q
            self.assertTrue(rules.test(rid, ask=lambda p, env: "fine", quick_eval=False)["passed"])
        finally:
            server.judge = saved

    def test_the_quick_eval_allows_one_lost_answer_reruns_a_shortfall_and_keeps_its_baseline(self):
        from ct import cos_run
        runs, scores = [], iter([11, 10, 9, 13])
        saved = cos_run.cart_eval_quick
        try:
            cos_run.cart_eval_quick = lambda env=None: runs.append(env or {}) or ((12, 16, "") if not env else (next(scores), 16, ""))
            self.assertEqual(rules.quick_eval_with("rule-9"), {"ok": True, "with": 11, "without": 12, "total": 16, "runs": [11]})
            self.assertEqual(rules.quick_eval_with("rule-9"), {"ok": False, "with": 10, "without": 12, "total": 16, "runs": [10, 9]})
            self.assertEqual(rules.quick_eval_with("rule-9")["runs"], [13])
            self.assertEqual(runs[0], {})                                  # the run without the rule, once
            self.assertEqual(runs[1:], [{"COS_TRAIN_TRY": "rule-9"}] * 4)
            self.assertTrue([f for f in os.listdir(paths.EVALS) if f.startswith("quick-abl-")])
        finally:
            cos_run.cart_eval_quick = saved

    def test_must_and_must_not_regexes_are_case_insensitive_and_multiline(self):
        rid = rules.propose("State the result clearly.", {"must": r"^ANSWER:", "must_not": r"\b(?:maybe|perhaps)\b"})
        rule = rules.state()[rid]
        self.assertEqual(rules.score(rule, "ANSWER: 5 volts."), (True, "regex check"))
        self.assertEqual(rules.score(rule, "result: 5"), (False, r"missing /^ANSWER:/"))
        self.assertEqual(rules.score(rule, "Answer: maybe 5"), (False, r"has /\b(?:maybe|perhaps)\b/"))
        with self.assertRaises(ValueError): rules.propose("   ")
        with self.assertRaises(Exception): rules.propose("x", {"must": "["})
        with self.assertRaises(Exception): rules.propose("x", {"must_not": "("})

    def test_the_eighty_percent_threshold_is_exact_and_missing_verdicts_do_not_pass(self):
        rid = rules.propose("Say only the unit.", {"must": "unit"}, prompts=[f"p{i}" for i in range(5)])
        answers = iter(["unit", "unit", "unit", "unit", "wrong"])
        e = rules.test(rid, ask=lambda p, env: next(answers), quick_eval=False)
        self.assertEqual((e["passed"], e["score"]), (True, 0.8))
        rid2 = rules.propose("Say only the unit.", {"must": "unit"}, prompts=[f"p{i}" for i in range(5)])
        answers = iter(["unit", "unit", "unit", "wrong", "wrong"])
        e = rules.test(rid2, ask=lambda p, env: next(answers), quick_eval=False)
        self.assertEqual((e["passed"], e["score"]), (False, 0.6))
        self.assertEqual(e["detail"]["prompts"][0]["pass"], True)
        # an empty answer is a failure; a judge without a verdict is left out and never counts as a pass
        saved = server.judge
        try:
            server.judge = lambda q, **kw: None
            rid3 = rules.propose("Be kind.", prompts=["p1"])
            self.assertFalse(rules.test(rid3, ask=lambda p, env: "", quick_eval=False)["passed"])
            self.assertFalse(rules.test(rid3, ask=lambda p, env: "fine", quick_eval=False)["passed"])
            asked = []
            def judge(q, **kw): asked.append(q); return "yes"
            server.judge = judge
            rid4 = rules.propose("Be kind.", {"judge": "Is this polite?"}, prompts=["p"])
            self.assertTrue(rules.test(rid4, ask=lambda p, env: "fine", quick_eval=False)["passed"])
            self.assertIn("Is this polite?", asked[0])
        finally:
            server.judge = saved

    def test_default_test_prompts_custom_questions_and_state_errors(self):
        rid = rules.propose("Use SI units.")
        asked = []
        saved = server.judge
        try:
            server.judge = lambda q, **kw: True
            e = rules.test(rid, ask=lambda p, env: asked.append(p) or "ok", quick_eval=False)
            self.assertTrue(e["passed"])
            self.assertGreaterEqual(len(asked), 8)
            self.assertEqual(e["score"], 1.0)
        finally:
            server.judge = saved
        with self.assertRaises(KeyError): rules.set_status("rule-999", "active")
        with self.assertRaises(KeyError): rules.test("rule-999")

    def test_rule_ids_sort_numerically_and_note_only_contains_active_rules(self):
        ids = [rules.propose(f"Rule number {i}.") for i in range(1, 11)]
        for rid in ids: rules.set_status(rid, "active", force=True)
        note = rules.note()
        self.assertTrue(note.endswith("- Rule number 9.\n- Rule number 10."))
        rules.set_status(ids[0], "retired")
        self.assertNotIn("Rule number 1.", rules.note())
        self.assertIn("- Rule number 10.", rules.note())
        # trying a proposed rule adds only that rule, not all proposed rules
        rid = rules.propose("Only when tested.")
        self.assertNotIn("Only when tested.", rules.note())
        self.assertIn("- Only when tested.", rules.note(try_id=rid))

    def test_quick_eval_reports_baseline_and_candidate_errors_and_caches_per_profile_and_rules(self):
        from ct import cos_run
        saved = cos_run.cart_eval_quick
        runs = []
        try:
            cos_run.cart_eval_quick = lambda env=None: (None, 0, "cart-eval missing")
            self.assertEqual(rules.quick_eval_with("rule-1"), {"ok": False, "error": "cart-eval missing"})
            scores = iter([12, 11])
            cos_run.cart_eval_quick = lambda env=None: (runs.append(env or {}) or
                                                        ((12, 16, "") if not env else (next(scores), 16, "")))
            self.assertTrue(rules.quick_eval_with("rule-1")["ok"])
            self.assertEqual(runs, [{}, {"COS_TRAIN_TRY": "rule-1"}])       # baseline cached
            with open(paths.PROFILE_STATE, "w") as f: f.write("core\n")
            self.assertTrue(rules.quick_eval_with("rule-1")["ok"])
            self.assertEqual(runs, [{}, {"COS_TRAIN_TRY": "rule-1"}, {}, {"COS_TRAIN_TRY": "rule-1"}])  # new profile: new baseline
            cos_run.cart_eval_quick = lambda env=None: (None, 0, "bad candidate") if env else (12, 16, "")
            self.assertEqual(rules.quick_eval_with("rule-x"), {"ok": False, "error": "bad candidate"})
        finally:
            cos_run.cart_eval_quick = saved
