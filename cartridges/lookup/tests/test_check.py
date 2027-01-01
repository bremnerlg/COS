"""check and the strictness levels: each claim of a reply verified on its own (a fake model and fake search results,
no services), independent sources counted by family and title, the conversation's own results counted once, a
contradiction winning, and the levels changing only what they name (Medium is the tuned values themselves)."""
import os, unittest
from unittest import mock

from lk import check, conf

BAIKAL = {"src": "wp", "p": "Lake_Baikal#3", "t": "Lake Baikal", "h": "Depth", "k": "prose", "x": "Lake Baikal is 1,642 m deep.", "score": 1.0}
BAIKAL2 = dict(BAIKAL, p="Lake_Baikal#9", h="Geography")                     # the same page again: not independent
RUSSIA = {"src": "wp", "p": "Lakes_of_Russia#1", "t": "Lakes of Russia", "h": "Deepest", "k": "prose", "x": "Baikal, 1,642 m, is the deepest.", "score": 0.9}
WRONG = {"src": "wp", "p": "Trivia#2", "t": "Trivia", "h": "Lakes", "k": "prose", "x": "Lake Baikal is 900 m deep.", "score": 0.5}


def fake(claims, pages):
    """Patches for check: the model lists claims and says Yes when the sentences hold the claim's number; the search
    gives each claim its own passages."""
    def yes(system, user):
        claim = user.rsplit("Claim: ", 1)[1].split("\n")[0]
        num = next((w for w in claim.split() if any(ch.isdigit() for ch in w)), "")
        body = user.rsplit("Claim: ", 1)[0]
        if "contradicts" in user: return 1.0 if "900 m deep" in body and "m deep" in claim else 0.0   # another depth
        return 1.0 if num and num in body else 0.0
    return [mock.patch.object(check.llm, "ask", lambda *a, **k: {"claims": claims}),
            mock.patch.object(check.llm, "yes", yes),
            mock.patch.object(check.planner, "make", lambda q, scope=None: {"sources": ["wp"], "kind": "fact"}),
            mock.patch.object(check.engine, "gather", lambda q, pl, trace: ["page"] if pages.get(q) else []),
            mock.patch.object(check.engine, "evidence_for", lambda q, pl, cands, trace: pages[q])]


class Check(unittest.TestCase):
    def run_check(self, claims, pages, extra=()):
        ps = fake(claims, pages)
        with ps[0], ps[1], ps[2], ps[3], ps[4]:
            return check.check("the reply", extra=extra)

    def test_verdicts_count_independent_pages_only(self):
        c1, c2, c3 = "Lake Baikal is 1,642 m deep.", "Lake Baikal holds 23,615 km3 of water.", "Baikal is 1,642 m deep (one page)."
        r = self.run_check([c1, c2, c3], {c1: [BAIKAL, RUSSIA], c2: [BAIKAL], c3: [BAIKAL, BAIKAL2]})
        self.assertEqual([c["verdict"] for c in r["claims"]], ["confirmed", "unsupported", "single source"])
        self.assertEqual([s["ref"] for s in r["claims"][0]["support"]], ["wp:Lake_Baikal#3", "wp:Lakes_of_Russia#1"])
        self.assertEqual(r["counts"], {"confirmed": 1, "single source": 1, "unsupported": 1, "conflict": 0})

    def test_a_contradicting_source_makes_a_conflict(self):
        c = "Lake Baikal is 1,642 m deep."
        r = self.run_check([c], {c: [BAIKAL, WRONG]})
        self.assertEqual(r["claims"][0]["verdict"], "conflict")
        self.assertEqual([s["t"] for s in r["claims"][0]["against"]], ["Trivia"])

    def test_the_conversations_results_count_once_and_not_for_a_page_already_counted(self):
        c = "Lake Baikal is 1,642 m deep."
        r = self.run_check([c], {c: [BAIKAL]}, extra=["ANSWER: 1,642 m [1] Wikipedia: Encyclopaedia of Lakes"])
        self.assertEqual((r["claims"][0]["verdict"], r["claims"][0]["extra"]), ("confirmed", True))
        r = self.run_check([c], {c: [BAIKAL]}, extra=["ANSWER: 1,642 m [1] Wikipedia: Lake Baikal"])   # the same page
        self.assertEqual(r["claims"][0]["verdict"], "single source")

    def test_no_claims_and_duplicates(self):
        self.assertEqual(self.run_check([], {})["claims"], [])
        with mock.patch.object(check.llm, "ask", lambda *a, **k: {"claims": ["A is 1.", "a is 1.", " "]}):
            self.assertEqual(check.claims_of("x"), ["A is 1."])
        with mock.patch.object(check.llm, "ask", lambda *a, **k: None):           # cut off: nothing to check
            self.assertEqual(check.claims_of("x"), [])


class Levels(unittest.TestCase):
    def test_medium_is_the_tuned_values_and_the_others_change_only_what_they_name(self):
        self.assertEqual(conf.LEVELS["medium"], {})
        self.assertEqual(conf.LEVELS["off"], {})
        for level, changes in conf.LEVELS.items():
            self.assertTrue(set(changes) <= set(conf.T), level)
        self.assertLess(conf.LEVELS["low"]["pages"], conf.LEVELS["absolute"]["pages"])
        self.assertGreater(conf.LEVELS["low"]["recover_suff"], 1.0)             # Low never searches a second time

    def test_the_level_comes_from_the_environment_then_options_else_medium(self):
        with mock.patch.dict(os.environ, {"LOOKUP_STRICTNESS": "absolute"}): self.assertEqual(conf.strictness(), "absolute")
        with mock.patch.dict(os.environ, {"LOOKUP_STRICTNESS": "extreme"}): self.assertEqual(conf.strictness(), "medium")
        with mock.patch.dict(os.environ, {"LOOKUP_STRICTNESS": ""}), mock.patch.object(conf.cossettings, "get", lambda sid: "low"):
            self.assertEqual(conf.strictness(), "low")
        with mock.patch.dict(os.environ, {"LOOKUP_STRICTNESS": ""}), mock.patch.object(conf.cossettings, "get", lambda sid: None):
            self.assertEqual(conf.strictness(), "medium")
