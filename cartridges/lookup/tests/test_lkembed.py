"""lkembed.embed against a local stand-in for llama-server's /v1/embeddings: a busy server (HTTP 503) is asked again,
a text too long for a slot (HTTP 400) is shortened, and the vectors come back as unit vectors."""
import base64, http.server, json, os, sys, threading, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "src"))
try:
    import numpy as np
    import lkembed
except ImportError:                                               # lkembed needs NumPy
    lkembed = None

MAX_TEXT = 40                                                     # longer texts get HTTP 400, like a full slot


class Server(http.server.BaseHTTPRequestHandler):
    """Answers each POST with the next status in `statuses` (200 once they run out); a 200 carries one vector of
    twos per input, unless an input is longer than MAX_TEXT."""
    statuses, seen = [], []

    def do_POST(self):
        """One embeddings request."""
        texts = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["input"]
        Server.seen.append(texts)
        status = Server.statuses.pop(0) if Server.statuses else 200
        if status == 200 and any(len(t) > MAX_TEXT for t in texts): status = 400
        if status != 200:
            self.send_response(status); self.end_headers(); return
        vec = base64.b64encode(np.full(lkembed.DIM, 2.0, dtype="<f4").tobytes()).decode()
        body = json.dumps({"data": [{"index": i, "embedding": vec} for i in range(len(texts))]}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        """Quiet."""


@unittest.skipIf(lkembed is None, "NumPy is not installed")
class Embed(unittest.TestCase):
    def setUp(self):
        """A stand-in server on a free port; sleeps between attempts are skipped."""
        Server.statuses, Server.seen = [], []
        self.httpd = http.server.HTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.port = self.httpd.server_address[1]
        p = mock.patch.object(lkembed.time, "sleep"); p.start(); self.addCleanup(p.stop)
        self.addCleanup(self.httpd.server_close); self.addCleanup(self.httpd.shutdown)

    def test_a_busy_server_is_asked_again(self):
        Server.statuses = [503, 503]
        v = lkembed.embed(self.port, ["a capacitor", "an inductor"])
        self.assertEqual(v.shape, (2, lkembed.DIM))
        self.assertAlmostEqual(float(np.linalg.norm(v[0])), 1.0, places=5)
        self.assertEqual(len(Server.seen), 3)

    def test_a_server_that_stays_busy_is_reported(self):
        Server.statuses = [503] * 5
        with self.assertRaises(lkembed.urllib.error.HTTPError):
            lkembed.embed(self.port, ["a capacitor"])
        self.assertEqual(len(Server.seen), 5)

    def test_a_text_too_long_for_a_slot_is_shortened(self):
        v = lkembed.embed(self.port, ["short", "x" * (MAX_TEXT * 3)])
        self.assertEqual(v.shape, (2, lkembed.DIM))
        self.assertTrue(all(len(t) <= MAX_TEXT for t in Server.seen[-1]))


if __name__ == "__main__":
    unittest.main()
