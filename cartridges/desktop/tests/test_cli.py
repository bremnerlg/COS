"""cli: one JSON object per command, exit code 0 only when the action was done and verified."""
import io, json, unittest
from contextlib import redirect_stdout
from unittest import mock

from dk import cli, conf
from tests.fake import FakeDesktop

KEYS = {"ok", "action", "target", "observation", "verified", "needs_confirmation", "error"}


def call(*argv):
    out = io.StringIO()
    with redirect_stdout(out): code = cli.main(list(argv))
    lines = out.getvalue().strip().splitlines()
    return code, json.loads(lines[-1])


class Contract(FakeDesktop):
    def test_route_reports_the_command_without_running_it(self):
        code, r = call("route", "set the volume to 20 percent")
        self.assertEqual(code, 0)
        self.assertTrue(KEYS <= set(r))
        self.assertEqual(r["command"], {"verb": "volume", "value": "20"})
        self.assertEqual(self.calls(), [])

    def test_route_says_no_for_anything_else(self):
        code, r = call("route", "what is the volume of a sphere")
        self.assertEqual(code, 1)
        self.assertFalse(r["ok"])
        self.assertIsNone(r["command"])

    def test_do_routes_and_runs(self):
        self.set_state({"volume": 40})
        code, r = call("do", "louder")
        self.assertEqual(code, 0)
        self.assertTrue(r["verified"])
        self.assertEqual(r["command"]["verb"], "volume")

    def test_direct_verbs_print_the_seven_keys_and_failures_exit_1(self):
        self.set_state({"volume": 40})
        for argv, want in ((("volume", "30"), 0), (("media", "pause"), 1), (("open", "the flux capacitor"), 1),
                           (("search", "--site", "youtube", "lofi"), 1), (("windows",), 0), (("apps",), 0)):
            with self.subTest(argv=argv):
                code, r = call(*argv)
                self.assertTrue(KEYS <= set(r))
                self.assertEqual(code, want)

    def test_usage_errors_and_unknown_commands_are_reported_as_json(self):
        for argv in ((), ("frobnicate",), ("volume",), ("remind", "ten")):
            with self.subTest(argv=argv):
                code, r = call(*argv)
                self.assertEqual(code, 2)
                self.assertFalse(r["ok"])

    def test_outside_hyprland_every_action_is_refused(self):
        with mock.patch.dict("os.environ", {"HYPRLAND_INSTANCE_SIGNATURE": ""}):
            code, r = call("volume", "30")
        self.assertEqual(code, 1)
        self.assertIn("Hyprland", r["error"])


class Ask(FakeDesktop):
    def fake_cos(self, script):
        import os
        path = os.path.join(self.dir, "cos")
        with open(path, "w") as f: f.write("#!/usr/bin/env bash\n" + script + "\n")
        os.chmod(path, 0o755)
        p = mock.patch.object(conf, "COS", path); p.start(); self.addCleanup(p.stop)

    def test_a_desktop_command_is_answered_by_the_desktop(self):
        self.fake_cos('echo "should not run"; exit 1')
        self.set_state({"volume": 40})
        code, r = call("ask", "louder")
        self.assertEqual((code, r["answered_by"]), (0, "desktop"))
        self.assertTrue(r["verified"])

    def test_anything_else_goes_to_the_model_with_its_input_closed(self):
        self.fake_cos('[ -p /dev/stdin ] && { echo "input is an open pipe: Pi would wait" >&2; exit 4; }; echo "A capacitor stores charge, Sir."')
        code, r = call("ask", "what does a capacitor do?")
        self.assertEqual((code, r["answered_by"]), (0, "model"))
        self.assertEqual(r["observation"], "A capacitor stores charge, Sir.")

    def test_a_model_failure_is_reported(self):
        self.fake_cos('echo "model server is down" >&2; exit 3')
        code, r = call("ask", "what does a capacitor do?")
        self.assertEqual(code, 1)
        self.assertIn("model server is down", r["error"])


if __name__ == "__main__":
    unittest.main()
