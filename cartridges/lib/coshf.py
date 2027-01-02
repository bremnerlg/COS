"""coshf: Hugging Face for COS's commands: search the models, list a repository's GGUF files, and pull them in a
worker that keeps running after COS closes. bin/cos-hf is its command line; inside COS, Options › Models & server ›
Hugging Face is the way in (pi-agent/extensions/models/hf.ts searches itself and starts pulls here).

What is sent: the User-Agent "cos" and the question, nothing about the person. A token (HF_TOKEN, else Hugging
Face's own token file, else ~/.config/cos/hf.token) is sent to Hugging Face only (HF_ENDPOINT's host): a redirect to
any other host (the download servers) is followed without it.

A pull writes only under MODELS_DIR/hf/ORG/REPO/ (names from the API are checked first: no "..", no absolute
paths), takes every part of a split GGUF, checks the free disk first, resumes an interrupted file from its .part
with a Range request, and checks each file's sha256 against Hugging Face's before it is renamed into place. Its
progress is PULLS_DIR/ID.json: {"id", "repo", "files": [{"path", "size", "sha256", "done"}], "total", "done",
"state": "running" | "done" | "failed" | "cancelled", "error", "dest", "pid", "started", "finished"}.

Standard library only (with cosplat beside it), so it runs before COS's Python environment exists.
"""
import hashlib, json, os, re, shutil, signal, sys, time, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import cosplat  # noqa: E402

ENDPOINT = (os.environ.get("HF_ENDPOINT") or "https://huggingface.co").rstrip("/")
MODELS_DIR = os.environ.get("COS_MODELS_DIR") or cosplat.home(".local", "share", "llm-models")
PULLS_DIR = os.environ.get("COS_PULLS_DIR") or cosplat.state_dir("cos", "pulls")
USER_AGENT = "cos"
TIMEOUT = 30                      # seconds a request may wait for the server
CHUNK = 1 << 20                   # bytes read at a time
DISK_MARGIN = 256 << 20           # bytes left free after a pull, at least
PROGRESS_EVERY = 0.5              # seconds between progress writes
SORTS = ("downloads", "trendingScore", "likes", "lastModified")
EXPAND = ("downloads", "likes", "gguf", "cardData", "gated", "lastModified", "trendingScore")
SPLIT = re.compile(r"-(\d{5})-of-(\d{5})\.gguf$", re.I)
REPO = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$")
PART = re.compile(r"^[A-Za-z0-9_.][A-Za-z0-9_.+-]*$")


class Stop(Exception):
    """The pull was asked to stop (cancel)."""


def token():
    """The person's Hugging Face token, or "" when there is none."""
    if os.environ.get("HF_TOKEN"):
        return os.environ["HF_TOKEN"].strip()
    hf_home = os.environ.get("HF_HOME") or cosplat.home(".cache", "huggingface")
    for path in (os.environ.get("HF_TOKEN_PATH") or os.path.join(hf_home, "token"), os.path.join(cosplat.config_dir(), "hf.token")):
        try:
            with open(path, encoding="utf-8") as f:
                t = f.read().strip()
            if t:
                return t
        except OSError:
            pass
    return ""


class _Redirects(urllib.request.HTTPRedirectHandler):
    """Follows redirects; the token goes again only to Hugging Face's own host (urllib never copies a header added
    with add_unredirected_header to the next request)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None and _own_host(newurl) and token():
            new.add_unredirected_header("Authorization", "Bearer " + token())
        return new


def _own_host(url):
    """Whether a URL is on Hugging Face's host (HF_ENDPOINT's)."""
    return urllib.parse.urlsplit(url).netloc.lower() == urllib.parse.urlsplit(ENDPOINT).netloc.lower()


_OPENER = urllib.request.build_opener(_Redirects)


def _open(url, start=0):
    """Open a URL with COS's User-Agent, the token when it is Hugging Face's, and a Range from start when resuming."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    if _own_host(url) and token():
        req.add_unredirected_header("Authorization", "Bearer " + token())
    if start:
        req.add_header("Range", "bytes=%d-" % start)
    return _OPENER.open(req, timeout=TIMEOUT)


def _get_json(path, query=None):
    """GET ENDPOINT + path (with a query of (key, value) pairs) as JSON."""
    url = ENDPOINT + path + ("?" + urllib.parse.urlencode(query) if query else "")
    with _open(url) as r:
        return json.load(r)


def check_repo(repo):
    """repo itself when it is an ORG/NAME Hugging Face could give; ValueError otherwise."""
    if not isinstance(repo, str) or not REPO.match(repo) or ".." in repo:
        raise ValueError("not a Hugging Face repository name: %r" % (repo,))
    return repo


def check_path(path):
    """A file path inside a repository, made of plain names (no "..", not absolute); ValueError otherwise."""
    parts = path.split("/") if isinstance(path, str) else []
    if not parts or any(not PART.match(p) or p in (".", "..") for p in parts):
        raise ValueError("not a file in a repository: %r" % (path,))
    return path


