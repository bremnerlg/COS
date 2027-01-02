"""Start, stop and check the helper services (lookupd, reranker, query embedder) and the existing model server."""
import json, os, re, subprocess, time
from contextlib import contextmanager

from . import conf, net
from .conf import cosplat

LOG = f"{conf.STATE}/log"
PROCS = os.path.join(conf.STATE, "procs")      # NAME.json: the pid and argv of each helper this module started
LOOKUPD = os.path.join(conf.ROOT, "bin", cosplat.exe("lookupd"))


def _spawn(argv, log, env=None, name=None):
    """Start a helper detached from the terminal, its output in LOG/log, and record it in PROCS/NAME.json.

    On Linux argv[0] is given its own name (NAME): the helpers are found again by their command line (_pids), and
    qwen-server finds and stops its model by matching its folder in the command line, so the helpers must not match.
    Windows shows only the program's path, so the record is what tells the helpers apart there.
    """
    os.makedirs(LOG, exist_ok=True)
    os.makedirs(PROCS, exist_ok=True)
    with open(f"{LOG}/{log}", "wb") as f:
        p = cosplat.spawn_detached([name or argv[0]] + argv[1:], executable=argv[0], stdout=f,
                                   stderr=subprocess.STDOUT, env=env)
    with open(os.path.join(PROCS, f"{name or os.path.basename(argv[0])}.json"), "w", encoding="utf8") as f:
        json.dump({"pid": p.pid, "argv": argv}, f)
    return p


def lookupd_up():
    """Whether lookupd answers on its socket (or named pipe)."""
    try:
        conf.ensure_runtime_dir()
        cosplat.ipc_connect(conf.SOCK, 2).close()
        return True
    except (OSError, RuntimeError):
        return False


def start_lookupd():
    """Start lookupd unless it already answers; raises RuntimeError when it does not come up within 30 s."""
    conf.ensure_runtime_dir()
    if lookupd_up(): return
    p = _spawn([LOOKUPD, "--sources", f"{conf.ROOT}/sources.tsv", "--zim-dir", conf.ZIMS, "--index-dir", conf.INDEX,
                "--socket", conf.SOCK, "--idle", "90"], "lookupd.log")
    for _ in range(150):
        if lookupd_up(): return
        if p.poll() is not None: break
        time.sleep(0.2)
    raise RuntimeError(f"lookupd did not start; see {LOG}/lookupd.log")


net.d.revive = start_lookupd   # a request that finds lookupd gone starts it again


def free_vram():
    """Free memory on the first NVIDIA GPU in MiB, or 0 without nvidia-smi."""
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


def _record(name):
    """The pid and argv _spawn recorded for helper NAME, or None."""
    try:
        with open(os.path.join(PROCS, f"{name}.json"), encoding="utf8") as f:
            r = json.load(f)
        return int(r["pid"]), list(r["argv"])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _pids(name):
    """The running helpers called NAME (a helper name such as lookup-rerank, or lookupd's path).

    Linux: every process whose command line starts with NAME, so a helper left by another run is found too.
    Windows: the process recorded for NAME, while it still runs the recorded program.
    """
    if not cosplat.WINDOWS:
        return [p for p in cosplat.pids_by_program(name) if _cmdline(p)[:1] == [name]]
    rec = _record(os.path.basename(name) if os.path.isabs(name) else name)
    if rec and cosplat.pid_alive(rec[0]) and rec[0] in cosplat.pids_by_program(rec[1][0]):
        return [rec[0]]
    return []


def _cmdline(pid):
    """A Linux process's command line as a list, or [] when it cannot be read."""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return f.read().decode(errors="replace").split("\0")
    except OSError:
        return []


def llama_argv(model, port, extra, gpu):
    """A helper llama-server: no prompt cache (rerank and embedding requests never share a prompt, and the default
    cache reserves gigabytes of RAM); off the GPU it uses no device at all (CUDA_VISIBLE_DEVICES alone does not hide a
    Vulkan GPU, which then still takes memory and work)."""
    argv = [os.path.join(conf.LLAMA, cosplat.exe("llama-server")), "-m", f"{conf.MODELS}/{model}", "-ngl", "99" if gpu else "0", "--host", "127.0.0.1", "--port", str(port),
            "--cache-ram", "0"]
    if gpu and conf.LLAMA_DEVICE: argv += ["--device", conf.LLAMA_DEVICE]
    if not gpu: argv += ["--device", "none", "-t", "4"]
    return argv + extra


def _llama(name, model, port, extra, gpu):
    """Start helper llama-server NAME on PORT with MODEL, on the GPU or off it."""
    env = dict(os.environ)
    if not cosplat.WINDOWS: env["LD_LIBRARY_PATH"] = conf.LLAMA     # Windows finds the DLLs beside the program
    if not gpu: env["CUDA_VISIBLE_DEVICES"] = ""
    return _spawn(llama_argv(model, port, extra, gpu), f"{name}.log", env, name)


