"""The COS panel's Options: the settings COS's Options panel in the terminal shows, read and changed for the desktop
panel (cos-desktop options; the panel draws them with the same groups, rows and keys).

Every setting comes from the schema (cartridges/lib/settings.json) through cossettings, the same reader the terminal's
Options and cos-settings use, so a change made in one shows in the other. Two pages are built here as the terminal's
are: the default assistant (Pi's models.json and settings.json) and the thinking level. The other pages the terminal
builds from COS's running extensions (sources, the models on this computer, Hugging Face, the model server, training
runs and rules, names, temperature, voice) open in COS itself: the panel starts COS in a terminal at that page.
"""
import json, os, statistics, sys

LIB = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "lib")
sys.path.insert(0, LIB)
import coshf, cosplat, cossettings  # noqa: E402

HOME = os.path.expanduser("~")
THINKING_LEVELS = ("off", "minimal", "low", "medium", "high", "xhigh")     # Pi's, lowest first
BUILT_HERE = ("assistant.default", "assistant.thinking")                     # pages this module builds
MAX_NAME = 80                      # characters of a model's name shown
ASSISTANT_PROFILES = ("core", "fast", "abl", "uabl")                         # the model server's profiles of the assistants
MIN_SAMPLES = 3                    # replies measured before the speed chip shows (models/server.ts)
SPEED_TARGET = 20                  # tok/s, when models.speedTarget cannot be read


def files():
    """Where everything is read and written, as COS's own code finds it (each can be moved by its variable; the
    settings, the schema and the downloads as cossettings and coshf find them)."""
    pi = os.environ.get("PI_CODING_AGENT_DIR") or os.path.join(HOME, ".local", "share", "cos", "agent")
    return {
        "settings": cossettings.SETTINGS_FILE, "schema": cossettings.SCHEMA_FILE,
        "pi_settings": os.path.join(pi, "settings.json"),
        "pi_models": os.path.join(pi, "models.json"),
        "agent": os.environ.get("COS_AGENT_FILE") or os.path.join(HOME, ".config", "cos", "agent.json"),
        "used": os.environ.get("COS_OPTIONS_USED_FILE") or os.path.join(HOME, ".local", "state", "cos", "options-used"),
        "speed": cosplat.state_dir("cos", "speed.json"),
        "running": cosplat.state_dir("qwen-server", "profile"),
    }


