#!/usr/bin/env python3
"""A fake desktop for the tests: answers as hyprctl, omarchy, uwsm-app and the Omarchy audio
helpers (and pactl), keeping windows, volume, brightness, media and reminders in JSON files under $DK_STUB_STATE. Every call is
appended to calls.log. Set state["launch"] to control the window a launch opens (class and title). A launch runs
forked off (setsid -f) while the action polls the windows, so each call holds a lock from reading the state to
replacing it whole."""
import fcntl, json, os, re, sys

S = os.environ["DK_STUB_STATE"]
NAME = os.path.basename(sys.argv[0])
ARGS = sys.argv[1:]


def load():
    try: return json.load(open(f"{S}/state.json"))
    except (OSError, ValueError): return {}


def save(st):
    """Replace the state file in one step, so a reader never sees it half written."""
    with open(f"{S}/state.json.tmp", "w") as f: json.dump(st, f)
    os.replace(f"{S}/state.json.tmp", f"{S}/state.json")


def new_window(st, cls, title):
    n = st.get("next_address", 1)
    st["next_address"] = n + 1
    w = {"address": f"0x{n:x}", "class": cls, "initialClass": cls, "title": title, "workspace": {"name": "1"}, "mapped": True}
    st.setdefault("clients", []).append(w)
    st["active"] = w


lock = open(f"{S}/state.json.lock", "a")                    # the lock fake.py's set_state and state take too
fcntl.flock(lock, fcntl.LOCK_EX)                            # released when the stub exits
with open(f"{S}/calls.log", "a") as f: f.write(json.dumps([NAME] + ARGS) + "\n")
st = load()
out = ""
if NAME == "hyprctl":
    if ARGS[:2] == ["clients", "-j"]: out = json.dumps(st.get("clients", []))
    elif ARGS[:2] == ["activewindow", "-j"]: out = json.dumps(st.get("active", {}))
    elif ARGS[:1] == ["dispatch"]:
        a = ARGS[1].split("address:")[-1].split('"')[0]
        st["clients"] = [c for c in st.get("clients", []) if c["address"] != a]
elif NAME == "uwsm-app":
    l = st.get("launch")
    if l: new_window(st, l["class"], l["title"])
elif NAME == "omarchy":
    if ARGS[:3] == ["agent", "computer", "read"]:
        r = st.get("agent_read", {"code": 3})
        if r["code"] != 0:
            print("no single window matched", file=sys.stderr); save(st); sys.exit(r["code"])
        out = json.dumps(r["json"])
    elif ARGS[:2] == ["launch", "browser"]:
        title = st.get("page_title")
        if title is not None:
            b = next((c for c in st.get("clients", []) if c["class"] == "chromium"), None)
            if b: b["title"] = title; st["active"] = b
            else: new_window(st, "chromium", title)
    elif ARGS[:3] == ["shell", "media", "status"]: out = json.dumps(st.get("media", {"hasPlayer": False, "playing": False, "title": ""}))
    elif ARGS[:2] == ["shell", "media"]:
        m = st.get("media", {"hasPlayer": False})
        if not m.get("hasPlayer"): out = "unhandled"
        else:
            op = ARGS[2]
            if op == "playPause": m["playing"] = not m["playing"]
            elif op in ("play", "pause"): m["playing"] = op == "play"
            elif op in ("next", "previous"): m["title"] = m.get("title", "") + f" {op}"
            st["media"] = m
            out = "ok"
    elif ARGS[:3] == ["hyprland", "focus", "app"]:
        hit = next((c for c in st.get("clients", []) if re.search(ARGS[3], c["class"], re.I)), None)     # like jq test()
        if hit: st["active"] = hit
        else: sys.exit(1)
    elif ARGS[:2] == ["brightness", "display"]:
        b = st.get("brightness", 50)
        if len(ARGS) > 2:
            v = ARGS[2]
            st["brightness"] = int(v[:-1])                  # the actions always send an absolute "N%"
        else: out = str(b)
    elif ARGS[:3] == ["reminder", "show", "--json"]:
        r = st.get("reminders", [])
        out = json.dumps({"count": len(r), "reminders": r})
    elif ARGS[:1] == ["reminder"]:
        if not st.get("reminder_fails"):
            st.setdefault("reminders", []).append({"minutes": int(ARGS[1]), "message": " ".join(ARGS[2:])})
elif NAME == "omarchy-audio-output-volume":
    v = st.get("volume", 40)
    a = ARGS[0]
    st["volume"] = max(0, min(100, v + int(a)))           # mute is set with pactl, never toggled
elif NAME == "omarchy-audio-output-sink":
    out = "alsa_output.stub"
elif NAME == "pactl" and ARGS[:1] == ["get-sink-volume"]:
    v = st.get("volume", 40)
    out = f"Volume: front-left: {v * 655} /  {v}% / -1.00 dB,   front-right: {v * 655} /  {v}% / -1.00 dB"
elif NAME == "pactl" and ARGS[:1] == ["set-sink-mute"]:
    st["muted"] = ARGS[2] == "1"
elif NAME == "pactl" and ARGS[:1] == ["get-sink-mute"]:
    out = "Mute: " + ("yes" if st.get("muted") else "no")
save(st)
if out: print(out)
