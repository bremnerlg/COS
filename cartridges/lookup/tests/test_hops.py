"""hops.research: a one-step question skips the combine call; arithmetic still goes through it."""
import unittest
from unittest import mock

from lk import engine, hops, llm, svc


class OneStep(unittest.TestCase):
    def run_research(self, plan, combined=None):
        asked = []

        def fake_ask(system, user, schema, max_tokens=400):
            asked.append(system)
            return plan if system == hops.DSYS else combined
        step = {"tier": "CONFIRMED", "answer": "mercury", "text": "card", "trace": {}}
        with mock.patch.object(svc, "ensure"), mock.patch.object(llm, "ask", fake_ask), \
             mock.patch.object(engine, "ask", return_value=step):
            return hops.research("which metal is liquid at room temperature"), asked

    def test_one_step_returns_its_own_gated_answer_without_a_combine_call(self):
        r, asked = self.run_research({"steps": [{"id": 1, "question": "which metal is liquid at room temperature"}], "final": ""})
        self.assertEqual(asked, [hops.DSYS])
        self.assertEqual((r["tier"], r["answer"], r["text"]), ("CONFIRMED", "mercury", "card"))
        self.assertIn("decompose", r["trace"]["stages"])

    def test_one_step_with_arithmetic_is_still_combined(self):
        _, asked = self.run_research({"steps": [{"id": 1, "question": "q"}], "final": "multiply by 3"},
                                     {"answer": "RESULT", "expression": ""})
        self.assertEqual(asked, [hops.DSYS, hops.FSYS])


if __name__ == "__main__":
    unittest.main()