def _wait(p, port):
    """Wait up to 60 s for the helper P to answer on PORT; False when it ends or does not answer."""
    for _ in range(120):
        if net.healthy(port): return True
        if p.poll() is not None: return False
        time.sleep(0.5)
    return False


RR = {"model": None, "gpu": True}


def _rr_state():
    """Which reranker is running: (model file, on gpu) or (None, False)."""
    for pid in _pids("lookup-rerank"):
        a = _record("lookup-rerank")[1] if cosplat.WINDOWS else _cmdline(pid)
        try:
            return os.path.basename(a[a.index("-m") + 1]), a[a.index("-ngl") + 1] != "0"
        except (ValueError, IndexError):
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
    """Start the query embedder (always on the CPU) unless it already answers."""
    if net.healthy(conf.EMBED) and _pids("lookup-embedq"): return
    stop("lookup-embedq")
    p = _llama("lookup-embedq", conf.EMBED_MODEL, conf.EMBED, ["--embedding", "--pooling", "mean", "--embd-normalize", "2", "-c", "2048", "-ub", "512", "-np", "4"], False)
    if not _wait(p, conf.EMBED): raise RuntimeError(f"query embedder did not start; see {LOG}/lookup-embedq.log")


def start_llm():
    """Start the model server through qwen-server unless it already answers."""
    if net.healthy(conf.LLM): return
    r = subprocess.run([os.path.join(conf.HOME, ".local", "bin", cosplat.exe("qwen-server")), "start"], capture_output=True, text=True, timeout=400)
    if not net.healthy(conf.LLM, 5): raise RuntimeError("model server did not start: " + (r.stdout + r.stderr).strip()[-300:])


def stop(name):
    """Stop helper NAME: politely, then by force after 4 s."""
    for pid in _pids(name): cosplat.terminate(pid)
    for _ in range(40):
        if not _pids(name): return
        time.sleep(0.1)
    for pid in _pids(name): cosplat.terminate(pid, force=True)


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


def sweep_parked():
    """Removes the park files of lookups that no longer run: one killed before its cleanup kept the conversation's
    state (about 430 MB) in the save folder, a RAM folder the desktop needs too, until it was full and every later
    save failed."""
    try: names = os.listdir(conf.SLOT_DIR)
    except OSError: return
    for n in names:
        m = re.fullmatch(r"lookup-(\d+)\.bin", n)
        if m and int(m[1]) != os.getpid() and not cosplat.pid_alive(int(m[1])):
            try: os.remove(os.path.join(conf.SLOT_DIR, n))
            except OSError: pass


@contextmanager
def conversation_parked():
    """Parks the model server's conversation slot during a lookup and puts it back afterwards. Qwen3.5 is a hybrid
    model: it resumes a prompt only from a saved state, so without this the next reply reads the whole conversation
    again once the lookup's own prompts have passed through the slot. Lookups running together take turns: a second
    one would otherwise save the first one's prompts instead of the conversation, and restore those over it. The park
    file goes afterwards, also after a failed save (an empty or partial file), and files left by lookups that were
    killed are swept first."""
    name = f"lookup-{os.getpid()}.bin"
    os.makedirs(os.path.dirname(conf.PARK_LOCK), exist_ok=True)
    with open(conf.PARK_LOCK, "w") as lock:
        cosplat.lock_file(lock)                              # released when the file closes, also on SIGTERM's exit
        sweep_parked()
        saved = net.healthy(conf.LLM) and _slot("save", name)
        PARKED["now"] = bool(saved)
        try:
            yield
        finally:
            PARKED["now"] = False
            if saved: _slot("restore", name)
            try: os.remove(f"{conf.SLOT_DIR}/{name}")
            except OSError: pass


def ensure(llm=True, rerank=None):
    """Start everything a lookup needs: lookupd, the model server (unless llm is false), embedder and reranker."""
    start_lookupd()
    if llm: start_llm()          # before the reranker: the large model must get its memory first
    start_embed()
    start_rerank(rerank)


def stop_all():
    """Stop the reranker, the embedder and lookupd (the model server is qwen-server's)."""
    for n in ("lookup-rerank", "lookup-embedq"): stop(n)
    for pid in _pids(LOOKUPD): cosplat.terminate(pid)


def status():
    """Print which services run, the free GPU memory and lookupd's sources."""
    m, gpu = _rr_state()
    rows = [("model server", net.healthy(conf.LLM), f"port {conf.LLM}"), ("lookupd", lookupd_up(), conf.SOCK),
            ("reranker", net.healthy(conf.RERANK), f"{m} on {'GPU' if gpu else 'CPU'}" if m else ""), ("query embedder", net.healthy(conf.EMBED), conf.EMBED_MODEL)]
    for n, ok, note in rows: print(f"{n:15s} {'up' if ok else 'down':5s} {note if ok else ''}")
    print(f"free GPU memory {free_vram()} MiB")
    if lookupd_up():
        for s in net.d.call("status")["sources"]:
            print(f"  {s['key']:6s} {s['file'][:48]:48s} {s['date']}  vectors {s['vectors']:>9d}  meta {s['meta']:>9d}  aliases {s['aliases']:>9d}  {s['note']}")
