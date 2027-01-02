"""The model server, as training uses it: a request with the server key (the judge, the evaluation prompts), the
profile files, and qwen-server to switch the one model the GPU holds between the live profile and a candidate."""
import hashlib, json, os, subprocess, urllib.request

import cosplat

from . import paths


def key():
    """The model server's key (~/.config/cos/server.key), or "" when there is none."""
    try:
        with open(paths.SERVER_KEY, encoding="utf8") as f:
            return f.read().strip()
    except OSError:
        return ""


def chat(messages, max_tokens=512, temperature=0.0, lora_scale=None, thinking=False, timeout=300, port=None, finish=False):
    """The reply text of one chat request to the model server. lora_scale sets the adapter's weight for this request
    (0 asks the base model while a candidate adapter is loaded); thinking=False asks Qwen3.5 to answer at once.
    finish=True returns (text, finish_reason) instead: "length" when the reply was cut off at max_tokens."""
    body = {"messages": messages, "max_tokens": max_tokens, "temperature": temperature, "cache_prompt": False,
            "chat_template_kwargs": {"enable_thinking": bool(thinking)}}
    if lora_scale is not None: body["lora"] = [{"id": 0, "scale": float(lora_scale)}]
    req = urllib.request.Request(f"http://127.0.0.1:{port or paths.LIVE_PORT}/v1/chat/completions",
                                 data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {key()}"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        doc = json.load(r)
    choice = (doc.get("choices") or [{}])[0]
    text = (choice.get("message") or {}).get("content") or ""
    return (text, choice.get("finish_reason") or "") if finish else text


def judge(question, adapter_loaded=None, timeout=120):
    """True when the model answers a yes/no question with yes, False for no, None when the server cannot be asked.
    With an adapter loaded (adapter_loaded, or by default whenever the running profile has one), the base model judges:
    the adapter is off for the request."""
    if adapter_loaded is None: adapter_loaded = bool(running_adapter())
    try:
        reply = chat([{"role": "system", "content": "You are a strict grader. Answer with one word: yes or no."},
                      {"role": "user", "content": question}], max_tokens=4,
                     lora_scale=0 if adapter_loaded else None, timeout=timeout)
    except (OSError, ValueError):
        return None
    return reply.strip().lower().startswith("yes")


def profile_path(name):
    """The file of a qwen-server profile."""
    return os.path.join(paths.PROFILES, f"{name}.conf")


def profile_lines(name):
    """The lines of a profile as qwen-server serves it ([] when it does not exist): the profile file with its
    NAME.local.conf applied (Options' changes: a "key value" line replaces the key or adds it, "!key" removes it)."""
    try:
        with open(profile_path(name), encoding="utf8") as f:
            lines = f.read().splitlines()
    except OSError:
        return []
    try:
        with open(os.path.join(paths.PROFILES, f"{name}.local.conf"), encoding="utf8") as f:
            local = [l.strip() for l in f if l.strip() and not l.strip().startswith("#")]
    except OSError:
        return lines
    drop = {l[1:] for l in local if l.startswith("!")}
    over = dict(l.partition(" ")[::2] for l in local if not l.startswith("!"))
    out = []
    for line in lines:
        key = line.strip().split(None, 1)[0] if line.strip() and not line.strip().startswith("#") else ""
        if key in drop: continue
        if key in over: line = f"{key} {over.pop(key)}".rstrip()
        out.append(line)
    return out + [f"{k} {v}".rstrip() for k, v in sorted(over.items())]


def profile_value(name, flag):
    """The value of one flag in a profile (its 'flag value' line), or ""."""
    for line in profile_lines(name):
        k, _, v = line.strip().partition(" ")
        if k == flag: return v.strip()
    return ""


TUNED_CTX = 32768       # tuned profiles leave VRAM headroom for the adapter and CUDA graphs on small cards
TUNED_UBATCH = 128


CACHE_KEYS = ("cache-prompt", "no-cache-prompt", "cache-ram")     # prompt-cache switches replaced in a tuned profile


def write_profile(name, base, lora):
    """A new profile NAME: the profile BASE with the adapter LORA loaded (qwen-server turns 'lora PATH' into
    --lora PATH). Existing lora and prompt-cache lines in BASE are replaced; ctx-size and ubatch-size are capped
    (TUNED_CTX, TUNED_UBATCH) so the extra adapter memory still fits on a small card. Prompt caching is always off:
    llama.cpp can reuse a mismatched cached prefix with a LoRA adapter and repeat an earlier answer. Returns the
    file written."""
    lines = [l for l in profile_lines(base)
             if not l.strip() or l.strip().startswith("#")
             or l.strip().split(None, 1)[0] not in ("lora", *CACHE_KEYS)]
    if not lines: raise FileNotFoundError(f"no profile {base} in {paths.PROFILES}")
    rest = lines[1:] if lines[0].startswith("#") else lines           # the first comment line is the description

    def cap(line, flag, limit):
        """Clamp an integer profile flag to at most LIMIT (other lines are kept as they are)."""
        k, sep, v = line.strip().partition(" ")
        if k != flag or not sep: return line
        try: return f"{flag} {min(int(v.strip()), limit)}"
        except ValueError: return line
    rest = [cap(cap(l, "ctx-size", TUNED_CTX), "ubatch-size", TUNED_UBATCH) for l in rest]
    body = [f"# {name}: the {base} profile with the adapter {os.path.basename(lora)} (written by cos-train)",
            *rest,
            "# prompt caching stays off with a LoRA adapter: a reused cached prefix can repeat an earlier answer",
            "no-cache-prompt", "cache-ram 0", f"lora {lora}"]
    path = profile_path(name)
    with open(path, "w", encoding="utf8") as f:
        f.write("\n".join(body) + "\n")
    return path


def running_profile():
    """The profile the model server was last started with ("" when unknown)."""
    try:
        with open(paths.PROFILE_STATE, encoding="utf8") as f:
            return f.read().strip()
    except OSError:
        return ""


def running_adapter():
    """The LoRA adapter the running profile loads (its 'lora' line), or "" for a plain profile. A request may set
    lora_scale only when there is one: llama-server rejects an adapter id it does not have."""
    profile = running_profile()
    return profile_value(profile, "lora") if profile else ""


def profile_fingerprint(name):
    """A short hash of what a profile serves: its text and, when it loads an adapter, the adapter's sha256. A profile
    name reused for another model or adapter gets a new fingerprint, so results kept per profile are not reused."""
    h = hashlib.sha256("\n".join(profile_lines(name)).encode("utf8"))
    adapter = profile_value(name, "lora")
    if adapter and os.path.isfile(adapter): h.update(sha256(adapter).encode())
    return h.hexdigest()[:12]


def healthy():
    """True when the model server answers its health check."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{paths.LIVE_PORT}/health", timeout=2) as r:
            return r.status == 200
    except OSError:
        return False


def qwen(*args, timeout=300):
    """Run qwen-server with ARGS: (exit code, its last line of output). It runs in a session of its own, and so does
    the llama-server it starts: a run's worker calls this, and cancelling a worker that does not stop kills the
    worker's whole process group, which must not take the model server it just started again with it."""
    try:
        p = subprocess.run([*cosplat.script_argv(paths.QWEN_SERVER), *args], capture_output=True, text=True, timeout=timeout,
                           start_new_session=True)                 # ignored on Windows
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)
    out = (p.stdout + p.stderr).strip().splitlines()
    return p.returncode, out[-1] if out else ""


