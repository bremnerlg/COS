"""engine: the second search runs only after a near-miss in the first, and a source turned off is never searched."""
import json, os, tempfile, unittest
from unittest import mock

from lk import conf, engine


class NearMiss(unittest.TestCase):
    def test_no_source_close_to_sufficient_means_no_second_search(self):
        self.assertFalse(engine.near_miss({"jury": [{"suff": 0.01}, {"suff": 0.10}]}))
        self.assertFalse(engine.near_miss({}))

    def test_a_juror_or_the_combined_sources_close_to_sufficient_allow_it(self):
        self.assertTrue(engine.near_miss({"jury": [{"suff": 0.01}, {"suff": 0.32}]}))
        self.assertTrue(engine.near_miss({"jury": [], "compose_suff": 0.4}))

    def test_the_threshold_is_the_tunable_one(self):
        self.assertTrue(engine.near_miss({"jury": [{"suff": engine.T["recover_suff"]}]}))


class SwitchedOff(unittest.TestCase):
    """The sources /source turned off (~/.config/cos/sources.json) are left out of every search."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.file = os.path.join(self.dir, "sources.json")
        served = {"sources": [{"key": k, "date": ""} for k in ("wp", "so", "ee")]}
        patches = [mock.patch.object(conf, "SOURCES_FILE", self.file),
                   mock.patch.object(engine.net, "d", mock.Mock(call=mock.Mock(return_value=served)))]
        for p in patches: p.start(); self.addCleanup(p.stop)

    def write(self, doc):
        with open(self.file, "w") as f: f.write(doc if isinstance(doc, str) else json.dumps(doc))

    def test_no_file_or_an_unreadable_one_turns_nothing_off(self):
        self.assertEqual(conf.switched_off(), set())
        self.write("{not json")
        self.assertEqual(conf.switched_off(), set())
        self.write({"off": "so"})
        self.assertEqual(conf.switched_off(), set())

    def test_only_known_lookup_sources_count_and_web_tools_are_not_lookup_sources(self):
        self.write({"off": ["so", "web_fetch", "nosuch"]})
        self.assertEqual(conf.switched_off(), {"so"})

    def test_available_leaves_out_a_source_turned_off_even_when_the_scope_names_it(self):
        self.write({"off": ["so"]})
        self.assertEqual(sorted(engine.available()), ["ee", "wp"])
        self.assertEqual(engine.available(["so", "ee"]), ["ee"])

    def test_with_every_source_off_nothing_is_nominated_and_the_reason_is_recorded(self):
        self.write({"off": ["wp", "so", "ee"]})
        trace = {}
        with mock.patch.object(engine.retrieve, "nominate") as nominate:
            self.assertEqual(engine.gather("q", {"sources": ["so"]}, trace), [])
        nominate.assert_not_called()
        self.assertTrue(trace["off"])


if __name__ == "__main__":
    unittest.main()
