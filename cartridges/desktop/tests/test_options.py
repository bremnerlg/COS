"""Tests for dk/options.py (cos-desktop options): the settings snapshot the COS panel draws, and the changes it asks for,
on scratch files with the real schema. Run: cd cartridges/desktop && python3 -m unittest tests.test_options"""
import json, os, shutil, tempfile, unittest
from unittest import mock

from dk import options


def load(path):
    """A JSON file's content."""
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


class Options(unittest.TestCase):
    """The snapshot and each change, against scratch copies of every file options.files() names."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="cos-options-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        d = lambda *p: os.path.join(self.dir, *p)
        self.f = dict(options.files(), settings=d("settings.json"), pi_settings=d("agent", "settings.json"),
                      pi_models=d("agent", "models.json"), agent=d("agent.json"), used=d("state", "options-used"),
                      speed=d("state", "speed.json"), running=d("state", "profile"))
        os.makedirs(d("agent")); os.makedirs(d("state")); os.makedirs(d("pulls"))
        self.pulls = d("pulls")
        p = mock.patch.object(options.coshf, "PULLS_DIR", self.pulls)             # where coshf reads downloads
        p.start()
        self.addCleanup(p.stop)
        models = {"providers": {"local": {"models": [{"id": "qwen3.5-4b", "name": "C3P0 (Normal)"},
                                                     {"id": "qwen3.5-4b-uabl", "name": "Skynet (Ultra-abliterated)"}]}}}
        self.write("pi_models", models)
        self.write("pi_settings", {"defaultProvider": "local", "defaultModel": "qwen3.5-4b", "theme": "mine"})
        # the variables that force a setting, unset for the test (restored after it)
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        schema = load(self.f["schema"])
        for s in schema["settings"]:
            os.environ.pop((s.get("env") or {}).get("name", "") or "-", None)

    def write(self, key, value):
        """Write one of the scratch files as JSON."""
        with open(self.f[key], "w", encoding="utf-8") as fh:
            json.dump(value, fh)

    def row(self, sid):
        """A setting of the snapshot by id."""
        return next(s for s in options.snapshot(self.f)["settings"] if s["id"] == sid)

    def test_the_snapshot_has_every_group_setting_assistant_and_default(self):
        snap = options.snapshot(self.f)
        self.assertEqual([g["id"] for g in snap["groups"]][:2], ["assistant", "lookup"])
        self.assertEqual(self.row("lookup.strictness")["value"], "medium")
        self.assertFalse(self.row("lookup.strictness")["changed"])
        self.assertEqual([(a["ref"], a["name"]) for a in snap["assistants"]], [("local/qwen3.5-4b", "C3P0"), ("local/qwen3.5-4b-uabl", "Skynet")])
        self.assertEqual((snap["defaultModel"], snap["thinking"], snap["used"], snap["chips"]), ("qwen3.5-4b", "", False, []))
        self.assertIn("models.hf", snap["inCos"])                       # built by COS: opened there
        self.assertNotIn("assistant.default", snap["inCos"])            # built here
        self.assertNotIn("assistant.modes", snap["inCos"])              # a group of settings: drawn by the panel

    def test_a_name_in_agent_json_is_the_assistants_name(self):
        self.write("agent", {"names": {"qwen3.5-4b": "Mother"}})
        self.assertEqual(options.assistants(self.f)[0]["name"], "Mother")

    def test_set_saves_a_value_and_empty_puts_back_the_default_or_none(self):
        self.assertEqual(options.set_value("lookup.maxClaims", "20", self.f), "")
        self.assertEqual((self.row("lookup.maxClaims")["value"], self.row("lookup.maxClaims")["changed"]), (20, True))
        self.assertEqual(options.set_value("lookup.maxClaims", "", self.f), "")
        self.assertEqual((self.row("lookup.maxClaims")["value"], self.row("lookup.maxClaims")["changed"]), (12, False))
        self.assertEqual(options.set_value("mode.quick.temperature", "0.4", self.f), "")
        self.assertEqual(options.set_value("mode.quick.temperature", "null", self.f), "")
        self.assertIsNone(self.row("mode.quick.temperature")["value"])
        self.assertTrue(options.set_value("lookup.maxClaims", "500", self.f))          # out of range: why not
        self.assertIn("not a value", options.set_value("lookup.maxClaims", "{", self.f))
        self.assertIn("no setting", options.set_value("models.hf", '"x"', self.f))      # a page is not a value
        self.assertEqual(load(self.f["settings"]), {})                      # nothing refused was written

    def test_a_setting_a_variable_decides_is_locked_and_not_changed(self):
        os.environ["CART_DOCTRINE"] = "0"
        self.assertEqual(self.row("interface.notes")["forced"], "CART_DOCTRINE")
        self.assertIn("CART_DOCTRINE", options.set_value("interface.notes", "true", self.f))

    def test_reset_puts_back_what_was_changed_and_says_how_many(self):
        options.set_value("lookup.maxClaims", "20", self.f)
        options.set_value("interface.hints", "false", self.f)
        self.assertEqual(options.command(["reset", "lookup.maxClaims"], self.f), ("", "1 setting back to the default."))
        self.assertEqual(options.command(["reset"], self.f), ("", "1 setting back to the default."))
        self.assertEqual(options.command(["reset"], self.f), ("", "Everything was at its default already."))

    def test_assistant_and_thinking_change_pis_defaults_keeping_the_rest(self):
        self.assertEqual(options.command(["assistant", "local/qwen3.5-4b-uabl"], self.f), ("", ""))
        self.assertEqual(options.command(["thinking", "high"], self.f), ("", ""))
        pi = load(self.f["pi_settings"])
        self.assertEqual(pi, {"defaultProvider": "local", "defaultModel": "qwen3.5-4b-uabl", "theme": "mine", "defaultThinkingLevel": "high"})
        self.assertIn("no assistant", options.command(["assistant", "local/nope"], self.f)[0])
        self.assertIn("no thinking level", options.command(["thinking", "max"], self.f)[0])
        self.assertIn("usage", options.command(["set", "only-one"], self.f)[0])

    def test_used_marks_the_bar_as_used(self):
        self.assertEqual(options.command(["used"], self.f), ("", ""))
        self.assertTrue(options.snapshot(self.f)["used"])

    def test_chips_a_download_running_and_a_slow_assistant(self):
        self.write_pull("a", {"state": "running", "done": 30, "total": 100, "pid": os.getpid()})
        self.write_pull("b", {"state": "done", "done": 100, "total": 100})
        self.write_pull("c", {"state": "running", "done": 1, "total": 100, "pid": 2 ** 22 + 1})   # its worker is gone
        with open(self.f["running"], "w") as fh:
            fh.write("uabl\n")
        self.write("speed", {"uabl": {"speeds": [10, 12, 14]}})
        self.assertEqual(options.chips(self.f), [{"id": "models.hf", "text": "↓ 30%"}, {"id": "models.server", "text": "Skynet: 12 tok/s"}])
        self.write("speed", {"uabl": {"speeds": [10, 12]}})                           # too few replies measured
        self.assertEqual([c["id"] for c in options.chips(self.f)], ["models.hf"])
        self.write("speed", {"uabl": {"speeds": [30, 31, 32]}})                       # fast enough
        self.assertEqual([c["id"] for c in options.chips(self.f)], ["models.hf"])

    def write_pull(self, name, value):
        """One download's progress file."""
        with open(os.path.join(self.pulls, name + ".json"), "w") as fh:
            json.dump(value, fh)


if __name__ == "__main__":
    unittest.main()
