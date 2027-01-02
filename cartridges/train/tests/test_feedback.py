"""feedback: the summary the train mode reads, and the feedback /train synthesize has not read yet."""
from ct import feedback, hints
from tests.base import TrainCase


class Feedback(TrainCase):
    def test_the_summary_counts_retry_pairs_and_names_the_feedback_without_examples(self):
        self.feedback({"rating": "bad", "note": "you skipped a question", "prompt": "Q1? Q2?", "reply": "A1."},
                      {"rating": "bad", "note": ""},
                      {"rating": "good", "revises": "fb-1", "prompt": "Answer again", "reply": "A1. A2."},
                      {"rating": "better", "correction": "fixed"})
        s = feedback.summary(waiting=2)
        self.assertEqual((s["pairs"], s["waiting"]), (2, 2))                             # the /better and the retry
        self.assertIn(f"2 questions you rated with your words have no examples yet: {hints.cmd('synthesize')}", feedback.summary_text(s))
        self.assertNotIn("no examples yet", feedback.summary_text(feedback.summary()))

    def test_a_retry_pair_whose_bad_note_was_forgotten_is_not_counted(self):
        self.feedback({"rating": "good", "revises": "fb-9", "prompt": "Answer again", "reply": "A1. A2."})
        self.assertEqual(feedback.summary()["pairs"], 0)