def _read(path):
    """A JSON file's object, or {} when it is missing, broken or not an object."""
    try:
        with open(path, encoding="utf-8") as f:
            v = json.load(f)
        return v if isinstance(v, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_pi_settings(fields, path):
    """Change fields of Pi's settings.json, keeping the rest, written beside it and renamed (as the terminal's Options
    does: Pi merges only the fields it changed itself when it saves)."""
    doc = {**_read(path), **fields}
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(json.dumps(doc, indent=2) + "\n")
    os.replace(tmp, path)


def assistants(f=None):
    """The models Pi lists (models.json), each {ref: PROVIDER/ID, id, name, label}: name is the assistant's own name
    (agent.json's, else the part of the model's name before its bracket), label what the page shows."""
    f = f or files()
    names = _read(f["agent"]).get("names")
    names = names if isinstance(names, dict) else {}
    out = []
    for provider, p in sorted(_read(f["pi_models"]).get("providers", {}).items()):
        models = p.get("models") if isinstance(p, dict) else None
        for m in models if isinstance(models, list) else []:
            if not isinstance(m, dict) or not isinstance(m.get("id"), str):
                continue
            full = str(m.get("name") or m["id"])[:MAX_NAME]
            given = names.get(m["id"])
            own = given if isinstance(given, str) and given.strip() else full.split(" (")[0]
            out.append({"ref": f"{provider}/{m['id']}", "id": m["id"], "provider": provider, "name": own.strip()[:MAX_NAME],
                        "label": full if full == m["id"] else f"{full} ({m['id']})"})
    return out


def model_id(profile):
    """The Pi model id of an assistant's profile (pi-agent/models.json): core is qwen3.5-4b, the others add their name."""
    return "qwen3.5-4b" if profile == "core" else f"qwen3.5-4b-{profile}"


def chips(f=None):
    """The bar's chips beyond the assistant's, as the terminal's bar shows them: a Hugging Face download running
    ("↓ 42%", models/hf.ts) and the running assistant measured below the speed target ("Skynet: 12 tok/s",
    models/server.ts). Each opens its page, in COS."""
    f = f or files()
    out = []
    running = [p for p in coshf.pulls() if p.get("state") == "running"]          # a dead worker's pull reads as failed
    if running:
        count = lambda key: sum(p[key] for p in running if isinstance(p.get(key), (int, float)))
        total = count("total")
        out.append({"id": "models.hf", "text": f"↓ {100 * count('done') / total if total else 0:.0f}%"})
    try:
        with open(f["running"], encoding="utf-8") as fh:
            profile = fh.read().strip()
    except OSError:
        profile = ""
    entry = _read(f["speed"]).get(profile) if profile in ASSISTANT_PROFILES else None
    speeds = [x for x in (entry or {}).get("speeds", []) if isinstance(x, (int, float)) and not isinstance(x, bool) and x > 0]
    if len(speeds) >= MIN_SAMPLES:
        speed = statistics.median(speeds)
        target = cossettings.get("models.speedTarget", schema=cossettings.load_schema(f["schema"]), path=f["settings"]) or SPEED_TARGET
        if speed < target:
            names = {a["id"]: a["name"] for a in assistants(f)}
            out.append({"id": "models.server", "text": f"{names.get(model_id(profile), profile)}: {speed:.0f} tok/s"})
    return out


def snapshot(f=None):
    """Everything the panel draws: the groups, each setting with its value, whether it differs from its default and the
    variable that forces it (the row is then locked), the assistants and Pi's defaults, whether the Options bar has
    been used (its first-run hint), the bar's chips, and which pages open in COS instead of the panel."""
    f = f or files()
    schema = cossettings.load_schema(f["schema"])
    settings = []
    for s in schema.get("settings", []):
        row = {k: s[k] for k in ("id", "group", "label", "help", "type", "values", "labels", "min", "max", "default", "applies", "page") if k in s}
        if s["type"] != "page":
            value = cossettings.get(s["id"], schema=schema, path=f["settings"])
            forced = cossettings.env_value(s) is not None
            row.update(value=value, changed=json.dumps(value) != json.dumps(s.get("default")),
                       forced=s["env"]["name"] if forced else "")
        settings.append(row)
    groups = {s["group"] for s in settings}
    pi = _read(f["pi_settings"])
    return {
        "groups": schema.get("groups", []), "settings": settings,
        "assistants": assistants(f), "defaultModel": pi.get("defaultModel") if isinstance(pi.get("defaultModel"), str) else "",
        "defaultProvider": pi.get("defaultProvider") if isinstance(pi.get("defaultProvider"), str) else "",
        "thinking": pi.get("defaultThinkingLevel") if pi.get("defaultThinkingLevel") in THINKING_LEVELS else "",
        "thinkingLevels": list(THINKING_LEVELS), "used": os.path.exists(f["used"]), "chips": chips(f),
        "inCos": [s["id"] for s in settings if s["type"] == "page" and s["id"] not in BUILT_HERE and (s.get("page") or s["id"]) not in groups],
    }


def set_value(sid, text, f=None):
    """Change one setting to a value the panel sends as JSON ("" or null: its default, or none where that is the
    default). Returns "" when saved, else why not."""
    f = f or files()
    schema = cossettings.load_schema(f["schema"])
    s = cossettings.setting_of(sid, schema)
    if not s or s["type"] == "page":
        return f"no setting called {sid}"
    if cossettings.env_value(s) is not None:
        return f"{s['label']} is set by {s['env']['name']}"
    try:
        value = json.loads(text) if text.strip() else None
    except ValueError:
        return f"{s['label']}: {text} is not a value"
    return cossettings.set_value(sid, value, schema=schema, path=f["settings"])


def reset(ids, f=None):
    """Put settings back to their defaults (every one when ids is empty). Returns how many had a value."""
    f = f or files()
    return len(cossettings.reset(tuple(ids), schema=cossettings.load_schema(f["schema"]), path=f["settings"]))


def set_assistant(ref, f=None):
    """Make PROVIDER/ID Pi's default model (the panel's next conversation, and COS's next start). Returns "" or why not."""
    f = f or files()
    match = [a for a in assistants(f) if a["ref"] == ref]
    if not match:
        return f"no assistant {ref}"
    _write_pi_settings({"defaultProvider": match[0]["provider"], "defaultModel": match[0]["id"]}, f["pi_settings"])
    return ""


def set_thinking(level, f=None):
    """Make level Pi's default thinking level. Returns "" or why not."""
    f = f or files()
    if level not in THINKING_LEVELS:
        return f"no thinking level {level}"
    _write_pi_settings({"defaultThinkingLevel": level}, f["pi_settings"])
    return ""


def mark_used(f=None):
    """Remember that the Options bar was used, as the terminal's does (its first-run hint gives way to the short one)."""
    f = f or files()
    os.makedirs(os.path.dirname(f["used"]) or ".", exist_ok=True)
    open(f["used"], "a").close()
    return ""


def command(a, f=None):
    """cos-desktop options [set ID VALUE | reset [ID ...] | assistant REF | thinking LEVEL | used]: (error, note)."""
    if not a:
        return "", ""
    cmd, rest = a[0], a[1:]
    if cmd == "set" and len(rest) == 2:
        return set_value(rest[0], rest[1], f), ""
    if cmd == "reset":
        n = reset(rest, f)
        return "", f"{n} setting{'s' if n != 1 else ''} back to the default." if n else "Everything was at its default already."
    if cmd == "assistant" and len(rest) == 1:
        return set_assistant(rest[0], f), ""
    if cmd == "thinking" and len(rest) == 1:
        return set_thinking(rest[0], f), ""
    if cmd == "used" and not rest:
        return mark_used(f), ""
    return "usage: options [set ID VALUE | reset [ID ...] | assistant PROVIDER/ID | thinking LEVEL | used]", ""
