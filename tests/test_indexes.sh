# shellcheck shell=bash
# Prebuilt lookup indexes: lookup-build pack makes a release asset of a published index, the installer picks the
# Kiwix dump an asset exists for, downloads the asset (here from a seed folder) and puts it in the index folder, and
# lookup-build then finds that index up to date. tests/check_indexes.sh checks the assets a release names.

EE=electronics.stackexchange.com_en_all
UUID=0123456789abcdef0123456789abcdef
REPO=$ENCY_REPO                       # the real repo: fake_repo points ENCY_REPO elsewhere

# fake_zim FILE UUID: a file with a ZIM header's magic, version and that UUID (all any COS tool reads of it)
fake_zim() { mkdir -p "$(dirname "$1")"; { printf 'ZIM\004\006\000\001\000'; printf "$(printf '%s' "$2" | sed 's/../\\x&/g')"; head -c 56 /dev/zero; } >"$1"; }

# fake_index DIR UUID: a published Stack Exchange index of two questions, as lookup-build publish leaves it
fake_index() { mkdir -p "$1"; echo "$2" >"$1/zim.uuid"; head -c 48 /dev/urandom >"$1/meta.bin"; head -c 8 /dev/zero >"$1/ids.u32"
  head -c 96 /dev/urandom >"$1/vec1.bin"; head -c 1536 /dev/zero >"$1/mean.f32"; printf 'resistors\t2\n' >"$1/tags.txt"
  printf '{\n "meta_rows": 2,\n "alias_rows": 0,\n "vectors": 2\n}\n' >"$1/manifest.json"; }

# lookup_build ARGS...: the repo's lookup-build on the test's folders (a fake venv Python reads the archive UUIDs), with
# the sources in LK_SOURCES when it is set
lookup_build() { mkdir -p "$TMP/lk/bin" "$HOME/.local/share/cartridges/venv/bin"
  cp "$REPO/cartridges/lookup/bin/lookup-build" "$TMP/lk/bin/"; cp "${LK_SOURCES:-$REPO/cartridges/lookup/sources.tsv}" "$TMP/lk/sources.tsv"
  ln -sf "$(command -v python3)" "$HOME/.local/share/cartridges/venv/bin/python"
  LOOKUP_ZIMS="$TMP/data/kiwix" LOOKUP_INDEX="${LK_INDEX:-$TMP/built}" LOOKUP_BUILD="$TMP/scratch" bash "$TMP/lk/bin/lookup-build" "$@"; }

# fake_repo MANIFEST: a repo whose manifests/indexes.tsv is MANIFEST (the lookup sources are the real ones)
fake_repo() { mkdir -p "$TMP/repo/manifests" "$TMP/repo/cartridges/lookup"; cp "$1" "$TMP/repo/manifests/indexes.tsv"
  cp "$REPO/cartridges/lookup/sources.tsv" "$TMP/repo/cartridges/lookup/"; ENCY_REPO="$TMP/repo"; }

