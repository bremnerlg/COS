t_sha256_of_and_sha_ok() { printf abc >"$TMP/f"; eq "$(sha256_of "$TMP/f")" ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
  sha_ok "$TMP/f" ""; sha_ok "$TMP/f" -; fails sha_ok "$TMP/f" 00; hide sha256sum; stub shasum 'echo "ba78 x"'; eq "$(sha256_of "$TMP/f")" ba78; }
t_url_ok_with_curl_and_wget() { stub curl 'exit 0'; url_ok http://x; stub curl 'exit 22'; fails url_ok http://x
  hide curl; stub wget 'exit 0'; url_ok http://x; }
t_fetch_download_resume_verify() { stub curl 'for a; do [ "$p" = -o ] && o=$a; p=$a; done; printf abc >"$o"'
  fetch http://x/f "$TMP/d/f" ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad 2>/dev/null; eq "$(cat "$TMP/d/f")" abc
  stub curl 'exit 99'; fetch http://x/f "$TMP/d/f" ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad 2>/dev/null  # present: no download
  rm "$TMP/d/f"; ENCY_RETRY_SLEEP=0; fails fetch http://x/f "$TMP/d/f" ""
  stub curl 'for a; do [ "$p" = -o ] && o=$a; p=$a; done; printf bad >"$o"'; fails fetch http://x/f "$TMP/d/g" 00; [ -f "$TMP/d/g.bad" ]; }
t_fetch_seed_and_no_source() { mkdir -p "$TMP/seed"; printf abc >"$TMP/seed/m.gguf"; ENCY_SEED_DIR="$TMP/seed"
  fetch - "$TMP/m/m.gguf" "" 2>/dev/null; eq "$(cat "$TMP/m/m.gguf")" abc; ENCY_SEED_DIR=""; fails fetch - "$TMP/m/n.gguf" ""
  mkdir -p "$TMP/seed2"; printf abc >"$TMP/seed2/m.gguf"; ENCY_SEED_DIR="$TMP/seed2"; : >"$TMP/notadir"
  fails fetch - "$TMP/notadir/dest" ""; ENCY_SEED_DIR=""
  ENCY_RETRY_SLEEP=0; hide curl; stub wget 'for a; do case $a in -O) n=1;; *) [ "${n:-}" = 1 ] && { printf w >"$a"; n=; };; esac; done; true'; fetch http://x "$TMP/w/f" "" 2>/dev/null; eq "$(cat "$TMP/w/f")" w; }
t_kiwix_latest_picks_newest() {
  html='<a href="wikipedia_en_all_nopic_2026-01.zim">x</a> <a href="wikipedia_en_all_nopic_2026-08.zim">y</a> <a href="wikipedia_en_all_maxi_2026-09.zim">z</a>'
  eq "$(printf '%s' "$html" | sed 's/href=/"/g;s/">/"/g' | kiwix_latest - wikipedia_en_all_nopic)" wikipedia_en_all_nopic_2026-08.zim
  stub curl "printf '%s' '\"electronics.stackexchange.com_en_all_2026-10.zim\"'"; eq "$(kiwix_latest http://k/ electronics.stackexchange.com_en_all)" electronics.stackexchange.com_en_all_2026-10.zim
  stub curl 'exit 1'; stub wget 'exit 1'; eq "$(kiwix_latest http://k/ none)" ""; }
