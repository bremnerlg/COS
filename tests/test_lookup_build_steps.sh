# shellcheck shell=bash
# The Python steps of lookup-build: lkembed.py against a fake embedding server whose slots take at most 40
# characters (the real one takes 256 tokens a slot), and lkbooks.py reading books with its worker processes.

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

t_lookup_build_publish_removes_stale_vectors_and_all_resumes_embedding() {
  local root="$TMP/lk" home="$TMP/home"
  mkdir -p "$root/bin" "$home/heads"
  cp "$ENCY_REPO/cartridges/lookup/bin/lookup-build" "$root/bin/lookup-build"
  printf '# key\tkind\tprefix\tlabel\tlang\nbk\tbk\t-\tmulti\tBooks\n' >"$root/sources.tsv"
  env HOME="$home" LOOKUP_BOOKS="$root/books" LOOKUP_ZIMS="$root/zims" LOOKUP_INDEX="$root/index" \
      LOOKUP_BUILD="$root/build" bash -c '
    set -euo pipefail
    calls="$1"; source <(sed "/^cmd=/,\$d" "$0"); PY=python3
    mkdir -p "$BUILD/bk"
    printf "1\tBook\tfile.pdf\ten\tgeneral\t1\t0\t0\n" >"$BUILD/bk/docs.tsv"
    printf "index" >"$BUILD/bk/books.xapian"
    printf "\001\000\000\000" >"$BUILD/bk/ids.u32"
    head -c 47 /dev/zero >"$BUILD/bk/vec1.bin"
    if do_publish bk >/dev/null 2>&1; then echo "published incomplete vectors"; exit 1; fi
    [ ! -e "$INDEX/bk/books.xapian" ]
    head -c 48 /dev/zero >"$BUILD/bk/vec1.bin"
    do_publish bk >/dev/null
    current bk
    grep -q "\"vectors\": 1" "$INDEX/bk/manifest.json"
    sed -i "s/\"vectors\": 1/\"vectors\": 2/" "$INDEX/bk/manifest.json"
    if current bk; then echo "current accepted a manifest mismatch"; exit 1; fi
    rm -f "$BUILD/bk"/{ids.u32,vec1.bin,mean.f32}
    do_publish bk >/dev/null
    [ ! -e "$INDEX/bk/vec1.bin" ] && [ ! -e "$INDEX/bk/ids.u32" ] && [ -f "$INDEX/bk/books.xapian" ]
    grep -q "\"vectors\": 0" "$INDEX/bk/manifest.json"
    if current bk; then echo "current accepted an index with no vectors"; exit 1; fi
    # all: a published keyword index with scratch text finishes embedding without redoing the pass
    rm -rf "$INDEX/bk" "$BUILD/bk"; mkdir -p "$INDEX/bk" "$BUILD/bk"
    printf "index" >"$INDEX/bk/books.xapian"; printf "1\tBook\tfile.pdf\ten\tgeneral\t1\t0\t0\n" >"$INDEX/bk/docs.tsv"
    printf "index" >"$BUILD/bk/books.xapian"; printf "1\tBook\tfile.pdf\ten\tgeneral\t1\t0\t0\n" >"$BUILD/bk/docs.tsv"
    : >"$BUILD/bk/text.tsv"; : >"$calls"
    do_pass() { echo pass >>"$calls"; }
    do_embed() { echo embed >>"$calls"; head -c 4 /dev/zero >"$BUILD/bk/ids.u32"; head -c 48 /dev/zero >"$BUILD/bk/vec1.bin"; }
    do_all bk >/dev/null
    [ "$(cat "$calls")" = embed ] || { echo "all redid the pass: $(cat "$calls")"; exit 1; }
    current bk
    # without the scratch text the pass runs again
    rm -rf "$INDEX/bk" "$BUILD/bk"; mkdir -p "$BUILD/bk"
    printf "index" >"$BUILD/bk/books.xapian"; printf "1\tBook\tfile.pdf\ten\tgeneral\t1\t0\t0\n" >"$BUILD/bk/docs.tsv"
    : >"$calls"
    do_pass() { echo pass >>"$calls"; : >"$BUILD/bk/text.tsv"; }
    do_all bk >/dev/null
    [ "$(tr "\n" " " <"$calls")" = "pass embed " ] || { echo "all did not rebuild and embed: $(cat "$calls")"; exit 1; }
  ' "$root/bin/lookup-build" "$TMP/calls" 2>&1 || return 1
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
