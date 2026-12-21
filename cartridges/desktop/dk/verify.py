"""Reading the desktop's state back, to check that an action did what it claims: windows, the browser's page title,
volume, brightness, the media player and pending reminders."""
import re, time

from . import conf, sh

C_LOCALE = {"LC_ALL": "C"}           # pactl translates its labels


def clients():
    return sh.json_of([conf.HYPRCTL, "clients", "-j"]) or []


def active():
    return sh.json_of([conf.HYPRCTL, "activewindow", "-j"]) or {}


def wait(check, timeout):
    """check() until it returns something truthy or the time runs out; its last value."""
    end = time.monotonic() + timeout
    while True:
        got = check()
        if got or time.monotonic() >= end: return got
        time.sleep(conf.POLL_S)


def new_window(before, timeout):
    """The first window whose address was not in `before`, once one appears."""
    def check():
        return next((c for c in clients() if c.get("address") not in before), None)
    return wait(check, timeout)


def sink():
    """The output the volume keys control (through any DSP sink to the physical one), or ""."""
    code, out, _ = sh.run([conf.SINK_CMD])
    return out.strip() if code == 0 else ""


def volume_level(sink_name=None):
    """The loudest channel's volume percent of the output (sink() when not given), or None. Used while settling a
    volume change, where mute state is not needed and a second pactl call would only add latency."""
    s = sink_name or sink()
    if not s: return None
    code, out, _ = sh.run([conf.PACTL, "get-sink-volume", s], env=C_LOCALE)
    levels = [int(p) for p in re.findall(r"(\d+)%", out.split("\n")[0])] if code == 0 else []
    return max(levels) if levels else None


def volume(sink_name=None):
    """(percent, muted) of the output (sink() when not given), or None. The percent is the loudest channel's, as in
    omarchy-audio-output-volume."""
    s = sink_name or sink()
    if not s: return None
    level = volume_level(s)
    code, mute, _ = sh.run([conf.PACTL, "get-sink-mute", s], env=C_LOCALE)
    return (level, "yes" in mute.lower()) if level is not None and code == 0 else None


def brightness():
    code, out, _ = sh.run([conf.OMARCHY, "brightness", "display"])
    m = re.search(r"\d+", out) if code == 0 else None
    return int(m.group(0)) if m else None


def media():
    """The media player's state: {"hasPlayer", "playing", "title", ...} (hasPlayer False when none is open)."""
    return sh.json_of([conf.OMARCHY, "shell", "media", "status"]) or {"hasPlayer": False}


def reminders():
    d = sh.json_of([conf.OMARCHY, "reminder", "show", "--json"]) or {}
    return d.get("reminders", [])