def _model(m):
    """One search result as COS shows it."""
    card = m.get("cardData") or {}
    gguf = m.get("gguf") or {}
    base = card.get("base_model")
    return {
        "id": m.get("id", ""), "params": gguf.get("total") or 0, "arch": gguf.get("architecture") or "",
        "context": gguf.get("context_length") or 0, "downloads": m.get("downloads") or 0, "likes": m.get("likes") or 0,
        "license": card.get("license") or "", "base_model": (base[0] if isinstance(base, list) and base else base) or "",
        "gated": bool(m.get("gated")), "updated": m.get("lastModified") or "", "trending": m.get("trendingScore") or 0,
    }


def search(query="", sort="downloads", limit=30, gguf_only=True):
    """Models matching a query (every word), best first by sort: a list of _model dicts."""
    if sort not in SORTS:
        raise ValueError("sort is one of " + ", ".join(SORTS))
    q = [("search", query), ("sort", sort), ("direction", "-1"), ("limit", str(int(limit)))]
    if gguf_only:
        q.append(("filter", "gguf"))
    q += [("expand[]", e) for e in EXPAND]
    return [_model(m) for m in _get_json("/api/models", q) if isinstance(m, dict)]


def info(repo):
    """One model's summary (as search gives it), from the API."""
    q = [("expand[]", e) for e in EXPAND]
    return _model(_get_json("/api/models/" + check_repo(repo), q))


def files(repo, revision="main"):
    """A repository's GGUF files: [{"path", "size", "sha256", "parts": [{"path", "size", "sha256"}]}], a split GGUF
    as one entry (its first part's path) holding every part."""
    tree = _get_json("/api/models/%s/tree/%s" % (check_repo(repo), urllib.parse.quote(revision, safe="")), [("recursive", "true")])
    plain, split = [], {}
    for f in tree:
        if not isinstance(f, dict) or f.get("type") != "file" or not str(f.get("path", "")).lower().endswith(".gguf"):
            continue
        lfs = f.get("lfs") or {}
        entry = {"path": f["path"], "size": int(lfs.get("size") or f.get("size") or 0), "sha256": lfs.get("oid") or ""}
        m = SPLIT.search(entry["path"])
        if m:
            split.setdefault(entry["path"][:m.start()], []).append(entry)
        else:
            plain.append(dict(entry, parts=[entry]))
    for parts in split.values():
        parts.sort(key=lambda e: e["path"])
        plain.append({"path": parts[0]["path"], "size": sum(p["size"] for p in parts), "sha256": parts[0]["sha256"], "parts": parts})
    return sorted(plain, key=lambda e: e["path"])


def dest_dir(repo):
    """Where a repository's files are pulled to."""
    org, name = check_repo(repo).split("/")
    return os.path.join(MODELS_DIR, "hf", org, name)


def _state_file(pid_):
    """A pull's progress file."""
    if not re.match(r"^[0-9a-z-]+$", pid_):
        raise ValueError("not a pull id: %r" % (pid_,))
    return os.path.join(PULLS_DIR, pid_ + ".json")


def _write_state(state):
    """Write a pull's progress whole (through a temporary file)."""
    os.makedirs(PULLS_DIR, exist_ok=True)
    path = _state_file(state["id"])
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(state, f)
    os.replace(path + ".tmp", path)


def _recorded(pull_id):
    """A pull's progress file as its worker last wrote it, or None."""
    path = _state_file(pull_id)                          # a bad id is an error, not a missing pull
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def read_state(pull_id):
    """A pull's progress, or None; a pull whose worker died while running reads as "failed"."""
    s = _recorded(pull_id)
    if s and s.get("state") == "running" and s.get("pid") and not cosplat.pid_alive(s["pid"]):
        s = dict(s, state="failed", error=s.get("error") or "the download stopped (COS or the computer was closed?); pull it again to resume")
    return s


def pulls():
    """Every pull's progress, newest first."""
    try:
        names = sorted((n for n in os.listdir(PULLS_DIR) if n.endswith(".json")), reverse=True)
    except OSError:
        return []
    return [s for s in (read_state(n[:-5]) for n in names) if s]


def start_pull(repo, path, revision="main", script=None):
    """Start pulling a GGUF file (every part of a split one) in a detached worker; returns its progress (state
    "running"). Checks the names and the free disk first, so a pull that cannot happen fails here."""
    entry = next((f for f in files(repo, revision) if f["path"] == check_path(path)), None)
    if not entry:
        raise ValueError("%s has no GGUF file %s" % (repo, path))
    for p in entry["parts"]:
        check_path(p["path"])
    dest = dest_dir(repo)
    need = _remaining(entry["parts"], dest)
    free = _free(dest)
    if need + DISK_MARGIN > free:
        raise ValueError("not enough disk space: %s needs %.1f GB, %.1f GB free" % (path, need / 1e9, free / 1e9))
    pull_id = time.strftime("%Y%m%d-%H%M%S") + "-%d" % os.getpid()
    state = {"id": pull_id, "repo": repo, "revision": revision, "path": path, "dest": dest, "state": "running", "error": "",
             "files": [dict(p, done=0) for p in entry["parts"]], "total": entry["size"], "done": 0,
             "pid": 0, "started": time.time(), "finished": 0}
    _write_state(state)
    proc = cosplat.spawn_detached([sys.executable, script or os.path.join(HERE, "coshf.py"), "_work", pull_id])
    state["pid"] = proc.pid
    _write_state(state)
    return state


