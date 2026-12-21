"""Start, stop and check the helper services (lookupd, reranker, query embedder) and the existing model server."""
import fcntl, os, signal, socket, subprocess, time
from contextlib import contextmanager

from . import conf, net

LOG = f"{conf.STATE}/log"


def _spawn(argv, log, env=None, name=None):
    os.makedirs(LOG, exist_ok=True)
    with open(f"{LOG}/{log}", "wb") as f:
        # argv[0] is given its own name: qwen-server finds (and kills) its model by matching its directory in the command line
        return subprocess.Popen([name or argv[0]] + argv[1:], executable=argv[0], stdout=f, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, start_new_session=True, env=env)


def lookupd_up():
    try:
        conf.ensure_runtime_dir()
        s = socket.socket(socket.AF_UNIX); s.settimeout(2); s.connect(conf.SOCK); s.close()
        return True
    except (OSError, RuntimeError):
        return False


def start_lookupd():
    conf.ensure_runtime_dir()
    if lookupd_up(): return
    p = _spawn([f"{conf.ROOT}/bin/lookupd", "--sources", f"{conf.ROOT}/sources.tsv", "--zim-dir", conf.ZIMS, "--index-dir", conf.INDEX,
                "--socket", conf.SOCK, "--idle", "90"], "lookupd.log")
    for _ in range(150):
        if lookupd_up(): return
        if p.poll() is not None: break
        time.sleep(0.2)
    raise RuntimeError(f"lookupd did not start; see {LOG}/lookupd.log")


def free_vram():
    try:
        return int(subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=5).stdout.split()[0])
    except Exception:
        return 0


RERANK_SLOTS, RERANK_BATCH = 8, 1024
RERANK_WORK_MIB = 65          # allocated while reranking with those settings (English reranker: 247 MiB in all)
SPARE_MIB = 90


def gpu_need(model):
    """free VRAM (MiB) the reranker needs before it may use the GPU: its weights, what it allocates while reranking,
    and some to spare. With it loaded the model server ran at its usual speed; a reranker that cannot get this much
    spills the model server to system memory."""
    try:
        return os.path.getsize(f"{conf.MODELS}/{model}") // 2**20 + RERANK_WORK_MIB + SPARE_MIB
    except OSError:
        return 300


def _pids(name):
    out = subprocess.run(["pgrep", "-f", f"^{name} "], capture_output=True, text=True).stdout.split()
    return [int(x) for x in out]


def llama_argv(model, port, extra, gpu):
    """A helper llama-server: no prompt cache (rerank and embedding requests never share a prompt, and the default
    cache reserves gigabytes of RAM); off the GPU it uses no device at all (CUDA_VISIBLE_DEVICES alone does not hide a
    Vulkan GPU, which then still takes memory and work)."""
    argv = [f"{conf.LLAMA}/llama-server", "-m", f"{conf.MODELS}/{model}", "-ngl", "99" if gpu else "0", "--host", "127.0.0.1", "--port", str(port),
            "--cache-ram", "0"]
    if gpu and conf.LLAMA_DEVICE: argv += ["--device", conf.LLAMA_DEVICE]
    if not gpu: argv += ["--device", "none", "-t", "4"]
    return argv + extra


def _llama(name, model, port, extra, gpu):
    env = dict(os.environ, LD_LIBRARY_PATH=conf.LLAMA)
    if not gpu: env["CUDA_VISIBLE_DEVICES"] = ""
    return _spawn(llama_argv(model, port, extra, gpu), f"{name}.log", env, name)


def _wait(p, port):
    for _ in range(120):
        if net.healthy(port): return True
        if p.poll() is not None: return False
        time.sleep(0.5)
    return False


RR = {"model": None, "gpu": True}


def _rr_state():
    """Which reranker is running: (model file, on gpu) or (None, False)."""
    for pid in _pids("lookup-rerank"):
        try:
            a = open(f"/proc/{pid}/cmdline").read().split("\0")
            return os.path.basename(a[a.index("-m") + 1]), a[a.index("-ngl") + 1] != "0"
        except (OSError, ValueError):
            pass
    return None, False


def start_rerank(model=None):
    """English/code reranker by default; the multilingual one replaces it when a question or source needs it."""
    model = model or conf.RERANK_EN
    cur, gpu = _rr_state()
    if cur == model and net.healthy(conf.RERANK):
        RR.update(model=cur, gpu=gpu); return gpu
    stop("lookup-rerank")
    # 1024-token batches hold any document judge sends (at most 1,050 characters) in one pass; 8 slots score 8 at once.
    # Measured next to the 48K model on the RTX 3050 (CUDA): 247 MiB in use, 593 ms per 100 documents.
    extra = ["--reranking", "-c", str(RERANK_SLOTS * RERANK_BATCH), "-b", str(RERANK_BATCH), "-ub", str(RERANK_BATCH), "-np", str(RERANK_SLOTS)]
    for gpu in ((True, False) if free_vram() >= gpu_need(model) else (False,)):
        p = _llama("lookup-rerank", model, conf.RERANK, extra, gpu)
        if _wait(p, conf.RERANK):
            RR.update(model=model, gpu=gpu); return gpu
        stop("lookup-rerank")
    raise RuntimeError(f"reranker did not start; see {LOG}/lookup-rerank.log")