t_a_packed_index_installs_and_is_up_to_date() { setup_cfg; local out a
  fake_zim "$TMP/data/kiwix/${EE}_2026-10.zim" "$UUID"; fake_index "$TMP/built/ee" "$UUID"; fake_index "$TMP/built/bk" "$UUID"
  out=$(lookup_build pack "$TMP/assets" ee 2>&1) || { echo "$out"; return 1; }
  a="ee-${EE}_2026-10.tar.gz"; [ -f "$TMP/assets/$a" ]
  eq "$(grep -v '^#' "$TMP/assets/indexes.tsv")" "$(printf 'ee\t%s_2026-10.zim\t%s\t%s\t%s\t%s' "$EE" "$UUID" "$a" \
    "$(sha256sum "$TMP/assets/$a" | cut -d' ' -f1)" "$(stat -c %s "$TMP/assets/$a")")"
  # the same index always packs to the same bytes, only index files under ee/, vectors last
  cp "$TMP/assets/$a" "$TMP/first.tar.gz"; lookup_build pack "$TMP/assets" ee >/dev/null 2>&1; cmp -s "$TMP/first.tar.gz" "$TMP/assets/$a"
  eq "$(tar -tzf "$TMP/assets/$a" | tr '\n' ' ')" "ee/meta.bin ee/tags.txt ee/zim.uuid ee/mean.f32 ee/ids.u32 ee/vec1.bin ee/manifest.json "
  # the books are never packed, and an index without its archive or vectors is not either
  has "$(lookup_build pack "$TMP/assets2" bk 2>&1)" "never packed"; fails lookup_build pack "$TMP/assets2" bk
  rm "$TMP/built/ee/vec1.bin"; has "$(lookup_build pack "$TMP/assets2" ee 2>&1)" "not packed"; fails lookup_build pack "$TMP/assets2" ee
  # the installer puts the asset in the index folder (ENCY_SEED_DIR stands in for the release) and drops the download
  fake_repo "$TMP/assets/indexes.tsv"; ENCY_SEED_DIR="$TMP/assets"; stub pkill 'echo "pkill $*" >>"$TMP/pkill"'
  eq "$(indexes_pending)" "ee "; has "$(step_stamp indexes)" "pending ee"
  out=$(step_indexes 2>&1); has "$out" "lookup index for ${EE}_2026-10.zim installed (prebuilt)"
  for f in zim.uuid meta.bin ids.u32 mean.f32 tags.txt manifest.json; do cmp -s "$TMP/built/ee/$f" "$TMP/data/index/ee/$f"; done
  [ ! -e "$HOME/.cache/cos/indexes/$a" ]; eq "$(cat "$TMP/pkill")" "pkill -x lookupd"
  eq "$(indexes_pending)" ""; case "$(step_stamp indexes)" in *pending*) echo "still pending after the install"; return 1 ;; esac
  has "$(LK_INDEX="$TMP/data/index" lookup_build status 2>&1)" "ee: up to date (${EE}_2026-10.zim)"
  has "$(step_indexes 2>&1)" "ok: lookup index for ${EE}_2026-10.zim"; }

t_step_indexes_keeps_what_it_cannot_verify() { setup_cfg; local a="ee-${EE}_2026-10.tar.gz" good
  fake_zim "$TMP/data/kiwix/${EE}_2026-10.zim" "$UUID"; fake_index "$TMP/built/ee" "$UUID"
  mkdir -p "$TMP/assets"; tar -C "$TMP/built" -czf "$TMP/assets/$a" ee; good=$(sha256sum "$TMP/assets/$a" | cut -d' ' -f1)
  printf '# header\nee\t%s_2026-10.zim\t%s\t%s\t%s\t1\n' "$EE" "$UUID" "$a" "$good" >"$TMP/m.tsv"; fake_repo "$TMP/m.tsv"
  ENCY_SEED_DIR="$TMP/assets"; stub pkill ':'
  # an archive with another UUID under the same name: nothing is downloaded
  fake_zim "$TMP/data/kiwix/${EE}_2026-10.zim" ffffffffffffffffffffffffffffffff
  has "$(step_indexes 2>&1)" "is not the file its prebuilt lookup index was made for"; [ ! -e "$TMP/data/index/ee" ]; eq "$(indexes_pending)" ""
  # a download with the wrong checksum: a warning, not a failed install, and the step stays pending
  fake_zim "$TMP/data/kiwix/${EE}_2026-10.zim" "$UUID"; printf 'tampered' >>"$TMP/assets/$a"
  has "$(step_indexes 2>&1)" "is not installed: the next installer run tries again"; [ ! -e "$TMP/data/index/ee" ]
  has "$(step_stamp indexes)" "pending ee"
  # a dry run shows the download and installs nothing
  tar -C "$TMP/built" -czf "$TMP/assets/$a" ee; ENCY_DRY_RUN=1; has "$(step_indexes 2>&1)" "[dry-run] unpack $a into $TMP/data/index/ee"
  [ ! -e "$TMP/data/index/ee" ]; ENCY_DRY_RUN=0
  # no manifest row for the archive on disk: nothing to do
  fake_zim "$TMP/data/kiwix/${EE}_2026-12.zim" "$UUID"; eq "$(index_rows)" ""; step_indexes >/dev/null 2>&1; [ ! -e "$TMP/data/index/ee" ]; }

