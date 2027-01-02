"""Paths, ports and tunable numbers. Everything mutable is local; indexes and archives are read-only."""
import glob, json, os, sys

HOME = os.path.expanduser("~")
ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(ROOT), "lib"))      # cartridges/lib: cosplat, the platform layer
import cosplat  # noqa: E402

env_file = cosplat.env_file                     # KEY="value" lines of the installer's env file (~/.config/cos/env)
_ENV = env_file()


def setting(key, default=""):
    """The environment first, then the installer's env file, then DEFAULT."""
    return os.environ.get(key) or _ENV.get(key) or default


def llama_dir():
    """The llama.cpp build the installer chose (LLAMA_DIR); without one, the first build found."""
    server = cosplat.exe("llama-server")
    builds = sorted(glob.glob(os.path.join(HOME, ".local", "opt", "llama.cpp-*", "*", "llama-*", server))
                    + glob.glob(os.path.join(HOME, ".local", "opt", "llama.cpp-*", "*", server)))
    return setting("LLAMA_DIR", os.path.dirname(builds[0]) if builds else "")


BOOKS = setting("LOOKUP_BOOKS", f"{HOME}/Documents/notes/Books")


def data_folder(key, sub):
    """The Kiwix archive folder (LOOKUP_ZIMS) or the index folder (LOOKUP_INDEX). The environment first; a
    LOOKUP_BOOKS given in the environment without it means BOOKS/SUB, so the installed folders never leak into a
    caller's own books folder (tests); then the installer's env file; then BOOKS/SUB."""
    if os.environ.get(key): return os.environ[key]
    if os.environ.get("LOOKUP_BOOKS"): return f"{BOOKS}/{sub}"
    return _ENV.get(key) or f"{BOOKS}/{sub}"


ZIMS, INDEX = data_folder("LOOKUP_ZIMS", "kiwix"), data_folder("LOOKUP_INDEX", "index")
MODELS = setting("LOOKUP_MODELS", f"{HOME}/.local/share/llm-models/lookup")
STATE = os.path.join(HOME, ".local", "state", "lookup")
RUN = cosplat.runtime_base()                    # $XDG_RUNTIME_DIR or /tmp/cos-<uid>; %LOCALAPPDATA%\cos\run on Windows
SOCK = cosplat.ipc_address("lookupd")           # lookupd's Unix socket, or its named pipe on Windows
SLOT_DIR = os.path.join(RUN, "qwen-server-slots")   # where qwen-server parks a slot's state (its --slot-save-path)


def ensure_runtime_dir():
    """Make and verify the runtime folder (cosplat.runtime_dir), so a local user cannot pre-create it and intercept
    or forge lookupd requests.

    Raises:
        RuntimeError: the folder cannot be made or is not private to this user.
    """
    try:
        return cosplat.runtime_dir()
    except OSError as e:
        raise RuntimeError(f"unsafe runtime folder {RUN}: {e}")
CONVERSATION_SLOT = 0                            # the model server's only slot, which holds the Pi conversation
PARK_LOCK = f"{STATE}/park.lock"                # one lookup at a time parks the conversation (not in a shared /tmp)
LLAMA = llama_dir()
LLAMA_DEVICE = setting("LLAMA_DEVICE")                # e.g. CUDA0 or Vulkan1: the GPU the installer chose
LLM, RERANK, EMBED = 9931, 9932, 9933            # model server (existing), reranker, query embedder
SERVER_KEY = setting("COS_SERVER_KEY", os.path.join(HOME, ".config/cos/server.key"))   # the model server's key (qwen-server makes it)
RERANK_EN, RERANK_ML = "gte-reranker-modernbert-base-Q8_0.gguf", "multilingual-reranker-small-v1.2-Q8_0.gguf"
EMBED_MODEL = "bekko-embedding-v1-a25m-Q8_0.gguf"

# Tuned values; an optional thresholds.json next to lk/ overrides them
T = {
    "suff": 0.50, "supp": 0.50,                  # gate thresholds (probability of Yes)
    # a second search runs only if some source came this close to sufficient in the first: in the evals it never
    # rescued a question whose best source scored below 0.11, and once answered a trap from a novel
    "recover_suff": 0.25,
    "pool_se": 90, "pool_wp": 80, "pool_bk": 60, # candidates per source family sent to the snippet reranker
    "pages": 8, "passages": 8,
    "vote_w": 0.35, "link_w": 0.25,              # popularity added to the reranker logit (per decade)
    "agree_w": 0.8,                              # bonus for candidates found by many channels (RRF)
    "min_logit": -4.0,
    "jurors": 5,                                 # sources that answer a fact question alone before the jury decides
}
try:
    T.update(json.load(open(f"{ROOT}/thresholds.json")))
except (OSError, ValueError):
    pass
# Lookup strictness (Options › Lookup & sources › Strictness): what each level changes in T. Medium is T itself; Off
# answers from the model's weights and searches only when asked, and such a search runs as Medium. Low reads fewer
# pages and passages, asks fewer jurors and never searches a second time; Absolute certainty reads more, asks more
# jurors and searches again sooner (and its replies get the claim check, lk/check.py). Reading more pages also finds
# more near misses ("the first American man" for a question about Mars), so both need the jury to find the evidence
# more clearly sufficient than Medium does; correct answers in the evaluations score 0.96 or more.
LEVELS = {
    "off": {},
    "low": {"pages": 5, "passages": 6, "jurors": 3, "suff": 0.6, "recover_suff": 1.01},
    "medium": {},
    "absolute": {"pages": 12, "passages": 10, "jurors": 7, "suff": 0.85, "supp": 0.60, "recover_suff": 0.15},
}
import cossettings  # noqa: E402  (cartridges/lib, put on the path above)
def strictness():
    """The lookup strictness: LOOKUP_STRICTNESS (evaluations), else the Options setting, else medium."""
    level = os.environ.get("LOOKUP_STRICTNESS") or cossettings.get("lookup.strictness") or "medium"
    return level if level in LEVELS else "medium"
STRICTNESS = strictness()
T.update(LEVELS[STRICTNESS])
MAX_CLAIMS = int(cossettings.get("lookup.maxClaims") or 12)   # the most claims the claim check verifies in one reply

SOURCES_FILE = setting("COS_SOURCES_FILE", os.path.join(cosplat.config_dir(), "sources.json"))   # what /source turned off


def switched_off(path=None):
    """The lookup sources the person turned off (/source disable, or Lookup options in /options): the keys of
    SOURCES_FILE's "off" list that name a lookup source. Read on every call, so a change applies to the next question;
    no file, or one that cannot be read, turns nothing off."""
    try:
        with open(path or SOURCES_FILE, encoding="utf8") as f:
            off = json.load(f).get("off")
    except (OSError, ValueError, AttributeError):
        return set()
    return {k for k in off if k in SOURCES} if isinstance(off, list) else set()


SOURCES = {}
with open(f"{ROOT}/sources.tsv") as _f:
    for _l in _f:
        if not _l.startswith("#") and _l.strip():
            _k, _kind, _pre, _lang, _label = _l.rstrip("\n").split("\t")
            SOURCES[_k] = {"kind": _kind, "lang": _lang, "label": _label, "prefix": _pre}