def start_embed():
    if net.healthy(conf.EMBED) and _pids("lookup-embedq"): return
    stop("lookup-embedq")
    p = _llama("lookup-embedq", conf.EMBED_MODEL, conf.EMBED, ["--embedding", "--pooling", "mean", "--embd-normalize", "2", "-c", "2048", "-ub", "512", "-np", "4"], False)
    if not _wait(p, conf.EMBED): raise RuntimeError(f"query embedder did not start; see {LOG}/lookup-embedq.log")


def start_llm():
    if net.healthy(conf.LLM): return
    r = subprocess.run([f"{conf.HOME}/.local/bin/qwen-server", "start"], capture_output=True, text=True, timeout=400)
    if not net.healthy(conf.LLM, 5): raise RuntimeError("model server did not start: " + (r.stdout + r.stderr).strip()[-300:])


def stop(name):
    for pid in _pids(name):
        try: os.kill(pid, signal.SIGTERM)
        except OSError: pass
    for _ in range(40):
        if not _pids(name): return
        time.sleep(0.1)
    for pid in _pids(name):
        try: os.kill(pid, signal.SIGKILL)
        except OSError: pass


def _slot(action, name):
    """Save or restore the conversation slot; the number of tokens moved, or 0 when the server cannot (no save
    folder, not running)."""
    try:
        d = net.post(conf.LLM, f"/slots/{conf.CONVERSATION_SLOT}?action={action}", {"filename": name}, timeout=60)
        return d.get("n_saved", d.get("n_restored", 0))
    except (RuntimeError, OSError, ValueError):
        return 0


PARKED = {"now": False}                                     # the conversation is saved to a file (lookup calls may cache)


def active_lora():
    """True when the profile qwen-server last started with loads a LoRA adapter. Prompt caching must stay off there:
    llama.cpp can reuse a mismatched cached prefix with a LoRA adapter and repeat an earlier answer."""
    state = os.environ.get("XDG_STATE_HOME") or f"{conf.HOME}/.local/state"
    try:
        with open(f"{state}/qwen-server/profile", encoding="utf8") as f:
            name = f.read().strip()
    except OSError:
        return False
    if not name: return False
    if name.startswith("tuned-"): return True
    try:
        with open(f"{conf.HOME}/.local/share/llm-models/profiles/{name}.conf", encoding="utf8") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and line.split(None, 1)[0] == "lora": return True
    except OSError:
        pass
    return False


def cache_prompt():
    """Whether lookup requests may reuse the prompt cache: only while the conversation is parked and no LoRA profile
    is active."""
    return bool(PARKED["now"] and not active_lora())


@contextmanager
def conversation_parked():
    """Parks the model server's conversation slot during a lookup and puts it back afterwards. Qwen3.5 is a hybrid
    model: it resumes a prompt only from a saved state, so without this the next reply reads the whole conversation
    again once the lookup's own prompts have passed through the slot. Lookups running together take turns: a second
    one would otherwise save the first one's prompts instead of the conversation, and restore those over it."""
    name = f"lookup-{os.getpid()}.bin"
    os.makedirs(os.path.dirname(conf.PARK_LOCK), exist_ok=True)
    with open(conf.PARK_LOCK, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)                     # released when the file closes, also on SIGTERM's exit
        saved = net.healthy(conf.LLM) and _slot("save", name)
        PARKED["now"] = bool(saved)
        try:
            yield
        finally:
            PARKED["now"] = False
            if saved:
                _slot("restore", name)
                try: os.remove(f"{conf.SLOT_DIR}/{name}")
                except OSError: pass


def ensure(llm=True, rerank=None):
    start_lookupd()
    if llm: start_llm()          # before the reranker: the large model must get its memory first
    start_embed()
    start_rerank(rerank)


def stop_all():
    for n in ("lookup-rerank", "lookup-embedq"): stop(n)
    for pid in _pids(f"{conf.ROOT}/bin/lookupd"):
        try: os.kill(pid, signal.SIGTERM)
        except OSError: pass


def status():
    m, gpu = _rr_state()
    rows = [("model server", net.healthy(conf.LLM), f"port {conf.LLM}"), ("lookupd", lookupd_up(), conf.SOCK),
            ("reranker", net.healthy(conf.RERANK), f"{m} on {'GPU' if gpu else 'CPU'}" if m else ""), ("query embedder", net.healthy(conf.EMBED), conf.EMBED_MODEL)]
    for n, ok, note in rows: print(f"{n:15s} {'up' if ok else 'down':5s} {note if ok else ''}")
    print(f"free GPU memory {free_vram()} MiB")
    if lookupd_up():
        for s in net.d.call("status")["sources"]:
            print(f"  {s['key']:6s} {s['file'][:48]:48s} {s['date']}  vectors {s['vectors']:>9d}  meta {s['meta']:>9d}  aliases {s['aliases']:>9d}  {s['note']}")
