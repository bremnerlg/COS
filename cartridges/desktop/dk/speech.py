"""Speaking a result aloud for the COS panel, the way the voice extension speaks replies in Pi: with the person's
voice settings (~/.config/cos/voice.json), through cos-voice. Only the answer is spoken (the first real paragraph,
without Markdown, citation marks or sources); the whole reply stays on screen."""
import json, os, re

from . import conf

COS_VOICE = os.path.join(conf.HOME, ".local", "bin", "cos-voice")
SETTINGS = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join(conf.HOME, ".config"), "cos", "voice.json")
MAX_SPOKEN = 600                  # characters spoken at most, cut at a sentence end
ADDRESS_ONLY = 2                  # a paragraph of this many words or fewer ("Sir.") is a form of address, not the answer
SKIP_PARAGRAPH = re.compile(r"^(?:sources?(?: and references)?|references|answer)\s*:", re.I)
MARKUP = [
    (re.compile(r"\s*->\s*|\s*→\s*"), " to "),            # before the markup rule takes the ">"
    (re.compile(r"!?\[([^\]]*)\]\([^)]*\)"), r"\1"),      # links and images: their text
    (re.compile(r"https?://\S+?(?=[.,;:!?]?(?:\s|$))"), "a link"),
    (re.compile(r"\[\d+\]|<[a-z]+:[^>]*>"), ""),           # citation marks [1], references <wp:Paris#26>
    (re.compile(r"[*_`#>|]+"), " "),                         # emphasis, code, headings, quotes, tables
    (re.compile(r"%"), " percent"),
    (re.compile(r"\s+([.,;:!?])"), r"\1"),                  # no space left before punctuation
]


def settings():
    """(speak, preset, speed) from the voice settings; speak is False without cos-voice or the settings."""
    try:
        with open(SETTINGS) as f: s = json.load(f)
    except (OSError, ValueError):
        return False, "", None
    return bool(s.get("speak")) and os.access(COS_VOICE, os.X_OK), str(s.get("preset") or ""), s.get("speed")


def spoken_part(text):
    """The words to say for a reply: its first real paragraph, as plain speech, at most MAX_SPOKEN characters."""
    paragraphs = [" ".join(p.split()) for p in re.split(r"\n\s*\n", text or "") if p.strip()]
    pick = next((p for p in paragraphs if len(p.split()) > ADDRESS_ONLY and not SKIP_PARAGRAPH.match(p)), "")
    for rx, sub in MARKUP: pick = rx.sub(sub, pick)
    pick = " ".join(pick.split())
    if len(pick) > MAX_SPOKEN:
        cut = pick[:MAX_SPOKEN]
        end = max(cut.rfind(". "), cut.rfind("! "), cut.rfind("? "))
        pick = cut[:end + 1] if end > 0 else cut
    return pick


def say_argv(text):
    """(argv, extra environment) to speak text, or None when spoken replies are off or there is nothing to say."""
    speak, preset, speed = settings()
    words = spoken_part(text)
    if not speak or not words: return None
    return [COS_VOICE, "say", *(["--preset", preset] if preset else []), "--", words], ({"VOICE_SPEED": str(speed)} if speed else {})
