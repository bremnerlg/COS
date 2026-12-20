"""Paths, ports and tunable numbers. Everything mutable is local; indexes and archives are read-only."""
import glob, json, os, re

HOME = os.path.expanduser("~")
ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))


def env_file(path=f"{HOME}/.config/cos/env"):
    """KEY="value" lines of the installer's env file, so a plain shell gets the installed folders and device too."""
    found = {}
    try:
        for line in open(path):
            m = re.match(r'^([A-Z_][A-Z0-9_]*)="?([^"]*)"?$', line.strip())
            if m: found[m[1]] = m[2]
    except OSError:
        pass
    return found


_ENV = env_file()


def setting(key, default=""):
    """The environment first, then the installer's env file, then DEFAULT."""
    return os.environ.get(key) or _ENV.get(key) or default


def llama_dir():
    """The llama.cpp build the installer chose (LLAMA_DIR); without one, the first build found."""
    builds = sorted(glob.glob(f"{HOME}/.local/opt/llama.cpp-*/*/llama-*/llama-server") + glob.glob(f"{HOME}/.local/opt/llama.cpp-*/*/llama-server"))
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
STATE = f"{HOME}/.local/state/lookup"
RUN = os.environ.get("XDG_RUNTIME_DIR", "/tmp")
SOCK = f"{RUN}/lookupd.sock"
SLOT_DIR = f"{RUN}/qwen-server-slots"            # where qwen-server parks a slot's state (its --slot-save-path)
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
}
try:
    T.update(json.load(open(f"{ROOT}/thresholds.json")))
except (OSError, ValueError):
    pass

SOURCES = {}
with open(f"{ROOT}/sources.tsv") as _f:
    for _l in _f:
        if not _l.startswith("#") and _l.strip():
            _k, _kind, _pre, _lang, _label = _l.rstrip("\n").split("\t")
            SOURCES[_k] = {"kind": _kind, "lang": _lang, "label": _label, "prefix": _pre}
