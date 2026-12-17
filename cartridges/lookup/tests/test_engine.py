"""engine: the second search runs only after a near-miss in the first."""
import unittest

from lk import engine


class NearMiss(unittest.TestCase):
    def test_no_source_close_to_sufficient_means_no_second_search(self):
        self.assertFalse(engine.near_miss({"jury": [{"suff": 0.01}, {"suff": 0.10}]}))
        self.assertFalse(engine.near_miss({}))

    def test_a_juror_or_the_combined_sources_close_to_sufficient_allow_it(self):
        self.assertTrue(engine.near_miss({"jury": [{"suff": 0.01}, {"suff": 0.32}]}))
        self.assertTrue(engine.near_miss({"jury": [], "compose_suff": 0.4}))

    def test_the_threshold_is_the_tunable_one(self):
        self.assertTrue(engine.near_miss({"jury": [{"suff": engine.T["recover_suff"]}]}))


if __name__ == "__main__":
    unittest.main()
