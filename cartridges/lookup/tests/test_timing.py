"""timing: stage times, the model and reranker time inside them, and the stats summary."""
import json, unittest

from lk import timing


class Stages(unittest.TestCase):
    def setUp(self):
        timing.reset()

    def test_a_stage_counts_the_model_and_reranker_time_spent_inside_it(self):
        timing.add(llm_s=5.0)                          # before the stage: not part of it
        with timing.stage("jury"):
            timing.add(llm_s=2.0, llm_calls=1, rerank_s=0.5)
        spent, stages = timing.report()
        self.assertEqual(stages["jury"]["llm_s"], 2.0)
        self.assertEqual(stages["jury"]["rerank_s"], 0.5)
        self.assertEqual(spent["llm_s"], 7.0)
        self.assertEqual(spent["llm_calls"], 1)

    def test_a_stage_entered_twice_adds_up_and_reset_clears_everything(self):
        for _ in range(2):
            with timing.stage("combine"): timing.add(llm_s=1.0)
        self.assertEqual(timing.report()[1]["combine"]["llm_s"], 2.0)
        timing.reset()
        self.assertEqual(timing.report(), (dict.fromkeys(timing.COUNTERS, 0), {}))

    def test_a_stage_that_raises_is_still_counted(self):
        with self.assertRaises(ValueError), timing.stage("plan"):
            timing.add(llm_s=1.0); raise ValueError
        self.assertEqual(timing.report()[1]["plan"]["llm_s"], 1.0)


class Summary(unittest.TestCase):
    def test_medians_by_tier_and_stage_skip_untimed_and_broken_lines(self):
        line = lambda tier, total, jury: json.dumps({"tier": tier, "total_s": total, "spent": {"llm_s": total / 2, "llm_calls": 4},
                                                     "stages": {"jury": {"s": jury, "llm_s": jury, "rerank_s": 0.0}}})
        lines = [line("NOT FOUND", 10, 4), line("NOT FOUND", 30, 6), line("NOT FOUND", 20, 5), line("VERIFIED", 8, 3),
                 json.dumps({"tier": "VERIFIED", "question": "logged before timings existed"}), "not json"]
        out = timing.summary(lines).splitlines()
        self.assertEqual(out[0], "NOT FOUND: 3 lookups, median 20.0 s (model 10.0 s in 4 calls, reranker 0.0 s)")
        self.assertIn("median    5.0 s", out[1])
        self.assertTrue(out[2].startswith("VERIFIED: 1 lookups"))

    def test_an_untimed_log_says_so(self):
        self.assertEqual(timing.summary([json.dumps({"tier": "VERIFIED"})]), "no timed lookups in the log yet")


if __name__ == "__main__":
    unittest.main()
