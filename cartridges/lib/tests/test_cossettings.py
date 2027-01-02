"""Tests for cossettings and bin/cos-settings: the schema is consistent, a bad settings file never breaks a reader,
the environment wins, only changed values are written (at once), and the terminal tool reads and writes the same
file. Run: python -m unittest discover -s tests -t . (in cartridges/lib)."""
import json, os, subprocess, sys, tempfile, unittest

LIB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, LIB)
import cossettings  # noqa: E402

TOOL = os.path.join(LIB, os.pardir, os.pardir, "bin", "cos-settings")


class SchemaTest(unittest.TestCase):
    """The shipped schema itself."""

    def test_every_setting_is_well_formed_and_its_default_is_valid(self):
        schema = cossettings.load_schema()
        groups = {g["id"] for g in schema["groups"]}
        pages = {s["page"] for s in schema["settings"] if s["type"] == "page"}
        ids = [s["id"] for s in schema["settings"]]
        self.assertEqual(len(ids), len(set(ids)), "ids are unique")
        for s in schema["settings"]:
            with self.subTest(s["id"]):
                self.assertIn(s["group"], groups | pages, "its group is a group or a page")
                for field in ("label", "help", "applies"):
                    self.assertTrue(s.get(field), field)
                if s["type"] == "page":
                    self.assertTrue(s.get("page"))
                    continue
                self.assertIn("default", s)
                self.assertTrue(cossettings.validate(s, s["default"]), "the default is allowed")
                if s["type"] == "choice":
                    self.assertEqual(len(s.get("labels", s["values"])), len(s["values"]))


class ValuesTest(unittest.TestCase):
    """Reading and writing values against a temporary settings file."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.file = os.path.join(self.dir, "cos", "settings.json")
        self.schema = cossettings.load_schema()

    def tearDown(self):
        subprocess.run(["rm", "-rf", self.dir], check=True)

    def saved(self):
        """What the settings file holds."""
        with open(self.file) as f:
            return json.load(f)

    def get(self, sid, env=None):
        """The value sid has with this test's file and env (an empty environment by default)."""
        return cossettings.get(sid, self.schema, self.file, env or {})

    def test_defaults_without_a_file_and_after_a_broken_one(self):
        self.assertIs(self.get("interface.slashSettings"), False)
        self.assertEqual(self.get("interface.keys"), "standard")
        self.assertIsNone(self.get("mode.research.thinking"))
        os.makedirs(os.path.dirname(self.file))
        with open(self.file, "w") as f:
            f.write("{not json")
        self.assertEqual(self.get("interface.keys"), "standard")
        self.assertEqual(cossettings.problems(self.schema, self.file), [])

    def test_a_bad_value_or_unknown_id_reads_as_the_default_and_is_reported(self):
        os.makedirs(os.path.dirname(self.file))
        with open(self.file, "w") as f:
            json.dump({"interface.keys": "nano", "mode.quick.temperature": 9, "nope": 1, "memory.notebook": False}, f)
        self.assertEqual(self.get("interface.keys"), "standard")
        self.assertIsNone(self.get("mode.quick.temperature"))
        self.assertIs(self.get("memory.notebook"), False)
        self.assertEqual(sorted(cossettings.problems(self.schema, self.file)), [
            'interface.keys: "nano" is not allowed (the default is used)',
            "mode.quick.temperature: 9 is not allowed (the default is used)",
            "nope: no such setting (ignored)"])

    def test_the_environment_wins_whatever_the_file_says(self):
        cossettings.set_value("memory.notebook", True, self.schema, self.file)
        self.assertIs(self.get("memory.notebook", {"COS_NO_NOTEBOOK": "1"}), False)
        self.assertIs(self.get("memory.notebook", {"COS_NO_NOTEBOOK": "0"}), True)
        self.assertIs(self.get("memory.requestLog", {"COS_REQUEST_LOG": "/tmp/log.jsonl"}), True)
        self.assertIs(self.get("memory.requestLog", {"COS_REQUEST_LOG": "0"}), False)
        self.assertIs(self.get("interface.notes", {"CART_DOCTRINE": ""}), True)     # empty: not set

    def test_none_is_none_where_the_default_is_none_and_the_default_elsewhere(self):
        cossettings.set_value("interface.keys", "vim", self.schema, self.file)
        cossettings.set_value("mode.math.searchCap", 12, self.schema, self.file)
        self.assertEqual(cossettings.set_value("interface.keys", None, self.schema, self.file), "")      # back to standard
        self.assertEqual(cossettings.set_value("mode.math.searchCap", None, self.schema, self.file), "")  # its default is none
        self.assertEqual(self.saved(), {})
        s = cossettings.setting_of("lookup.maxClaims", self.schema)
        self.assertEqual([cossettings.parse_value(s, t) for t in ("", "default", " 7 ")], [None, None, 7])
        with self.assertRaises(ValueError):
            cossettings.parse_value(s, "none")                                      # 12 is its default, not none

    def test_only_changed_values_are_written_at_once_and_reset_removes_them(self):
        self.assertEqual(cossettings.set_value("interface.keys", "vim", self.schema, self.file), "")
        self.assertEqual(cossettings.set_value("mode.math.searchCap", 12, self.schema, self.file), "")
        self.assertEqual(cossettings.set_value("interface.bar", True, self.schema, self.file), "")   # the default: not kept
        self.assertEqual(self.saved(), {"interface.keys": "vim", "mode.math.searchCap": 12})
        self.assertEqual(os.listdir(os.path.dirname(self.file)), ["settings.json"])               # no .tmp left
        self.assertIn("not allowed", cossettings.set_value("interface.keys", "nano", self.schema, self.file))
        self.assertIn("no setting", cossettings.set_value("nope", 1, self.schema, self.file))
        self.assertEqual(cossettings.reset(["interface.keys"], self.schema, self.file), ["interface.keys"])
        self.assertEqual(self.saved(), {"mode.math.searchCap": 12})
        self.assertEqual(cossettings.reset((), self.schema, self.file), ["mode.math.searchCap"])
        self.assertEqual(self.saved(), {})

    def test_the_terminal_tool_reads_and_writes_the_same_file(self):
        env = {**os.environ, "COS_SETTINGS_FILE": self.file}
        env.pop("COS_NO_NOTEBOOK", None)
        run = lambda *a: subprocess.run([sys.executable, TOOL, *a], capture_output=True, text=True, env=env)
        self.assertEqual(run("set", "interface.keys", "emacs").returncode, 0)
        self.assertEqual(run("set", "mode.quick.temperature", "0.4").returncode, 0)
        self.assertEqual(run("set", "memory.notebook", "off").returncode, 0)
        self.assertEqual(self.get("interface.keys"), "emacs")
        self.assertEqual(self.get("mode.quick.temperature"), 0.4)
        self.assertEqual(run("get", "memory.notebook").stdout.strip(), "false")
        listed = run("list", "interface").stdout
        self.assertRegex(listed, r'\* interface\.keys\s+"emacs"')
        self.assertNotIn("memory.notebook", listed)
        self.assertEqual(run("set", "mode.quick.temperature", "none").returncode, 0)
        self.assertIsNone(self.get("mode.quick.temperature"))
        bad = run("set", "interface.keys", "nano")
        self.assertEqual((bad.returncode, bad.stderr.strip()), (1, 'cos-settings: Editing keys: "nano" is not allowed'))
        self.assertEqual(run("check").stdout.strip(), "settings: ok")
        self.assertEqual(run("reset").returncode, 0)
        self.assertEqual(self.saved(), {})


if __name__ == "__main__":
    unittest.main()