def _free(dest):
    """Free bytes where dest is (or would be) made."""
    d = dest
    while not os.path.isdir(d) and os.path.dirname(d) != d:
        d = os.path.dirname(d)
    return shutil.disk_usage(d).free


def _remaining(parts, dest):
    """Bytes still to download for parts into dest (finished files and .part bytes count as done)."""
    left = 0
    for p in parts:
        final = os.path.join(dest, p["path"])
        if os.path.isfile(final) and os.path.getsize(final) == p["size"]:
            continue
        part = final + ".part"
        left += p["size"] - (os.path.getsize(part) if os.path.isfile(part) else 0)
    return max(0, left)


def _download(state, f, write):
    """Download one file of a pull into its .part (resuming it), check its sha256, and rename it into place."""
    final = os.path.join(state["dest"], check_path(f["path"]))
    os.makedirs(os.path.dirname(final), exist_ok=True)
    # a link inside the folder must not lead outside it either
    if not os.path.realpath(final).startswith(os.path.realpath(state["dest"]) + os.sep):
        raise ValueError("refusing to write outside %s" % state["dest"])
    if os.path.isfile(final) and os.path.getsize(final) == f["size"]:
        f["done"] = f["size"]
        return
    part = final + ".part"
    sha = hashlib.sha256()
    have = os.path.getsize(part) if os.path.isfile(part) else 0
    if have > f["size"]:
        os.remove(part)
        have = 0
    if have:
        with open(part, "rb") as old:
            for block in iter(lambda: old.read(CHUNK), b""):
                sha.update(block)
    url = "%s/%s/resolve/%s/%s" % (ENDPOINT, state["repo"], urllib.parse.quote(state.get("revision", "main"), safe=""),
                                  urllib.parse.quote(f["path"]))
    with _open(url, have) as r:
        if have and r.status != 206:                                   # the server sends it all again: start over
            have = 0
            sha = hashlib.sha256()
        with open(part, "ab" if have else "wb") as out:
            f["done"] = have
            for block in iter(lambda: r.read(CHUNK), b""):
                out.write(block)
                sha.update(block)
                f["done"] += len(block)
                write()
    if f["done"] != f["size"]:
        raise ValueError("%s: got %d of %d bytes; pull it again to resume" % (f["path"], f["done"], f["size"]))
    if f["sha256"] and sha.hexdigest() != f["sha256"]:
        os.remove(part)
        raise ValueError("%s: its sha256 is not Hugging Face's, so it was deleted" % f["path"])
    os.replace(part, final)


def _remove_parts(state):
    """Remove the .part files a pull left."""
    for f in state["files"]:
        part = os.path.join(state["dest"], f["path"]) + ".part"
        if os.path.isfile(part):
            os.remove(part)


def work(pull_id):
    """The worker: download each file of a pull, writing its progress; cancel (SIGTERM) removes what it started."""
    state = read_state(pull_id)
    if not state:
        return 1
    state["pid"] = os.getpid()
    last = [0.0]

    def write(force=False):
        """Record the progress in the pull's state file: at most every PROGRESS_EVERY seconds, or now when force is set."""
        state["done"] = sum(f["done"] for f in state["files"])
        now = time.time()
        if force or now - last[0] >= PROGRESS_EVERY:
            last[0] = now
            _write_state(state)

    def stop(_sig, _frame):
        """On SIGTERM (cos-hf cancel): stop the download; work records it as cancelled and removes its .part files."""
        raise Stop()

    signal.signal(signal.SIGTERM, stop)
    try:
        for f in state["files"]:
            _download(state, f, write)
        state["state"] = "done"
    except Stop:
        state["state"] = "cancelled"
        _remove_parts(state)
    except Exception as e:                                             # noqa: BLE001 - every failure is reported
        state["state"] = "failed"
        state["error"] = str(e)
    state["finished"] = time.time()
    write(force=True)
    return 0 if state["state"] == "done" else 1


def cancel(pull_id, wait=5.0):
    """Stop a running pull (its .part files are removed); returns its progress afterwards, or None. On Linux the
    worker stops itself on SIGTERM and records it; a worker ended at once (Windows), or one that does not stop within
    WAIT seconds, is cancelled here."""
    s = read_state(pull_id)
    if not s or s["state"] != "running":
        return s
    cosplat.terminate(s["pid"])
    end = time.time() + wait
    while time.time() < end:
        recorded = _recorded(pull_id)
        if recorded and recorded["state"] != "running":
            return recorded                              # the worker stopped itself and said so
        if not cosplat.pid_alive(s["pid"]):
            break                                        # ended without a word (Windows)
        time.sleep(0.1)
    cosplat.terminate(s["pid"], force=True)              # a worker that did not stop
    _remove_parts(s)
    s = dict(s, state="cancelled", finished=time.time())
    _write_state(s)
    return s


if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "_work":
    sys.exit(work(sys.argv[2]))
