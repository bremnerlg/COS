"""feedback: the summary the train mode reads, and the /bad notes that are not rules yet."""
from ct import feedback, rules
from tests.base import TrainCase


class Feedback(TrainCase):
    def test_pending_bad_lists_notes_until_a_rule_names_them_and_counts_retry_pairs(self):
        self.feedback({"rating": "bad", "note": "you skipped a question", "prompt": "Q1? Q2?", "reply": "A1."},
                      {"rating": "bad", "note": ""},                                   # no note: nothing to make a rule of
                      {"rating": "good", "revises": "fb-1", "prompt": "Answer again", "reply": "A1. A2."},
                      {"rating": "better", "correction": "fixed"})
        s = feedback.summary()
        self.assertEqual([p["id"] for p in s["pending_bad"]], ["fb-1"])
        self.assertTrue(s["pending_bad"][0]["retried"])
        self.assertEqual((s["pairs"], s["pending_bad_total"]), (2, 1))                 # the /better and the retry
        self.assertIn('- fb-1 (COS): "you skipped a question" on "Q1? Q2?"', feedback.summary_text(s))
        rules.propose("Answer every question.", source="fb-1,fb-9")                   # drafted from two notes
        self.assertEqual(feedback.pending_bad(), [])
        self.assertNotIn("not yet a rule", feedback.summary_text(feedback.summary()))

    def test_a_retry_pair_whose_bad_note_was_forgotten_is_not_counted(self):
        self.feedback({"rating": "good", "revises": "fb-9", "prompt": "Answer again", "reply": "A1. A2."})
        self.assertEqual(feedback.summary()["pairs"], 0)
