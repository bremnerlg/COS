"""cossettings: COS's settings for its Python commands, the twin of pi-agent/extensions/options/settings.ts.

The schema (settings.json beside this file) lists every setting with its type, values and default; the person's
changes are kept in ~/.config/cos/settings.json (COS_SETTINGS_FILE moves it), which holds only the values that differ
from the defaults. A value is always valid: a missing or broken file, an unknown id or a value the schema does not
allow reads as the default, so a bad settings file never breaks a command (problems() names the bad entries). A
setting with an environment variable (its schema "env") follows that variable whenever it is set. The file is written
beside itself and renamed, so a reader never sees half of it.

Standard library only, so every command can import it before COS's Python environment exists (as cosplat).
"""
import json, math, os

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA_FILE = os.environ.get("COS_SETTINGS_SCHEMA") or os.path.join(HERE, "settings.json")
SETTINGS_FILE = os.environ.get("COS_SETTINGS_FILE") or os.path.join(os.path.expanduser("~"), ".config", "cos", "settings.json")
TYPES = ("toggle", "choice", "number", "text", "page")
MAX_TEXT = 500                     # the longest text value kept


def _read_json(path):
    """The JSON a file holds, or None when it is missing or is not JSON."""
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def load_schema(path=None):
    """The schema: {"groups": [...], "settings": [...]}; empty lists when the file is missing or broken."""
    doc = _read_json(path or SCHEMA_FILE)
    doc = doc if isinstance(doc, dict) else {}
    settings = [s for s in doc.get("settings") or [] if isinstance(s, dict) and isinstance(s.get("id"), str) and s.get("type") in TYPES]
    return {"groups": doc.get("groups") or [], "settings": settings}


def setting_of(sid, schema=None):
    """The setting sid names, or None for an unknown id."""
    return next((s for s in (schema or load_schema())["settings"] if s["id"] == sid), None)


def validate(s, value):
    """True when value is one setting s allows (None only where the default is None)."""
    if value is None:
        return "default" in s and s["default"] is None
    t = s["type"]
    if t == "toggle":
        return isinstance(value, bool)
    if t == "choice":
        return isinstance(value, str) and value in (s.get("values") or [])
    if t == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            return False
        return (s.get("min") is None or value >= s["min"]) and (s.get("max") is None or value <= s["max"])
    if t == "text":
        return isinstance(value, str) and len(value) <= MAX_TEXT
    return False


def stored(path=None):
    """The values saved in the settings file (valid or not): {id: value}; empty when it is missing or broken."""
    doc = _read_json(path or SETTINGS_FILE)
    return doc if isinstance(doc, dict) else {}


def env_value(s, env=None):
    """The value an environment variable forces on s, or None when it has no variable or the variable is not set."""
    e = s.get("env")
    if not e:
        return None
    v = (os.environ if env is None else env).get(e["name"])
    if v is None or v == "":
        return None
    return v != e["off"]


def get(sid, schema=None, path=None, env=None):
    """A setting's value: the environment's when it forces one, else the saved value when valid, else the default.
    None for an unknown id."""
    s = setting_of(sid, schema or load_schema())
    if not s:
        return None
    forced = env_value(s, env)
    if forced is not None:
        return forced
    v = stored(path).get(sid)
    return v if v is not None and validate(s, v) else s.get("default")


def _write(values, schema, path):
    """Write values at once (beside the file, then renamed), without those equal to their default."""
    def kept(sid, v):
        s = setting_of(sid, schema)
        return not s or v != s.get("default")                       # an unknown id is kept (a newer COS's)
    out = {k: values[k] for k in sorted(values) if kept(k, values[k])}
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(json.dumps(out, indent=1) + "\n")
    os.replace(tmp, path)


def set_value(sid, value, schema=None, path=None):
    """Save a setting's value; None is "none" where the default is None, else the default (the saved value goes).
    Returns "" when saved, else why not."""
    schema = schema or load_schema()
    s = setting_of(sid, schema)
    if not s:
        return f"no setting called {sid}"
    if value is None:
        value = s.get("default")
    if not validate(s, value):
        return f"{s['label']}: {json.dumps(value)} is not allowed"
    _write({**stored(path), sid: value}, schema, path or SETTINGS_FILE)
    return ""


def reset(ids=(), schema=None, path=None):
    """Put settings back to their defaults (every known one when ids is empty). Returns the ids that had a value."""
    schema = schema or load_schema()
    values = stored(path)
    gone = [k for k in values if (k in ids if ids else setting_of(k, schema))]
    if gone:
        _write({k: v for k, v in values.items() if k not in gone}, schema, path or SETTINGS_FILE)
    return gone


def problems(schema=None, path=None):
    """The saved entries COS ignores (unknown ids, values not allowed), one line each, for cos-doctor."""
    schema = schema or load_schema()
    out = []
    for sid, v in stored(path).items():
        s = setting_of(sid, schema)
        if not s:
            out.append(f"{sid}: no such setting (ignored)")
        elif not validate(s, v):
            out.append(f"{sid}: {json.dumps(v)} is not allowed (the default is used)")
    return out


def parse_value(s, text):
    """A value typed in a terminal for setting s: on/off for a toggle, a number, the text itself; "" or "default" is
    None (the default, set_value), and so is "none" where the default is none. Raises ValueError when it cannot be
    read."""
    t = text.strip()
    if t.lower() in ("default", "") or (t.lower() == "none" and s.get("default") is None):
        return None
    if s["type"] == "toggle":
        if t.lower() in ("on", "yes", "true", "1"):
            return True
        if t.lower() in ("off", "no", "false", "0"):
            return False
        raise ValueError(f"{s['id']} is on or off")
    if s["type"] == "number":
        try:
            n = float(t)
        except ValueError:
            raise ValueError(f"{s['id']} is a number") from None
        return int(n) if n.is_integer() and s.get("step", 1) == int(s.get("step", 1)) else n
    return t
