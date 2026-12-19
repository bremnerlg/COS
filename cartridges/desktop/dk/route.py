"""The reflex router: a whole utterance (typed or dictated) becomes one command, or nothing.

Patterns are anchored to the whole utterance, so a request only routes when it is nothing but the command: "what is
the volume of a sphere" or "play a game of chess" never do. "open X" and "switch to X" route only when X is exactly
one installed app (the caller's known() decides); web addresses never route (the browser opens only for an asked-for
video or web search). Anything else goes to the model. A wrong reflex
action is the worst failure here, so the patterns err on the side of not matching."""
import re

from . import apps, conf, limits

VOCATIVE = re.compile(r"^(?:(?:hey|ok|okay)\s+)?[a-z][\w-]{1,20},\s*", re.I)        # "Skynet, ..."
POLITE = re.compile(r"^(?:(?:please|can you|could you|would you|will you)\s+)+", re.I)
TAIL = re.compile(r"(?:,?\s+please)?\s*[.!?]*\s*$", re.I)

NUMBERS = {"a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
           "nine": 9, "ten": 10, "fifteen": 15, "twenty": 20, "thirty": 30, "forty": 40, "forty-five": 45,
           "fifty": 50, "sixty": 60, "ninety": 90}
UNIT_MINUTES = {"minute": 1, "minutes": 1, "min": 1, "mins": 1, "hour": 60, "hours": 60}
HALF_WORDS = "half an"
by_length = lambda words: "|".join(re.escape(w) for w in sorted(words, key=len, reverse=True))   # longest first
COUNT = rf"(?P<n>\d{{1,5}}|{re.escape(HALF_WORDS)}|{by_length(NUMBERS)})"
UNIT = rf"(?P<unit>{by_length(UNIT_MINUTES)})"
DEFAULT_TIMER_MESSAGE = "Timer"
HALF = 0.5                                                  # "half an hour"

MEDIA_THING = r"(?:\s+the)?(?:\s+(?:music|song|track|video|playback))?"
# "youtube is down", "google says ...": a sentence about the site, not a search
NOT_A_QUERY = (r"(?!(?:is|isn't|was|wasn't|are|were|has|hasn't|have|had|does|doesn't|did|didn't|do|don't|says|said|"
               r"keeps|kept|will|won't|would|can|can't|could|should|seems|just|still|never|always|now)\b)")
A_BIT = r"(?:\s+(?:a bit|a little|a touch))?"

