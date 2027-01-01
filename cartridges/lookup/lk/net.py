"""Clients: lookupd (a Unix socket, or a named pipe on Windows) and the local model servers (HTTP)."""
import json, os, threading, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor

from . import conf


LOOKUPD_TIMEOUT = 120      # seconds a lookupd request may take


class Lookupd:
    """One connection per thread; requests are tab-separated lines, replies one JSON object per line.

    revive, when set (svc sets it to start_lookupd: this module cannot import svc), starts lookupd again when a request
    finds it gone; the request is then sent once more. lookupd can stop between a lookup's check that it runs and the
    lookup's first request, which comes after planning."""
    _local = threading.local()
    revive = None

    def call(self, *args):
        line = "\t".join(str(a).replace("\t", " ").replace("\n", " ").replace("\r", " ") for a in args) + "\n"
        for attempt in (0, 1):
            f = getattr(self._local, "f", None)
            try:
                if f is None:
                    if os.path.dirname(conf.SOCK) == conf.RUN:
                        conf.ensure_runtime_dir()
                    f = self._local.f = conf.cosplat.ipc_connect(conf.SOCK, LOOKUPD_TIMEOUT)
                f.write(line.encode("utf8", "replace")); f.flush()
                raw = f.readline()
                if not raw: raise ConnectionError("lookupd closed the connection")
                r = json.loads(raw)
                if "error" in r: raise RuntimeError(f"lookupd: {r['error']}")
                return r
            except (OSError, ConnectionError) as e:
                if f is not None:
                    try: f.close()
                    except OSError: pass
                self._local.f = None
                if attempt or isinstance(e, TimeoutError): raise
                if isinstance(e, (ConnectionRefusedError, FileNotFoundError)) and self.revive: self.revive()


d = Lookupd()
pool = ThreadPoolExecutor(6)


_AUTH = {"key": None, "value": {}}   # (path, mtime_ns, size) -> header, avoiding a file read per HTTP request


def auth():
    """The header the model server wants (its key, from qwen-server's key file); empty before the file exists.
    The reranker and embedder have no key and ignore it. Cached per key file stat (picked up when the key changes)."""
    try:
        st = os.stat(conf.SERVER_KEY)
        stamp = (conf.SERVER_KEY, st.st_mtime_ns, st.st_size)
    except OSError:
        _AUTH.update(key=None, value={})
        return {}
    if _AUTH["key"] == stamp:
        return _AUTH["value"]
    try:
        with open(conf.SERVER_KEY, encoding="utf8") as f:
            value = {"Authorization": "Bearer " + f.read().strip()}
    except OSError:
        value = {}
    _AUTH.update(key=stamp if value else None, value=value)
    return value


def get(port, path, timeout=5):
    """GET a JSON reply from a local server."""
    return json.load(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=auth()), timeout=timeout))


def post(port, path, body, timeout=300):
    headers = {"Content-Type": "application/json"}
    if port == conf.LLM:
        headers.update(auth())              # only the main model server needs the key
    r = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=json.dumps(body).encode(), headers=headers)
    try:
        return json.load(urllib.request.urlopen(r, timeout=timeout))
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"port {port}{path}: HTTP {e.code}: {e.read()[:300].decode('utf8', 'replace')}") from None


def healthy(port, timeout=1.5):
    try:
        return urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=timeout).status == 200
    except Exception:
        return False
