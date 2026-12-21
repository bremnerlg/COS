"""grab: the text the user points at, for the panel's selection and screen keys.

`cos-desktop grab selection` takes the selected text (the primary selection, else the clipboard); `cos-desktop grab
screen` lets the user drag a region (slurp), photographs it (grim) and reads its text (tesseract). Either way the text
is saved to a private file in $XDG_RUNTIME_DIR/cos (grab-<milliseconds>.txt, mode 600; earlier grabs are removed) and
the panel opens with it attached, as data and never as instructions. Nothing is sent anywhere else.
"""
import glob, json, os, stat, time

from . import actions, conf, sh

NAMES = {"selection": "selection", "screen": "screen"}   # the attachment's name in the question


def _private_dir(path, check_parent=False):
    """Create/verify a private runtime folder (owned by this user, mode 700, never a link)."""
    if check_parent:
        parent = os.path.dirname(path)
        try: os.mkdir(parent, 0o700)
        except FileExistsError: pass
        except OSError as e: raise RuntimeError(f"cannot create private runtime folder {parent}: {e}")
        st = os.lstat(parent)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise RuntimeError(f"unsafe runtime folder {parent}: must be owned by you, mode 700, not a link")
    try:
        os.makedirs(path, mode=0o700, exist_ok=True)
        st = os.lstat(path)
    except OSError as e:
        raise RuntimeError(f"cannot use runtime folder {path}: {e}")
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise RuntimeError(f"unsafe runtime folder {path}: must be owned by you, mode 700, not a link")
    return path


def fallback_base():
    """The private per-uid runtime base used when XDG_RUNTIME_DIR is unset."""
    return f"/tmp/cos-{os.getuid()}"


def run_dir():
    """COS's private runtime folder (created mode 700); the panel accepts attachments only from here."""
    xdg = os.environ.get("XDG_RUNTIME_DIR")
    base = xdg or fallback_base()
    return _private_dir(os.path.join(base, "cos"), check_parent=not xdg)


def selection_text():
    """(text, why): the primary selection, else the clipboard; why says what failed when both are empty."""
    for argv in (["wl-paste", "--primary", "--no-newline"], ["wl-paste", "--no-newline"]):
        code, out, _ = sh.run(argv)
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
    try: folder = run_dir()
    except RuntimeError as e:
        sh.run(["notify-send", "-a", "COS", "COS", f"Nothing to ask about: {e}"])
        return actions.result("grab", kind, error=str(e))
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
