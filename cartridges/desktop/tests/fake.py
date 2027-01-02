"""Test helper: a temporary fake desktop (stub commands on PATH, fixture .desktop files) and short time limits."""
import fcntl, json, os, shutil, tempfile, unittest
from unittest import mock

from dk import conf

HERE = os.path.dirname(os.path.abspath(__file__))
COMMANDS = ("hyprctl", "omarchy", "uwsm-app", "omarchy-audio-output-volume", "omarchy-audio-output-sink", "pactl")
SHORT = {"WINDOW_TIMEOUT_S": 1.5, "PAGE_TIMEOUT_S": 1.5, "MEDIA_SETTLE_S": 1.0, "POLL_S": 0.05}   # room for a loaded machine

ENTRIES = {
    "org.gnome.Nautilus.desktop": "Name=Files\nKeywords=folder;manager;explore;\nExec=nautilus --new-window\nStartupWMClass=org.gnome.Nautilus\n",
    "spotify.desktop": "Name=Spotify\nExec=spotify %U\nStartupWMClass=spotify\n",
    "YouTube.desktop": "Name=YouTube\nExec=omarchy-launch-webapp https://youtube.com/\nStartupWMClass=chrome-youtube.com__-Default\n",
    "Google Maps.desktop": "Name=Google Maps\nExec=omarchy-launch-webapp https://maps.google.com\n",
    "Google Photos.desktop": "Name=Google Photos\nExec=omarchy-launch-webapp https://photos.google.com\n",
    "firefox.desktop": "Name=Firefox\nExec=firefox %u\nStartupWMClass=firefox\n",
    "chromium.desktop": "Name=Chromium\nExec=chromium %U\nStartupWMClass=chromium\n",
    "Discord.desktop": "Name=Discord\nExec=omarchy-launch-webapp https://discord.com/channels/@me\n",
    "X.desktop": "Name=X\nExec=omarchy-launch-webapp https://x.com/\nStartupWMClass=chrome-x.com__-Default\n",
    "HEY.desktop": "Name=HEY\nExec=omarchy-webapp-handler-hey %u\nStartupWMClass=chrome-app.hey.com__-Default\n",
    "org.gnome.Calculator.desktop": "Name=Calculator\nExec=gnome-calculator\n",
    "hidden-helper.desktop": "Name=Hidden Helper\nExec=helper\nNoDisplay=true\n",
    "settings-link.desktop": "Type=Link\nName=Settings Link\nURL=https://example.com\n",
}


class FakeDesktop(unittest.TestCase):
    """Each test gets its own state folder, stub commands first on PATH, and fixture apps in XDG_DATA_HOME."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="dk-test-")
        self.addCleanup(shutil.rmtree, self.dir)
        bin_dir, state = os.path.join(self.dir, "bin"), os.path.join(self.dir, "state")
        apps = os.path.join(self.dir, "data", "applications")
        for d in (bin_dir, state, apps): os.makedirs(d)
        for c in COMMANDS: os.symlink(os.path.join(HERE, "stub_cmd.py"), os.path.join(bin_dir, c))
        for name, body in ENTRIES.items():
            kind = "" if body.startswith("Type=") else "Type=Application\n"
            with open(os.path.join(apps, name), "w") as f: f.write(f"[Desktop Entry]\n{kind}{body}")
        env = {"PATH": bin_dir + os.pathsep + os.environ.get("PATH", ""), "DK_STUB_STATE": state,
               "XDG_DATA_HOME": os.path.join(self.dir, "data"), "XDG_DATA_DIRS": os.path.join(self.dir, "none"),
               "HYPRLAND_INSTANCE_SIGNATURE": "test"}
        p = mock.patch.dict(os.environ, env)
        p.start(); self.addCleanup(p.stop)
        for k, v in SHORT.items():
            p = mock.patch.object(conf, k, v)
            p.start(); self.addCleanup(p.stop)
        p = mock.patch.object(conf, "COS_CHAT", os.path.join(self.dir, "no-cos-chat"))   # never the installed one
        p.start(); self.addCleanup(p.stop)
        self.state_file = os.path.join(state, "state.json")
        self.set_state({})

    def install_command(self, name):
        """a command that exists only for this test (e.g. Omarchy's upstream omarchy-agent-computer)"""
        os.symlink(os.path.join(HERE, "stub_cmd.py"), os.path.join(self.dir, "bin", name))

    def set_state(self, st):
        """Replace the fake desktop's state, under the lock its commands hold (stub_cmd.py)."""
        with open(self.state_file + ".lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with open(self.state_file + ".tmp", "w") as f: json.dump(st, f)
            os.replace(self.state_file + ".tmp", self.state_file)

    def state(self):
        """The fake desktop's state, read under the same lock."""
        with open(self.state_file + ".lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with open(self.state_file) as f: return json.load(f)

    def calls(self):
        p = os.path.join(os.environ["DK_STUB_STATE"], "calls.log")
        if not os.path.exists(p): return []
        with open(p) as f: return [json.loads(l) for l in f]