def sha256(path):
    """The sha256 of a file, cached by its path, size and change time (a model file takes seconds to read)."""
    st = os.stat(path)
    cache_file = os.path.join(paths.STATE, "hashes.json")
    try:
        with open(cache_file, encoding="utf8") as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    tag = f"{path}|{st.st_size}|{int(st.st_mtime)}"
    if tag in cache: return cache[tag]
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""): h.update(block)
    cache[tag] = h.hexdigest()
    os.makedirs(paths.STATE, mode=0o700, exist_ok=True)
    with open(cache_file, "w", encoding="utf8") as f:
        json.dump(cache, f)
    return cache[tag]


def base_identity(slot):
    """What an adapter trained for SLOT must have been trained on: {"profile", "model", "sha256"} of the slot's GGUF.
    Raises FileNotFoundError when the slot has no profile or its model file is missing."""
    model = profile_value(slot, "model")
    if not model: raise FileNotFoundError(f"the {slot} profile names no model ({profile_path(slot)})")
    return {"profile": slot, "model": model, "sha256": sha256(model)}


def llama_dir():
    """The llama.cpp build qwen-server runs (LLAMA_DIR in COS's env file, else the default build)."""
    d = os.environ.get("LLAMA_DIR", "")
    try:
        with open(paths.ENV_FILE, encoding="utf8") as f:
            for line in f:
                k, _, v = line.strip().removeprefix("export ").partition("=")
                if k == "LLAMA_DIR" and v: d = os.path.expandvars(v.strip("'\""))
    except OSError:
        pass
    if d == "~" or d.startswith(("~/", "~\\")): d = paths.HOME + d[1:]      # only a leading ~ (C:\Users\RUNNER~1 has one inside)
    return os.path.normpath(d or os.path.join(paths.HOME, ".local", "opt", "llama.cpp-b12580", "cuda", "llama-b12580"))
