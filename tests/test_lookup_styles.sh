# shellcheck shell=bash
# How the lookup reads each kind of article archive. lkbuild's pass takes the articles and their first paragraphs from a
# MediaWiki archive (the pages marked ns-0), a DevDocs one (every page) and a LibreTexts one (each index/page_N shell,
# whose text is the htmlBody of content/page_content_N.json), and lookupd opens a LibreTexts page with that text. The
# archives are small ones written here with libzim, the way those scrapers write theirs.

LKSRC="$ENCY_REPO/cartridges/lookup/src"

t_json_string_and_mindtouch_html_read_libretexts_json() {
  cat >"$TMP/json_test.cpp" <<'CPP'
#include "text.h"
#include <cassert>
#include <cstdio>
using namespace lk;
int main() {
    std::string j = R"({"htmlBody":"<p>a \"q\" \\ \/ tab\tline\n \u00e9 \ud83d\ude00</p>","n":1})";
    assert(json_string(j, "htmlBody") == "<p>a \"q\" \\ / tab\tline\n \xc3\xa9 \xf0\x9f\x98\x80</p>");
    assert(json_string(j, "missing").empty());
    assert(json_string(R"({"htmlBody": 3})", "htmlBody").empty());
    assert(json_string(R"({"htmlBody" : "spaced"})", "htmlBody") == "spaced");
    assert(json_string(R"({"htmlBody":"cut \)", "htmlBody") == "cut ");
    assert(mindtouch_html(R"({"htmlBody":"<div class=\"hiddentext\">\\(\\newcommand{\\P}{\\mathbb{P}}\\)</div>\n<p>Text.</p>"})") ==
           "<body>\n<p>Text.</p></body>");
    puts("ok");
}
CPP
  g++ -std=c++17 -Wall -Wextra -I"$LKSRC" "$TMP/json_test.cpp" -o "$TMP/json_test"; eq "$("$TMP/json_test")" ok; }

t_lkbuild_and_lookupd_read_each_archive_style() {
  if ! printf '#include <zim/writer/creator.h>\n#include <xapian.h>\n#include <zstd.h>\n' | "${CXX:-g++}" -std=c++17 -fsyntax-only -x c++ - >/dev/null 2>&1; then
    echo "skipped: the libzim, Xapian and zstd development headers are not installed" >&2; return 0
  fi
  local bin="$TMP/lkbin" z="$TMP/zims" sock="$TMP/lookupd.sock" pid
  mkdir -p "$bin" "$z" "$TMP/index" "$TMP/b-dd" "$TMP/b-lt" "$TMP/b-mw"
  make -s -C "$LKSRC" BIN="$bin" CXXFLAGS="-O1 -std=c++17" "$bin/lkbuild" "$bin/lookupd" >/dev/null
  cat >"$TMP/mkzim.cpp" <<'CPP'
// mkzim OUT SCRAPER [PATH MIMETYPE TITLE CONTENT]...: a small archive with that Scraper metadata
#include <zim/writer/creator.h>
#include <zim/writer/item.h>
int main(int argc, char** argv) {
    zim::writer::Creator c;
    c.startZimCreation(argv[1]);
    c.addMetadata("Scraper", argv[2]);
    for (int i = 3; i + 3 < argc; i += 4)
        c.addItem(zim::writer::StringItem::create(argv[i], argv[i + 1], argv[i + 2], zim::writer::Hints{{zim::writer::FRONT_ARTICLE, 1}}, argv[i + 3]));
    c.finishZimCreation();
}
CPP
  g++ -std=c++17 "$TMP/mkzim.cpp" -o "$TMP/mkzim" -lzim
  local dd="The builtin commands of the shell run inside the shell process itself, without starting a new program."
  local mw="A resistor is a passive two-terminal electrical component that implements electrical resistance."
  local lt="A lottery is a game of chance in which each ticket wins with a small, fixed probability of winning."
  "$TMP/mkzim" "$z/dd_2026-10.zim" "devdocs2zim 0.2.1" \
    bash-builtins text/html "Bash Builtins" "<html><body><h1>Bash Builtins</h1><p>$dd</p></body></html>" \
    index text/html Bash '<html><body><ul><li><a href="bash-builtins">Bash Builtins</a></li></ul></body></html>'
  "$TMP/mkzim" "$z/mw_2026-10.zim" "mwoffliner 1.14.0" \
    Resistor text/html Resistor "<html><body class=\"mediawiki ltr ns-0 ns-subject\"><div id=\"mw-content-text\"><p>$mw</p></div></body></html>" \
    Wikipedia:About text/html "Wikipedia:About" "<html><body class=\"mediawiki ltr ns-4\"><div id=\"mw-content-text\"><p>$mw</p></div></body></html>"
  # LibreTexts: an empty shell, the JSON with its text (MathJax macros hidden before it), and a resource page that is
  # HTML but no article
  printf '{"htmlBody":"<div class=\\"hiddentext\\">\\\\(\\\\newcommand{\\\\P}{\\\\mathbb{P}}\\\\)</div>\\n<p>%s</p>","tags":[]}' "$lt" >"$TMP/page.json"
  "$TMP/mkzim" "$z/lt_2026-01.zim" "mindtouch2zim 0.1.1" \
    index/page_7 text/html "13.7: Lotteries" "<html><head><meta http-equiv=\"refresh\" content=\"0;URL='../index.html#/x'\" /></head><body></body></html>" \
    content/page_content_7.json application/json page_content_7 "$(cat "$TMP/page.json")" \
    content/cnx.org/resources/ab text/html ab "<html><body><p>$dd</p></body></html>"
  for s in dd lt mw; do "$bin/lkbuild" wp "$(ls "$z/${s}_"*.zim)" "$TMP/b-$s" 2>"$TMP/b-$s.log" || { cat "$TMP/b-$s.log"; return 1; }; done
  eq "$(cut -f3,4 "$TMP/b-dd/text.tsv")" "$(printf 'Bash Builtins\t%s\nBash\t' "$dd")"
  eq "$(cut -f3,4 "$TMP/b-mw/text.tsv")" "$(printf 'Resistor\t%s' "$mw")"
  eq "$(cut -f3,4 "$TMP/b-lt/text.tsv")" "$(printf '13.7: Lotteries\t%s' "$lt")"
  # lookupd opens the LibreTexts page with the text of its JSON
  printf 'lt\twp\tlt_\ten\tLibreTexts\n' >"$TMP/sources.tsv"
  "$bin/lookupd" --sources "$TMP/sources.tsv" --zim-dir "$z" --index-dir "$TMP/index" --socket "$sock" --idle 1 >"$TMP/lookupd.out" 2>&1 &
  pid=$!
  for _ in $(seq 1 50); do [ -S "$sock" ] && break; sleep 0.1; done
  [ -S "$sock" ] || { kill "$pid"; echo "lookupd socket not created"; cat "$TMP/lookupd.out"; return 1; }
  python3 - "$sock" "$lt" <<'PY' || { kill "$pid"; return 1; }
import json, socket, sys
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); f = s.makefile("rwb")
f.write(b"open\tlt\tindex/page_7\t0\t3\n"); f.flush()
r = json.loads(f.readline())
assert r["title"] == "13.7: Lotteries", r
assert [p["x"] for p in r["pass"]] == [sys.argv[2]], r
PY
  kill "$pid"; }
