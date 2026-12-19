"""route: the reflex router turns a whole utterance into one command, or nothing. Uses eval/route.tsv."""
import json, os, re, unittest

from dk import apps, route
from tests.fake import FakeDesktop

TSV = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "eval", "route.tsv")


def cases():
    with open(TSV, encoding="utf8") as f: lines = f.read().splitlines()
    for line in lines:
        if line.startswith("#") or not line.strip(): continue
        text, verb, slots = (line.split("\t") + [""] * 3)[:3]
        yield text, verb, dict(kv.split("=", 1) for kv in slots.split(";") if kv)


class Router(FakeDesktop):
    def known(self, target):
        return apps.resolve(target)[0] is not None

    def test_every_case_in_the_route_eval(self):
        for text, verb, slots in cases():
            with self.subTest(text=text):
                got = route.route(text, self.known)
                if verb == "-":
                    self.assertIsNone(got)
                    continue
                self.assertIsNotNone(got)
                self.assertEqual(got["verb"], verb)
                for k, v in slots.items(): self.assertEqual(str(got[k]), v, k)

    def test_every_routed_case_passes_the_cartridge_triggers(self):
        # Pi's reflex asks the router only about messages a trigger matches: a command the triggers miss never runs there
        with open(os.path.join(os.path.dirname(TSV), "..", "cartridge.json"), encoding="utf8") as f:
            cues = [re.compile(t, re.I) for t in json.load(f)["triggers"]]
        for text, verb, _ in cases():
            if verb != "-":
                with self.subTest(text=text):
                    self.assertTrue(any(c.search(text) for c in cues))

    def test_the_eval_has_enough_negatives(self):
        all_cases = list(cases())
        self.assertGreaterEqual(len(all_cases), 60)
        self.assertGreaterEqual(sum(1 for _, v, _ in all_cases if v == "-"), 20)

    def test_an_ambiguous_or_unknown_app_is_not_routed(self):
        self.assertIsNone(route.route("open google", self.known))           # Google Maps and Google Photos
        self.assertIsNone(route.route("open the flux capacitor", self.known))

    def test_google_followed_by_an_app_name_is_not_a_web_search(self):
        self.assertIsNone(route.route("google maps", self.known))

    def test_out_of_range_values_are_not_routed(self):
        self.assertIsNone(route.route("set the volume to 250 percent", self.known))
        self.assertIsNone(route.route("remind me in 9000 hours to sleep", self.known))


if __name__ == "__main__":
    unittest.main()
