"""Training's settings from Options (Options › Training & evaluation; cartridges/lib/settings.json is the schema and
cossettings reads it): whether a run evaluates its adapter, which checks the evaluation runs, their thresholds,
whether an adapter that did not pass may be deployed, and how many examples a synthesis asks for. A missing or broken
settings file gives the defaults, which are COS's behaviour without one (evalgate.THRESHOLDS, synth.DEFAULT_COUNT).
"""
import os, sys

from . import paths

LIB = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "lib")
sys.path.insert(0, LIB)
import cossettings  # noqa: E402

CHECKS = ("preference", "refusals", "kl", "capability", "persona")      # evalgate's names for the checks
CHECK_SETTING = {"preference": "training.check.preference", "refusals": "training.check.refusals",
                 "kl": "training.check.drift", "capability": "training.check.capability", "persona": "training.check.persona"}
THRESHOLD_SETTING = {"min_win_rate": "training.minWinRate", "refusal_tolerance": "training.refusalTolerance",
                     "max_kl": "training.maxKl", "capability_tolerance": "training.capabilityTolerance"}
DEPLOY_POLICIES = ("ask", "allow", "block")


def value(sid):
    """One setting's value (its default when the file does not set a valid one)."""
    return cossettings.get(sid, path=paths.SETTINGS)


def checks_off():
    """The checks Options turns off, by evalgate's names (persona is off too when capability is, as it runs with it)."""
    off = {c for c in CHECKS if value(CHECK_SETTING[c]) is False}
    if "capability" in off: off.add("persona")
    return off


def thresholds(base):
    """evalgate's thresholds with the ones Options sets: base (THRESHOLDS) with each setting's value over it."""
    t = dict(base)
    for key, sid in THRESHOLD_SETTING.items():
        v = value(sid)
        if v is not None: t[key] = v
    return t


def evaluate_after():
    """Whether a run evaluates the adapter it trained."""
    return value("training.evaluate") is not False


def deploy_policy():
    """What deploying an adapter that did not pass does: "ask" (needs force), "allow" or "block"."""
    v = value("training.deployUnpassed")
    return v if v in DEPLOY_POLICIES else "ask"


def synth_count(default):
    """How many examples a synthesis asks for when the person names no number."""
    v = value("training.synthCount")
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else default