t_a_keyword_index_without_vectors_gives_way_to_the_prebuilt_one() { setup_cfg; local a="ee-${EE}_2026-10.tar.gz"
  fake_zim "$TMP/data/kiwix/${EE}_2026-10.zim" "$UUID"; fake_index "$TMP/built/ee" "$UUID"
  mkdir -p "$TMP/assets"; tar -C "$TMP/built" -czf "$TMP/assets/$a" ee
  printf '# header\nee\t%s_2026-10.zim\t%s\t%s\t%s\t1\n' "$EE" "$UUID" "$a" "$(sha256sum "$TMP/assets/$a" | cut -d' ' -f1)" >"$TMP/m.tsv"
  fake_repo "$TMP/m.tsv"; ENCY_SEED_DIR="$TMP/assets"; stub pkill ':'
  # lookup-build publishes an archive's keywords before it embeds them: an index left without vectors is replaced
  fake_index "$TMP/data/index/ee" "$UUID"; rm "$TMP/data/index/ee/vec1.bin" "$TMP/data/index/ee/ids.u32"
  eq "$(indexes_missing)" "ee "; eq "$(indexes_pending)" "ee "
  has "$(step_indexes 2>&1)" "lookup index for ${EE}_2026-10.zim installed (prebuilt)"
  cmp -s "$TMP/built/ee/vec1.bin" "$TMP/data/index/ee/vec1.bin"; eq "$(indexes_missing)" ""; }

t_step_lookup_names_the_archives_without_an_index() { setup_cfg; local out ph=physics.stackexchange.com_en_all_2026-10.zim
  ENCY_DRY_RUN=1; lookup_libs_ok() { :; }
  fake_zim "$TMP/data/kiwix/${EE}_2026-10.zim" "$UUID"; fake_index "$TMP/data/index/ee" "$UUID"; fake_zim "$TMP/data/kiwix/$ph" "$UUID"
  eq "$(lookup_archives | sort)" "$(printf 'ee\t%s\nph\t%s' "$TMP/data/kiwix/${EE}_2026-10.zim" "$TMP/data/kiwix/$ph")"
  out=$(step_lookup 2>&1); has "$out" "no lookup index yet for ph: run 'cos-index' later"
  case "$out" in *lookup-build*) echo "an index was built without LOOKUP_BUILD: $out"; return 1 ;; esac
  # with every archive indexed there is nothing to build; with "Build the search indexes", lookup-build builds the rest
  fake_index "$TMP/data/index/ph" "$UUID"; out=$(step_lookup 2>&1)
  case "$out" in *"no lookup index"*) echo "$out"; return 1 ;; esac
  kv_set "$ENCY_CONFIG" LOOKUP_BUILD yes; has "$(step_lookup 2>&1)" "lookup-build all"; }

t_lookup_build_all_builds_only_the_archives_that_are_here() { setup_cfg; local out
  fake_zim "$TMP/data/kiwix/${EE}_2026-10.zim" "$UUID"; fake_index "$TMP/built/ee" "$UUID"
  awk -F'\t' '$1 == "ph" || $1 == "ee" || $1 == "cst"' "$REPO/cartridges/lookup/sources.tsv" >"$TMP/sources.tsv"
  out=$(LK_SOURCES="$TMP/sources.tsv" lookup_build all 2>&1) || { echo "$out"; return 1; }
  eq "$out" "ee: up to date"
  # a source asked for by its key must have its archive
  has "$(LK_SOURCES="$TMP/sources.tsv" lookup_build all ph 2>&1)" "ph: no archive"; LK_SOURCES="$TMP/sources.tsv" fails lookup_build all ph; }

