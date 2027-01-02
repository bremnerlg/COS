"""Where training keeps its state, and the COS programs and files it works with. COS_TRAIN_HOME moves the state (tests)."""
import os

HOME = os.path.expanduser("~")
STATE = os.environ.get("COS_TRAIN_HOME") or os.path.join(HOME, ".local", "share", "cos", "training")
FEEDBACK = os.path.join(STATE, "feedback.jsonl")      # one record per /train good, bad, better (written by the Pi extension)
RULES = os.path.join(STATE, "rules.jsonl")            # rule events: proposed, tested, active, retired
PROPOSALS = os.path.join(STATE, "proposals.jsonl")    # review events: what the model understood from feedback, decided
SYNTHETIC = os.path.join(STATE, "synthetic.jsonl")    # examples the person approved in the review, reused by every dataset
RUNS = os.path.join(STATE, "runs")                    # /train run's background runs: runs/run-N/run.json and run.log
DATASETS = os.path.join(STATE, "datasets")
JOBS = os.path.join(STATE, "jobs")
ADAPTERS = os.path.join(STATE, "adapters")
EVALS = os.path.join(STATE, "evals")
WORKER_LOCK = os.path.join(JOBS, "worker.lock")     # held while a job trains on the GPU (the queue worker or /train run)
DEPLOYED = os.path.join(STATE, "deployed.json")      # tuned picker entries and the rollback pointer
VENV = os.path.join(STATE, "venv")                    # the trainer's own Python (PyTorch, Unsloth), made on first use

LOCAL_BIN = os.path.join(HOME, ".local", "bin")
COS = os.path.join(LOCAL_BIN, "cos")
QWEN_SERVER = os.path.join(LOCAL_BIN, "qwen-server")
CART = os.path.join(HOME, ".local", "share", "cartridges")
CART_EVAL = os.path.join(CART, "bin", "cart-eval")
PROFILES = os.path.join(HOME, ".local", "share", "llm-models", "profiles")
MODELS_DIR = os.path.join(HOME, ".local", "share", "llm-models")
STATE_HOME = os.environ.get("XDG_STATE_HOME") or os.path.join(HOME, ".local", "state")
PROFILE_STATE = os.path.join(STATE_HOME, "qwen-server", "profile")   # the profile the server runs
SERVER_KEY = os.environ.get("COS_SERVER_KEY") or os.path.join(HOME, ".config", "cos", "server.key")
ENV_FILE = os.path.join(HOME, ".config", "cos", "env")
SETTINGS = os.environ.get("COS_SETTINGS_FILE") or os.path.join(HOME, ".config", "cos", "settings.json")   # Options (ct/options.py)
AGENT_DIR = os.environ.get("COS_AGENT_DIR") or os.path.join(HOME, ".local", "share", "cos", "agent")

LIVE_PORT = int(os.environ.get("QWEN_PORT", 9931))       # the model server COS talks to

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")   # prompts shipped with COS
SLOTS = {"core": "C3P0", "fast": "WALL-E", "abl": "COS", "uabl": "Skynet"}


def check_slot(slot):
    """ValueError unless slot is an assistant training knows (SLOTS)."""
    if slot not in SLOTS: raise ValueError(f"unknown assistant {slot!r}: one of {', '.join(SLOTS)}")