# (verb, pattern, slots builder) in order: the first full match wins. Searches come before media ("play X on youtube").
RULES = [
    ("time", r"what(?:['’]s| is) the time(?: now)?|what time is it(?: now)?|tell me the time", lambda m: {}),
    ("time", r"what(?:['’]s| is) (?:the date|today['’]s date|the day)(?: today)?|what day is (?:it|today)(?: today)?|what(?:['’]s| is) today", lambda m: {}),
    ("search", rf"(?:look up|search(?: for)?|find|show me|play|put on|watch)\s+(?P<q>.+?)\s+(?:on|in)\s+youtube", lambda m: {"site": "youtube", "query": m["q"]}),
    ("search", rf"(?:search\s+)?youtube\s+(?:for\s+)?{NOT_A_QUERY}(?P<q>.+)", lambda m: {"site": "youtube", "query": m["q"]}),
    ("search", r"(?:search the web|web search|search online|look online|search google)\s+for\s+(?P<q>.+)", lambda m: {"site": "web", "query": m["q"]}),
    ("search", rf"google\s+{NOT_A_QUERY}(?P<q>.+)", lambda m: {"site": "web", "query": m["q"]}),
    ("remind", rf"remind me in {COUNT}\s+{UNIT}\s+to\s+(?P<msg>.+)", lambda m: reminder(m, m["msg"])),
    ("remind", rf"remind me to\s+(?P<msg>.+?)\s+in {COUNT}\s+{UNIT}", lambda m: reminder(m, m["msg"])),
    ("remind", rf"set an? (?:timer|reminder) for {COUNT}\s+{UNIT}(?:\s+to\s+(?P<msg>.+))?", lambda m: reminder(m, m["msg"] or DEFAULT_TIMER_MESSAGE)),
    ("remind", rf"(?:set an?\s+)?timer\s+(?:for\s+)?{COUNT}\s+{UNIT}", lambda m: reminder(m, DEFAULT_TIMER_MESSAGE)),
    ("remind", rf"(?:set an?\s+)?{COUNT}[\s-]+{UNIT}\s+timer", lambda m: reminder(m, DEFAULT_TIMER_MESSAGE)),
    ("media", r"play\s*/\s*pause|toggle playback", lambda m: {"op": "toggle"}),
    ("media", rf"play{MEDIA_THING}|resume(?:\s+the)?\s+(?:music|song|track|video|playback)", lambda m: {"op": "play"}),
    ("media", rf"pause{MEDIA_THING}|stop(?:\s+the)?\s+(?:music|song|track|video|playback)", lambda m: {"op": "pause"}),
    ("media", r"(?:skip to |play |go to )?(?:the )?next\s+(?:song|track|video)|skip(?:\s+this)?\s+(?:song|track|video)", lambda m: {"op": "next"}),
    ("media", r"(?:previous|last)\s+(?:song|track|video)|go back a (?:song|track)", lambda m: {"op": "previous"}),
    ("volume", r"(?:set\s+)?(?:the\s+)?volume\s+(?:to\s+|at\s+)?(?P<n>\d{1,3})\s*(?:%|percent)?", lambda m: {"value": m["n"]}),
    ("volume", rf"(?:turn\s+(?:it|the volume|the sound|this)\s+up|turn up the (?:volume|sound)|volume up|(?:make (?:it|this|the sound) )?louder){A_BIT}", lambda m: {"value": "up"}),
    ("volume", rf"(?:turn\s+(?:it|the volume|the sound|this)\s+down|turn down the (?:volume|sound)|volume down|(?:make (?:it|this|the sound) )?quieter){A_BIT}", lambda m: {"value": "down"}),
    ("volume", r"mute(?:\s+the\s+(?:sound|audio|volume|speakers))?", lambda m: {"value": "mute"}),
    ("volume", r"unmute(?:\s+the\s+(?:sound|audio|volume|speakers))?", lambda m: {"value": "unmute"}),
    ("brightness", r"(?:set\s+)?(?:the\s+)?(?:screen\s+)?brightness\s+(?:to\s+|at\s+)?(?P<n>\d{1,3})\s*(?:%|percent)?", lambda m: {"value": m["n"]}),
    ("brightness", r"(?:set\s+)?(?:the\s+)?(?:screen\s+)?brightness\s+(?:to\s+)?(?:max|maximum|full)", lambda m: {"value": str(conf.BRIGHTNESS_RANGE[1])}),
    ("brightness", r"brighter|brightness up|turn up the brightness|make the screen brighter", lambda m: {"value": "up"}),
    ("brightness", r"dimmer|darker|dim the screen|brightness down|turn down the brightness|make the screen darker", lambda m: {"value": "down"}),
    ("focus", r"(?:switch to|focus(?: on)?)\s+(?:the\s+)?(?P<t>.+?)(?:\s+window)?", lambda m: {"target": m["t"]}),
    ("open", r"(?:open|launch|start|pull up|bring up|fire up)\s+(?:up\s+)?(?:the\s+)?(?P<t>.+?)(?:\s+app)?", lambda m: {"target": m["t"]}),
]
COMPILED = [(v, re.compile(p, re.I), b) for v, p, b in RULES]


def reminder(m, message):
    n = HALF if m["n"].lower() == HALF_WORDS else NUMBERS.get(m["n"].lower()) or int(m["n"])
    return {"minutes": int(n * UNIT_MINUTES[m["unit"].lower()]), "message": message.strip()}


def clean(text):
    t = " ".join(text.split())
    t = VOCATIVE.sub("", t, count=1)
    t = POLITE.sub("", t)
    return TAIL.sub("", t).strip()


def in_range(cmd):
    """False for values the actions would refuse anyway (the same limits), so they never route."""
    v = cmd.get("value", "")
    if cmd["verb"] == "volume" and v.isdigit(): return limits.within(v, conf.VOLUME_RANGE)
    if cmd["verb"] == "brightness" and v.isdigit(): return limits.within(v, conf.BRIGHTNESS_RANGE)
    if cmd["verb"] == "remind": return limits.reminder_ok(cmd["minutes"], cmd["message"])
    return True


def cues():
    """The router's own patterns, for a cheap check before it runs (the Pi extension tests every message with them):
    each rule anchored at the end, as clean() leaves an utterance, open at the start, where a name or "please" may come
    first. In JavaScript syntax: named groups are (?<name>...)."""
    return [f"(?:{p.replace('(?P<', '(?<')})(?:,?\\s+please)?\\s*[.!?]*\\s*$" for _, p, _ in RULES]


def route(text, known=apps.known):
    """The command for an utterance ({"verb": ..., slots}) or None. known(name) says whether a name is exactly one
    installed app; "open" and "focus" route only then, and "google <name of an app>" is not a search."""
    t = clean(text)
    if not t or len(t) > conf.MAX_TEXT: return None
    for verb, rx, build in COMPILED:
        m = rx.fullmatch(t)
        if not m: continue
        cmd = {"verb": verb, **build(m)}
        if verb in ("open", "focus") and not known(cmd["target"]):
            return None
        if verb == "search" and cmd["site"] == "web" and t.lower().startswith("google") and known(t):
            return None
        return cmd if in_range(cmd) else None
    return None
