"""Running desktop commands: argument lists only (never a shell), a time limit on each, and capability checks."""
import json, os, shutil, subprocess

from . import conf

SETSID = "setsid"                 # util-linux


def run(argv, timeout=None, env=None, cwd=None):
    """(exit code, stdout, stderr); a missing command is exit code 127 and a timeout 124, never an exception.
    env adds variables to the current environment. Input is always closed: Pi, for one, waits for it otherwise."""
    try:
        p = subprocess.run(argv, capture_output=True, text=True, timeout=timeout or conf.COMMAND_TIMEOUT_S,
                           stdin=subprocess.DEVNULL, env={**os.environ, **env} if env else None, cwd=cwd)
        return p.returncode, p.stdout, p.stderr
    except FileNotFoundError:
        return 127, "", f"{argv[0]}: not found"
    except subprocess.TimeoutExpired:
        return 124, "", f"{argv[0]}: no answer within {timeout or conf.COMMAND_TIMEOUT_S:.0f} s"


def json_of(argv):
    """The command's output parsed as JSON, or None."""
    code, out, _ = run(argv)
    if code != 0: return None
    try:
        return json.loads(out)
    except ValueError:
        return None


def launch(argv):
    """Start a program that keeps running (an app, a browser) in a session of its own, without waiting for it:
    `setsid -f` forks it off and returns at once. Its output goes nowhere: a captured pipe would stay open as long as
    the app runs. False if the program is missing (setsid itself cannot tell)."""
    if not have(argv[0]) or not have(SETSID): return False
    try:
        return subprocess.run([SETSID, "-f", *argv], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=conf.COMMAND_TIMEOUT_S).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def have(cmd):
    return shutil.which(cmd) is not None


def missing_desktop():
    """Why the desktop tools cannot run here ("" when they can): they need a Hyprland session with Omarchy."""
    if not os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"): return "not in a Hyprland session"
    for cmd in (conf.HYPRCTL, conf.OMARCHY):
        if not have(cmd): return f"{cmd} is not installed"
    return ""
