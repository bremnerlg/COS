"""Named settings for the desktop tools: time limits, steps, URL templates, and the commands used."""
import os

HOME = os.path.expanduser("~")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# time limits (seconds)
COMMAND_TIMEOUT_S = 10.0          # any one command
WINDOW_TIMEOUT_S = 10.0           # for a launched app's window to appear
PAGE_TIMEOUT_S = 12.0             # for the browser tab's title to show the requested page
MEDIA_SETTLE_S = 2.0              # for the media player to report its new state
POLL_S = 0.2
ASK_TIMEOUT_S = 300.0             # for COS's model to answer a question from the panel
GRAB_TIMEOUT_S = 60.0             # for dragging a screen region, and for reading its text
MAX_GRAB = 100000                 # characters of grabbed text kept
PANEL_ID = "cos.assistant"        # the Omarchy shell plugin that is the COS panel
MAX_ATTACH = 6000                 # characters of an attachment cos -p gets (cos-chat saves a longer one to a file)

# steps and limits
VOLUME_STEP = 5                   # percent, for "louder" / "quieter"
BRIGHTNESS_STEP = 10              # percent
VOLUME_RANGE = (0, 100)
BRIGHTNESS_RANGE = (1, 100)       # 0 would switch the display off
REMINDER_MINUTES = (1, 24 * 60)
MAX_TEXT = 200                    # longest query, target or reminder message accepted
MAX_CANDIDATES = 8                # apps listed when a name is ambiguous
READ_LIMIT = 4000                 # characters of a window's text returned by "read"
DEFAULT_REMINDER = "Reminder"      # a reminder's message when none is given
# Omarchy's agent computer (upstream, newer than the stable release): used only when its command is installed. Only its
# read is wrapped; the agent browser is not, since the browser opens only for a video or web search.
AGENT_COMPUTER_CMD = "omarchy-agent-computer"
AGENT_NOT_FOUND = 3               # its exit code when no window, or more than one, matched

# pages
YOUTUBE_SEARCH = "https://www.youtube.com/results?search_query={q}"
WEB_SEARCH = "https://www.google.com/search?q={q}"
YOUTUBE_TITLE = " - YouTube"      # Chromium shows the active tab's title, e.g. "lofi beats - YouTube - Chromium"
WEB_TITLE = "Google"              # "... - Google Search", "... - Google Suche", "... - Buscar con Google": any language
# The browser opens only when the person asked for a video or a web search in their own words; the Pi tools pass the
# person's latest message as "asked". Web apps (browser windows) open from the tools only when that message names them.
BROWSER_ASK = r"\b(?:youtube|videos?|google|search (?:the )?web|web search|search online|look online)\b"

# commands (all on PATH; the Omarchy ones come with the omarchy package)
HYPRCTL = "hyprctl"
OMARCHY = "omarchy"
UWSM_APP = "uwsm-app"
COS = os.path.join(HOME, ".local", "bin", "cos")   # COS's Pi; `cos -p TEXT` prints the model's reply
COS_CHAT = os.path.join(HOME, ".local", "bin", "cos-chat")   # one warm COS conversation (cos -p when it fails)
VOLUME_CMD = "omarchy-audio-output-volume"
SINK_CMD = "omarchy-audio-output-sink"
PACTL = "pactl"                   # reads the sink by name, as omarchy-audio-output-volume does

# The verbs are the actions' HANDLERS; anything else is refused. Nothing destructive, external (send, post, buy) or
# system-level (power, installs, closing windows) is offered.
NEEDS_CONFIRMATION = set()        # verbs that must be confirmed by the person first (none yet)
