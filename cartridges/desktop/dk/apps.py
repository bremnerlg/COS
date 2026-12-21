"""Installed applications, read from the .desktop entries in the XDG data folders, and resolved by name.

A name resolves to one app or to none: an ambiguous name returns the candidates and no app, so nothing is ever
launched on a guess."""
import functools, os, re
from dataclasses import dataclass, field

from . import conf

WEBAPP_LAUNCHERS = ("omarchy-launch-webapp", "omarchy-webapp-handler-")   # HEY and Zoom start through a handler
FILLER = re.compile(r"^(the|my)\s+|\s+(app|application|program|window)$")


@dataclass
class App:
    id: str                       # desktop entry id, e.g. "spotify.desktop"
    name: str
    exec: str = ""
    wmclass: str = ""
    keywords: list = field(default_factory=list)
    webapp: bool = False

    @property
    def stem(self):
        """the id without ".desktop" (for example org.gnome.Nautilus)"""
        return self.id[:-len(".desktop")] if self.id.endswith(".desktop") else self.id

    @functools.cached_property
    def norm_name(self):
        return norm(self.name)

    @functools.cached_property
    def keyword_words(self):
        return set(" ".join(norm(k) for k in self.keywords).split())

    @functools.cached_property
    def aliases(self):
        """the names the app also answers to: its id's last part and its program's name"""
        prog = os.path.basename(self.exec.split()[0]) if self.exec else ""
        return frozenset({norm(self.stem.split(".")[-1]), norm(self.stem)} | ({norm(prog)} if prog and not self.webapp else set()))


def norm(s):
    s = re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()
    while True:
        t = FILLER.sub("", s).strip()
        if t == s: return s
        s = t


def data_dirs():
    home = os.environ.get("XDG_DATA_HOME") or os.path.join(conf.HOME, ".local", "share")
    rest = os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share"
    return [home] + [d for d in rest.split(":") if d]


def parse(path):
    """The app an entry describes, or None for hidden entries, links and anything that is not an application."""
    keys, section = {}, ""
    try:
        with open(path, encoding="utf8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if line.startswith("["): section = line; continue
                if section != "[Desktop Entry]" or "=" not in line: continue
                k, v = line.split("=", 1)
                keys.setdefault(k.strip(), v.strip())
    except OSError:
        return None
    if keys.get("Type") != "Application" or not keys.get("Name"): return None
    if keys.get("NoDisplay", "").lower() == "true" or keys.get("Hidden", "").lower() == "true": return None
    ex = keys.get("Exec", "")
    return App(id=os.path.basename(path), name=keys["Name"], exec=ex, wmclass=keys.get("StartupWMClass", ""),
               keywords=[k for k in keys.get("Keywords", "").split(";") if k], webapp=ex.startswith(WEBAPP_LAUNCHERS))


def index():
    """Every visible app; an entry in an earlier data folder hides one with the same id in a later folder. Read once per
    set of data folders for the life of the process (a command reads it several times)."""
    return _index(tuple(data_dirs()))


@functools.lru_cache(maxsize=4)
def _index(dirs):
    seen = {}
    for d in dirs:
        apps_dir = os.path.join(d, "applications")
        try:
            names = sorted(os.listdir(apps_dir))
        except OSError:
            continue
        for n in names:
            if n.endswith(".desktop") and n not in seen:
                seen[n] = parse(os.path.join(apps_dir, n))
    return [a for a in seen.values() if a]


def resolve(name, items=None):
    """(app, []) for one clear match; (None, candidates) when several apps fit; (None, []) when none does.
    Tried in order: the exact name, an id or program name, then names starting with the words, then keywords."""
    q = norm(name)
    if not q: return None, []
    items = index() if items is None else items
    tiers = (                               # tried lazily: most names stop at the first
        lambda a: a.norm_name == q,
        lambda a: q in a.aliases,
        lambda a: a.norm_name.startswith(q),
        lambda a: all(w in a.keyword_words for w in q.split()),
    )
    for fits in tiers:
        found = [a for a in items if fits(a)]
        if len(found) == 1: return found[0], []
        if len(found) > 1: return None, found[:conf.MAX_CANDIDATES]
    return None, []


def known(name):
    """name is exactly one installed app: what "open X" and "switch to X" need to route."""
    return resolve(name)[0] is not None