t_install_index_checks_the_asset_and_replaces_the_index_whole() { setup_cfg; local idx="$TMP/index"; stub pkill ':'
  fake_index "$TMP/new/ee" "$UUID"; tar -C "$TMP/new" -czf "$TMP/good.tar.gz" ee
  # an index of another archive version is replaced whole: none of its files stay
  fake_index "$idx/ee" ffffffffffffffffffffffffffffffff; touch "$idx/ee/alias.bin"
  install_index "$TMP/good.tar.gz" "$idx" ee "$UUID"; index_current "$idx/ee" "$UUID"; [ ! -e "$idx/ee/alias.bin" ]
  [ ! -e "$idx/.install-ee" ] && [ ! -e "$idx/ee.old" ]
  # refused, with the installed index kept: a file outside ee/, a link, another archive's index, not a tarball
  cp -a "$TMP/new" "$TMP/extra"; touch "$TMP/extra/stray"; tar -C "$TMP/extra" -czf "$TMP/extra.tar.gz" ee stray
  cp -a "$TMP/new" "$TMP/link"; ln -s /etc/passwd "$TMP/link/ee/dups.tsv"; tar -C "$TMP/link" -czf "$TMP/link.tar.gz" ee
  printf 'not gzip' >"$TMP/junk.tar.gz"
  for t in extra link junk; do fails install_index "$TMP/$t.tar.gz" "$idx" ee "$UUID"; index_current "$idx/ee" "$UUID"; done
  fails install_index "$TMP/good.tar.gz" "$idx" ee ffffffffffffffffffffffffffffffff; index_current "$idx/ee" "$UUID"
  [ ! -e "$idx/.install-ee" ]; eq "$(zim_uuid /dev/null)" ""; }

t_kiwix_pick_prefers_the_dump_an_index_exists_for() { setup_cfg
  printf '# header\nee\t%s_2026-08.zim\t%s\tee.tar.gz\tsha\t1\nwp\twikipedia_en_all_nopic_2026-06.zim\t%s\twp.tar.gz\tsha\t1\n' "$EE" "$UUID" "$UUID" >"$TMP/m.tsv"
  fake_repo "$TMP/m.tsv"
  kiwix_listing() { printf '<a href="%s_2026-08.zim">x</a>\n<a href="%s_2026-10.zim">y</a>\n' "$EE" "$EE"; }
  eq "$(kiwix_pick https://h/se/ "$EE")" "${EE}_2026-08.zim"; eq "$(indexed_archive "$EE")" "${EE}_2026-08.zim"
  # a dump Kiwix no longer lists gives way to the newest, and a source without an index gets the newest
  kiwix_listing() { printf '<a href="%s_2026-10.zim">y</a>\n<a href="%s_2026-12.zim">z</a>\n' "$EE" "$EE"; }
  eq "$(kiwix_pick https://h/se/ "$EE")" "${EE}_2026-12.zim"
  kiwix_listing() { printf '<a href="superuser.com_en_all_2026-10.zim">s</a>\n'; }; eq "$(kiwix_pick https://h/se/ superuser.com_en_all)" superuser.com_en_all_2026-10.zim
  # a prefix names one archive: the full-image Wikipedia is never taken for the index of the one without pictures
  eq "$(indexed_archive wikipedia_en_all)" ""; eq "$(indexed_archive wikipedia_en_all_maxi)" ""
  eq "$(indexed_archive wikipedia_en_all_nopic)" wikipedia_en_all_nopic_2026-06.zim; }

t_check_indexes_compares_each_asset_with_the_manifest() { local out
  mkdir -p "$TMP/repo/manifests" "$TMP/repo/tests"; cp "$ENCY_REPO/tests/check_indexes.sh" "$TMP/repo/tests/"
  printf 'INDEX_URL=https://h/rel\n' >"$TMP/repo/manifests/versions.env"
  printf '# header\nee\ta.zim\tu\tee-a.tar.gz\tsha\t123\nph\tb.zim\tu\tph-b.tar.gz\tsha\t456\n' >"$TMP/repo/manifests/indexes.tsv"
  stub curl 'case "$*" in *ee-a.tar.gz*) printf "HTTP/2 302\r\nlocation: x\r\n\r\nHTTP/2 200\r\ncontent-length: 123\r\n\r\n" ;; *) exit 22 ;; esac'
  out=$(bash "$TMP/repo/tests/check_indexes.sh" 2>&1) && { echo "a missing asset passed"; return 1; }
  has "$out" "ph: ph-b.tar.gz from https://h/rel: 0 bytes, the manifest says 456"; has "$out" "2 listed, 1 missing or of the wrong size"
  stub curl 'printf "HTTP/2 200\r\ncontent-length: $(case "$*" in *ee-a*) echo 123 ;; *) echo 456 ;; esac)\r\n\r\n"'
  has "$(bash "$TMP/repo/tests/check_indexes.sh" 2>&1)" "2 listed, 0 missing"; }
