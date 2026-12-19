"""Clients: lookupd (Unix socket) and the local model servers (HTTP)."""
import json, socket, threading, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor

from . import conf


class Lookupd:
    """One connection per thread; requests are tab-separated lines, replies one JSON object per line."""
    _local = threading.local()

    def call(self, *args):
        line = "\t".join(str(a).replace("\t", " ").replace("\n", " ").replace("\r", " ") for a in args) + "\n"
        for attempt in (0, 1):
            f = getattr(self._local, "f", None)
            try:
                if f is None:
                    s = socket.socket(socket.AF_UNIX)
                    s.settimeout(120)
                    s.connect(conf.SOCK)
                    f = self._local.f = s.makefile("rwb")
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


d = Lookupd()
pool = ThreadPoolExecutor(6)


def auth():
    """The header the model server wants (its key, from qwen-server's key file); empty before the file exists.
    The reranker and embedder have no key and ignore it."""
    try:
        return {"Authorization": "Bearer " + open(conf.SERVER_KEY).read().strip()}
    except OSError:
        return {}


def get(port, path, timeout=5):
    """GET a JSON reply from a local server."""
    return json.load(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=auth()), timeout=timeout))


def post(port, path, body, timeout=300):
    r = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=json.dumps(body).encode(),
                               headers={"Content-Type": "application/json", **auth()})
    try:
        return json.load(urllib.request.urlopen(r, timeout=timeout))
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"port {port}{path}: HTTP {e.code}: {e.read()[:300].decode('utf8', 'replace')}") from None


def healthy(port, timeout=1.5):
    try:
        return urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=timeout).status == 200
    except Exception:
        return False
