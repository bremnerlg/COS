"""grab: the selection or a screen region's text, saved privately and attached in the panel."""
import glob, json, os, stat, unittest
from unittest import mock

from dk import grab
from tests.fake import FakeDesktop


class Grab(FakeDesktop):
    def setUp(self):
        super().setUp()
        self.run = os.path.join(self.dir, "run")
        p = mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": self.run}); p.start(); self.addCleanup(p.stop)
        self.log = os.path.join(self.dir, "calls.log")
        self.tool("omarchy-shell", "")
        self.tool("notify-send", "")

    def tool(self, name, body):
        """a command on PATH for this test that logs its arguments, then runs body"""
        path = os.path.join(self.dir, "bin", name)
        with open(path, "w") as f: f.write(f'#!/bin/sh\necho "{name} $*" >>"{self.log}"\n{body}\n')
        os.chmod(path, 0o755)

    def calls(self):
        with open(self.log) as f: return f.read().splitlines()

    def summoned(self):
        """the payload the panel was summoned with"""
        line = next(l for l in self.calls() if l.startswith("omarchy-shell"))
        return json.loads(line.split("cos.assistant ", 1)[1])

    def test_the_selection_is_saved_privately_and_attached(self):
        self.tool("wl-paste", 'case "$1" in --primary) printf "int x = 1 / 0;";; *) printf "clipboard";; esac')
        old = os.path.join(grab.run_dir(), "grab-1.txt")
        with open(old, "w") as f: f.write("an earlier grab")
        r = grab.grab("selection")
        self.assertTrue(r["ok"], r)
        p = self.summoned()
        self.assertEqual(p["attachName"], "selection")
        self.assertRegex(os.path.basename(p["attach"]), r"^grab-[0-9]+\.txt$")
        with open(p["attach"]) as f: self.assertEqual(f.read(), "int x = 1 / 0;")
        self.assertEqual(stat.S_IMODE(os.stat(p["attach"]).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.dirname(p["attach"])).st_mode), 0o700)
        self.assertEqual(glob.glob(os.path.join(self.run, "cos", "grab-*")), [p["attach"]])   # the earlier grab is gone

    def test_the_clipboard_is_used_when_nothing_is_selected(self):
        self.tool("wl-paste", 'case "$1" in --primary) exit 1;; *) printf "copied text";; esac')
        self.assertTrue(grab.grab("selection")["ok"])
        with open(self.summoned()["attach"]) as f: self.assertEqual(f.read(), "copied text")

    def test_nothing_to_grab_is_a_notification_not_an_empty_panel(self):
        self.tool("wl-paste", "exit 1")
        r = grab.grab("selection")
        self.assertEqual((r["ok"], r["error"]), (False, "nothing is selected"))
        self.assertTrue(any(l.startswith("notify-send") and "nothing is selected" in l for l in self.calls()))
        self.assertFalse(any(l.startswith("omarchy-shell") for l in self.calls()))

    def test_a_screen_region_is_read_with_ocr_and_the_picture_removed(self):
        self.tool("slurp", 'echo "10,20 300x40"')
        self.tool("grim", 'printf png >"$3"')
        self.tool("tesseract", '[ -f "$1" ] && echo "Error: stack overflow in task main"')
        r = grab.grab("screen")
        self.assertTrue(r["ok"], r)
        self.assertIn("grim -g 10,20 300x40", "\n".join(self.calls()))
        p = self.summoned()
        self.assertEqual(p["attachName"], "screen")
        with open(p["attach"]) as f: self.assertEqual(f.read(), "Error: stack overflow in task main\n")
        self.assertEqual(glob.glob(os.path.join(self.run, "cos", "*.png")), [])

    def test_escape_in_the_region_picker_asks_nothing(self):
        self.tool("slurp", "echo selection cancelled >&2; exit 1")
        r = grab.grab("screen")
        self.assertEqual(r["error"], "no region chosen")
        self.assertFalse(any(l.startswith(("grim", "tesseract", "omarchy-shell")) for l in self.calls()))

    def test_an_unsafe_runtime_folder_is_refused(self):
        os.makedirs(os.path.join(self.run, "cos"), exist_ok=True)
        os.chmod(os.path.join(self.run, "cos"), 0o755)
        r = grab.grab("selection")
        self.assertFalse(r["ok"])
        self.assertIn("unsafe runtime folder", r["error"])
        self.assertFalse(any(l.startswith("omarchy-shell") for l in self.calls()))

    def test_without_xdg_runtime_dir_a_private_per_uid_folder_is_used(self):
        import shutil
        base = os.path.join(self.dir, "fallback")
        with mock.patch.dict(os.environ, {}, clear=False), mock.patch.object(grab, "fallback_base", return_value=base):
            os.environ.pop("XDG_RUNTIME_DIR", None)
            d = grab.run_dir()
            self.assertEqual(d, os.path.join(base, "cos"))
            self.assertEqual(stat.S_IMODE(os.stat(base).st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(os.stat(d).st_mode), 0o700)
        shutil.rmtree(base)
        os.mkdir(base, 0o755)
        with mock.patch.dict(os.environ, {}, clear=False), mock.patch.object(grab, "fallback_base", return_value=base):
            os.environ.pop("XDG_RUNTIME_DIR", None)
            with self.assertRaises(RuntimeError): grab.run_dir()


if __name__ == "__main__":
    unittest.main()
