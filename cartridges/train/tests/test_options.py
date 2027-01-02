"""options: training's settings from Options read with their defaults when no settings file says otherwise (COS's
behaviour without one), each check and threshold from the file, a bad value read as its default."""
import json

from ct import evalgate, options, paths, synth
from tests.base import TrainCase


def write_settings(values):
    """Write the person's settings file (only what differs from the defaults)."""
    with open(paths.SETTINGS, "w") as f: json.dump(values, f)


class Options(TrainCase):
    def test_the_example_counts_are_the_schemas(self):
        s = options.cossettings.setting_of("training.synthCount")
        self.assertEqual((s["default"], s["max"], s["min"]), (synth.DEFAULT_COUNT, synth.MAX_COUNT, 1))

    def test_without_a_settings_file_the_defaults_are_cos_as_it_is(self):
        self.assertEqual(options.checks_off(), set())
        self.assertEqual(options.thresholds(evalgate.THRESHOLDS), evalgate.THRESHOLDS)
        self.assertTrue(options.evaluate_after())
        self.assertEqual(options.deploy_policy(), "ask")
        self.assertEqual(options.synth_count(synth.DEFAULT_COUNT), 3)

    def test_the_settings_file_turns_checks_off_and_sets_thresholds(self):
        write_settings({"training.check.drift": False, "training.check.capability": False, "training.maxKl": 0.2,
                        "training.minWinRate": 0.6, "training.deployUnpassed": "block", "training.synthCount": 5,
                        "training.evaluate": False, "training.refusalTolerance": "lots"})
        self.assertEqual(options.checks_off(), {"kl", "capability"})
        self.assertEqual(evalgate.skip_set(options.checks_off()), {"kl", "capability", "persona"})   # persona runs with capability
        t = options.thresholds(evalgate.THRESHOLDS)
        self.assertEqual((t["max_kl"], t["min_win_rate"], t["refusal_tolerance"]), (0.2, 0.6, 1))   # a bad value: default
        self.assertFalse(options.evaluate_after())
        self.assertEqual(options.deploy_policy(), "block")
        self.assertEqual(options.synth_count(synth.DEFAULT_COUNT), 5)
