"""grab: the text the user points at, for the panel's selection and screen keys.

`cos-desktop grab selection` takes the selected text (the primary selection, else the clipboard); `cos-desktop grab
screen` lets the user drag a region (slurp), photographs it (grim) and reads its text (tesseract). Either way the text
is saved to a private file in $XDG_RUNTIME_DIR/cos (grab-<milliseconds>.txt, mode 600; earlier grabs are removed) and
the panel opens with it attached, as data and never as instructions. Nothing is sent anywhere else.
"""
import glob, json, os, tempfile, time

from . import actions, conf, sh

NAMES = {"selection": "selection", "screen": "screen"}   # the attachment's name in the question


def run_dir():
    """COS's private runtime folder (created mode 700); the panel accepts attachments only from here."""
    d = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or tempfile.gettempdir(), "cos")
    os.makedirs(d, mode=0o700, exist_ok=True)
    return d


def selection_text():
    """(text, why): the primary selection, else the clipboard; why says what failed when both are empty."""
    for argv in (["wl-paste", "--primary", "--no-newline"], ["wl-paste", "--no-newline"]):
        code, out, err = sh.run(argv)
        if code == 127: return "", "wl-paste is not installed (wl-clipboard)"
        if code == 0 and out.strip(): return out, ""
    return "", "nothing is selected"


def screen_text(folder):
    """(text, why): the text tesseract reads in a region the user drags; Esc in slurp is "no region chosen"."""
    code, geometry, _ = sh.run(["slurp"], timeout=conf.GRAB_TIMEOUT_S)
    if code == 127: return "", "slurp is not installed"
    if code != 0 or not geometry.strip(): return "", "no region chosen"
    png = os.path.join(folder, f"grab-{time.time_ns()}.png")
    try:
        code, _, err = sh.run(["grim", "-g", geometry.strip(), png])
        if code != 0: return "", "grim could not take the picture: " + (err.strip() or f"exit {code}")
        code, out, err = sh.run(["tesseract", png, "stdout"], timeout=conf.GRAB_TIMEOUT_S)
        if code == 127: return "", "tesseract is not installed"
        if code != 0: return "", "tesseract could not read the picture: " + (err.strip().splitlines() or [f"exit {code}"])[-1]
        return (out, "") if out.strip() else ("", "no text found in the region")
    finally:
        if os.path.exists(png): os.remove(png)


def grab(kind):
    """Grab the selection or a screen region's text and open the panel with it attached; a failure is shown as a
    notification, since the key gives no other place to see it. Returns the action result."""
    folder = run_dir()
    text, why = selection_text() if kind == "selection" else screen_text(folder)
    if not text:
        sh.run(["notify-send", "-a", "COS", "COS", f"Nothing to ask about: {why}"])
        return actions.result("grab", kind, error=why)
    for old in glob.glob(os.path.join(folder, "grab-*.txt")): os.remove(old)
    path = os.path.join(folder, f"grab-{time.time_ns() // 1_000_000}.txt")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f: f.write(text[:conf.MAX_GRAB])
    payload = json.dumps({"attach": path, "attachName": NAMES[kind]})
    code, _, err = sh.run(["omarchy-shell", "shell", "summon", conf.PANEL_ID, payload])
    if code != 0:
        return actions.result("grab", kind, error=f"the COS panel did not open: {err.strip() or f'exit {code}'}")
    return actions.result("grab", kind, ok=True, verified=True, observation=f"{len(text)} characters attached in the COS panel")
