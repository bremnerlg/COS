"""cos-desktop: verified desktop actions on Omarchy, for the Pi tools, the reflex path and the shell.

  cos-desktop route TEXT              the command an utterance maps to, without running it (exit 1: not a desktop command)
  cos-desktop do TEXT                 route the utterance and run it
  cos-desktop ask TEXT                like do; anything that is not a desktop command goes to COS's model (cos -p) and
                                      its reply is the observation (answered_by: desktop or model)
  cos-desktop open TARGET             an installed app or web app, by name (never a web address or a file)
  cos-desktop search [--site web|youtube] QUERY
  cos-desktop media play|pause|toggle|next|previous
  cos-desktop volume N|up|down|mute|unmute
  cos-desktop brightness N|up|down
  cos-desktop focus APP               switch to an app's open window
  cos-desktop remind MINUTES [MESSAGE]
  cos-desktop read WINDOW             the text of a window (part of its class or title), when Omarchy's agent
                                      computer is installed; read-only
  cos-desktop windows | apps | status
  cos-desktop say TEXT                speak a result aloud with the voice settings (its answer only); nothing when spoken
                                      replies are off. hush: stop speaking
  cos-desktop cues                    the router's patterns (JSON, JavaScript syntax) for a check before routing
  cos-desktop eval route | eval live [--trials N]

--asked TEXT: the person's own latest words (the Pi tools pass them). With it, a search runs only if they asked for a
video or a web search, and a web app opens only if they named it.

Every command prints one JSON object: ok, action, target, observation, verified, needs_confirmation, error.
Exit code 0 when the action was done and checked, 1 when it was not, 2 for a usage error.
"""
import json, os, signal, sys

from . import actions, conf, route, sh, speech

USAGE_EXIT, FAILED_EXIT = 2, 1
SIMPLE = {"media": "op", "volume": "value", "brightness": "value"}


def emit(r, extra=None):
    print(json.dumps({**r, **(extra or {})}, ensure_ascii=False))
    return 0 if r["ok"] else FAILED_EXIT


def usage(why):
    print(json.dumps(actions.result("usage", "", error=f"{why} (cos-desktop --help)")))
    return USAGE_EXIT


def command(cmd, a):
    """The command dict for a direct verb, or a usage message."""
    if cmd in SIMPLE:
        return {"verb": cmd, SIMPLE[cmd]: a[0]} if len(a) == 1 else f"{cmd} takes one value"
    if cmd in ("open", "focus", "read"):
        return {"verb": cmd, "target": " ".join(a)} if a else f"{cmd} needs a name"
    if cmd == "search":
        site = "web"
        if a[:1] == ["--site"]:
            if len(a) < 2: return "--site needs web or youtube"
            site, a = a[1], a[2:]
        return {"verb": "search", "site": site, "query": " ".join(a)} if a else "search needs a query"
    if cmd == "remind":
        if not a or not a[0].isdigit(): return "remind takes the minutes first"
        return {"verb": "remind", "minutes": int(a[0]), "message": " ".join(a[1:]) or conf.DEFAULT_REMINDER}
    if cmd in ("windows", "apps", "status"):
        return {"verb": cmd}
    return f"unknown command '{cmd}'"


def ask_model(text):
    """COS's model's reply to text, from `cos -p` (its own working folder is the home folder)."""
    code, out, err = sh.run([conf.COS, "-p", text], timeout=conf.ASK_TIMEOUT_S, cwd=conf.HOME)
    reply = out.strip()
    if code == 0 and reply: return actions.result("ask", text, ok=True, observation=reply)
    why = (err.strip().splitlines() or [f"exit {code}"])[-1]
    return actions.result("ask", text, error=f"COS gave no answer: {why}")


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        if argv: print(__doc__); return 0
        return usage("no command")
    confirmed = "--confirmed" in argv
    argv = [x for x in argv if x != "--confirmed"]
    asked = None
    if "--asked" in argv:
        i = argv.index("--asked")
        if i + 1 >= len(argv): return usage("--asked needs the person's words")
        asked, argv = argv[i + 1], argv[:i] + argv[i + 2:]
    cmd, a = argv[0], argv[1:]
    if cmd == "eval":
        from . import evals
        return evals.main(a)
    if cmd == "say":
        spoken = speech.say_argv(" ".join(a))
        if spoken is None: return emit(actions.result("say", "", ok=True, observation="nothing spoken (spoken replies are off)"))
        argv, env = spoken
        sys.stdout.flush()
        os.execvpe(argv[0], argv, {**os.environ, **env})            # the panel stops it with SIGTERM or hush
    if cmd == "hush":
        if os.access(speech.COS_VOICE, os.X_OK): sh.run([speech.COS_VOICE, "stop"])
        return emit(actions.result("hush", "", ok=True, observation="stopped speaking"))
    if cmd == "cues":
        print(json.dumps(route.cues())); return 0
    if cmd in ("route", "do", "ask"):
        text = " ".join(a)
        if not text: return usage(f"{cmd} needs the words")
        c = route.route(text)
        if c is None and cmd == "ask": return emit(ask_model(text), {"command": None, "answered_by": "model"})
        if c is None:
            return emit(actions.result(cmd, text, error="not a desktop command; leave it to the model"), {"command": None})
        if cmd == "route":
            return emit(actions.result("route", text, ok=True, observation=json.dumps(c)), {"command": c})
        # the utterance is the person's own words
        return emit(actions.run({**c, "asked": text}, confirmed), {"command": c, "answered_by": "desktop"})
    c = command(cmd, a)
    if isinstance(c, str): return usage(c)
    return emit(actions.run({**c, "asked": asked} if asked is not None else c, confirmed))


def stop_on_term(_sig, _frame):
    """SIGTERM (the panel's Esc, the Pi tool's time limit) unwinds like an exception, so the command running at the
    time (`cos -p` for ask) is killed with this process instead of being left to keep the model busy."""
    sys.exit(128 + signal.SIGTERM)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop_on_term)
    sys.exit(main(sys.argv[1:]))
