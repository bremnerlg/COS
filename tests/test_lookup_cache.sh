t_lookup_cache_unit() {
  g++ -O2 -std=c++17 -Wall -Wextra -pthread "$ENCY_REPO/cartridges/lookup/src/cache_test.cpp" -o "$TMP/cache_test"
  "$TMP/cache_test" >/dev/null
}

t_lookupd_page_cache_integration() {
  local src="$ENCY_REPO/cartridges/lookup/src" bin="$TMP/lookup-bin"
  if ! printf '#include <zim/archive.h>\n#include <xapian.h>\n' | "${CXX:-g++}" -std=c++17 -fsyntax-only -x c++ - >/dev/null 2>&1; then
    echo "skipped: libzim and Xapian development headers are not installed" >&2; return 0
  fi
  mkdir -p "$bin"
  make -C "$src" BIN="$bin" "$bin/lookupd" "$bin/lkbooks" >/dev/null

  local root="$TMP/lookup" build="$TMP/lookup-build"
  mkdir -p "$build" "$root/bk" "$root/zims"
  printf '1\tTest Book\tAuthor\t2020\ten\tpdf\t1\t0\n' > "$build/docs.tsv"
  printf '1\t1\t0\t0\tIntro\tVoltage on GPIO pins is 3.3 V and current is 20 mA.\n1\t1\t1\t1\tDetails\tDo not exceed 3.3 volts. Use a resistor for 20 mA LED current.\n' > "$build/chunks.tsv"
  "$bin/lkbooks" "$build" >/dev/null 2>&1
  # lookupd reads a books source from <index-dir>/<key>/books.xapian next to docs.tsv
  cp "$build/books.xapian" "$build/docs.tsv" "$root/bk/"
  printf 'bk\tbk\t-\tmulti\tBooks\n' > "$root/sources.tsv"

  local sock="$TMP/lookupd.sock"
  "$bin/lookupd" --sources "$root/sources.tsv" --zim-dir "$root/zims" --index-dir "$root" --socket "$sock" --idle 1 >"$TMP/lookupd.out" 2>&1 &
  local pid=$!
  for i in $(seq 1 50); do [ -S "$sock" ] && break; sleep 0.1; done
  [ -S "$sock" ] || { echo "lookupd socket not created"; cat "$TMP/lookupd.out"; return 1; }

  python3 - "$sock" <<'PY'
import json, socket, sys
sock = sys.argv[1]
def call(*args):
    line = "\t".join(str(a).replace("\t"," ").replace("\n"," ") for a in args) + "\n"
    s = socket.socket(socket.AF_UNIX)
    s.connect(sock)
    f = s.makefile('rwb')
    f.write(line.encode()); f.flush()
    r = json.loads(f.readline())
    s.close()
    if 'error' in r: raise SystemExit(r)
    return r

st = call('status')
assert st['sources'][0]['key'] == 'bk'
assert st['cache']['page']['hits'] == 0
# a single-word quoted query is a term, not an empty search
h = call('search','bk','en','10','1.2','0.75','OR','0','"resistor"')
assert h['hits'], h
assert h['hits'][0]['p'] == '1/1', h

sn1 = call('snip','bk','voltage gpio 3.3v 20ma','1/1')
sn2 = call('snip','bk','voltage gpio 3.3v 20ma','1/1')
assert sn1['pages'][0]['p'] == '1/1'
assert sn1['pages'][0]['x'] == sn2['pages'][0]['x']
assert sn1['pages'][0]['t'] == sn2['pages'][0]['t']

pa1 = call('pass','bk','4','2','voltage 3.3v 20ma current','1/1')
pa2 = call('pass','bk','4','2','voltage 3.3v 20ma current','1/1')
assert pa1['pass'] and pa2['pass']
# identical payload except ms
def norm(r):
    if isinstance(r, dict):
        return {k:norm(v) for k,v in r.items() if k!='ms'}
    if isinstance(r, list):
        return [norm(x) for x in r]
    return r
assert norm(pa1) == norm(pa2)

op1 = call('open','bk','1/1','0','2')
op2 = call('open','bk','1/1','0','2')
assert norm(op1) == norm(op2)
assert op1['title'] == op2['title']

st2 = call('status')
# same book page path was requested repeatedly (snip/pass/open) -> cache hits expected
assert st2['cache']['book']['hits'] >= 3
assert st2['cache']['book']['misses'] >= 1
print('ok')
PY

  kill "$pid" >/dev/null 2>&1 || true
  wait "$pid" >/dev/null 2>&1 || true
}
