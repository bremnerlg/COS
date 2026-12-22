# shellcheck shell=bash
# The programs lookup-build runs (its own logic: cartridges/lookup/tests/test_build.py): lkembed.py against a fake
# embedding server whose slots take at most 40 characters (the real one takes 256 tokens a slot), and lkbooks.py reading
# books with its worker processes.

LKSRC="$ENCY_REPO/cartridges/lookup/src"

t_lkembed_shortens_texts_too_long_for_the_server() {
  has_numpy=$(python3 -c 'import numpy' 2>&1) || { echo "skipped: numpy is not installed for python3"; return 0; }
  python3 - "$LKSRC" "$TMP/sent.txt" <<'PY'
import base64, http.server, json, sys, threading
import numpy as np
sys.path.insert(0, sys.argv[1]); sys.argv = ["lkembed.py"] + sys.argv[2:]
import lkembed
sent = open(sys.argv[1], "w")
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        texts = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["input"]
        if any(len(t) > 40 for t in texts):
            self.send_response(400); self.end_headers(); self.wfile.write(b'{"error": "input is larger than the max context size"}'); return
        for t in texts: sent.write(t + "\n")
        vec = lambda t: base64.b64encode(np.full(lkembed.DIM, len(t), dtype="<f4").tobytes()).decode()
        body = json.dumps({"data": [{"index": i, "embedding": vec(t)} for i, t in enumerate(texts)]}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
texts = ["short one", "x" * 100, "another short", "y" * 45]
v = lkembed.embed(srv.server_address[1], texts)
assert v.shape == (4, lkembed.DIM), v.shape
assert np.allclose(np.linalg.norm(v, axis=1), 1, atol=1e-3)
sent.close()
PY
  eq "$(cat "$TMP/sent.txt")" "$(printf 'short one\n%s\nanother short\n%s' "$(printf 'x%.0s' $(seq 25))" "$(printf 'y%.0s' $(seq 22))")"
}

t_lkbooks_reads_books_with_worker_processes() {
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 8))' || { echo "skipped: python3 is too old"; return 0; }
  mkdir -p "$TMP/books" "$TMP/out"
  for n in 1 2 3; do printf '# Book %s\n\n%s\n' "$n" "$(printf 'Resistors limit current in circuit %s. ' $(seq 40))" >"$TMP/books/book$n.md"; done
  printf 'general\t.\n' >"$TMP/rules.tsv"
  out=$(cd "$TMP" && python3 -I -B "$LKSRC/lkbooks.py" "$TMP/books" "$TMP/out" --rules "$TMP/rules.tsv" 2>&1) \
    || { echo "$out" | tail -5; return 1; }
  has "$out" "3 documents"
  eq "$(wc -l <"$TMP/out/docs.tsv")" 3
}
