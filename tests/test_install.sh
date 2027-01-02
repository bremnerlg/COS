t_default_for_picks_the_tuned_model_when_it_fits() {   # no speed probe: the rule from the detected hardware alone
  eq "$(default_for core 4096 16000)" qwen35-4b; eq "$(default_for core 24576 64000)" qwen35-4b      # bigger only by hand
  eq "$(default_for fast 8192 32000)" qwen35-4b-mtp; eq "$(default_for abl 4096 16000)" qwen35-4b-heretic
  eq "$(default_for uabl 4096 16000)" qwen35-4b-mtp-heretic-uabl; eq "$(default_for uabl 24576 64000)" qwen35-4b-mtp-heretic-uabl
  eq "$(default_for uabl 3000 16000)" qwen35-2b-heretic-uabl      # the tuned one does not fit: the largest that does
  eq "$(default_for core 1024 16000)" qwen35-0.8b                 # nothing fits the GPU: the smallest
  eq "$(default_for nothing 4096 16000)" skip
  for s in core fast; do eq "$(cat_rows | awk -F'\t' -v s=$s '$2 == s' | wc -l)" 5; done
  eq "$(cat_rows | awk -F'\t' '$2 == "abl"' | wc -l)" 3; eq "$(cat_rows | awk -F'\t' '$2 == "uabl"' | wc -l)" 6
  cat_rows | awk -F'\t' '{ if (prev[$2] != "" && $4 < prev[$2]) { print "not weakest-first: " $1; exit 1 } prev[$2] = $4 }'; }

t_default_for_with_a_speed_probe_picks_the_strongest_that_reaches_the_target() {   # rates: GPU and CPU tok/s of the probe
  local s id
  for s in core fast abl uabl; do                     # a card that holds the tuned model: never heavier than it
    for m in "4096 16000 250 32" "24576 64000 600 60"; do set -- $m
      id=$(default_for "$s" "$1" "$2" "$3" "$4"); eq "$id" "$(awk -F'\t' -v s="profiles/$s" '$10 == s { print $1; exit }' <(cat_rows))"; done; done
  eq "$(default_for core 0 16000 0 32)" qwen35-0.8b               # CPU only: the 0.8B reaches 20 tok/s, the 2B does not
  eq "$(default_for fast 0 16000 0 60)" qwen35-2b-mtp             # a faster CPU: the 2B reaches it
  eq "$(default_for core 2048 16000 180 30)" qwen35-2b            # a 2 GB card: the 2B, partly on the GPU
  eq "$(default_for uabl 2048 16000 180 30)" qwen35-2b-heretic-uabl
  eq "$(default_for abl 0 8000 0 12)" qwen35-4b-heretic           # nothing reaches it: the fastest that runs
  eq "$(default_for core 0 3000 0 5)" qwen35-0.8b                 # nothing runs here: the smallest, as without a probe
  eq "$(default_for core 8000 16000 50 0)" qwen35-2b              # a CPU under 1 tok/s: the models all on the GPU
  ENCY_CONFIG="$TMP/t.env"; : >"$ENCY_CONFIG"; kv_set "$ENCY_CONFIG" SPEED_TARGET 10
  eq "$(speed_target)" 10; eq "$(default_for core 0 16000 0 32)" qwen35-2b     # a lower target: a stronger model
  kv_set "$ENCY_CONFIG" SPEED_TARGET 5; eq "$(default_for core 0 16000 0 32)" qwen35-4b
  kv_set "$ENCY_CONFIG" SPEED_TARGET lots; eq "$(speed_target)" 20
  # the probe this machine measured is used when no rates are given
  ENCY_STATE="$TMP/state"; kv_set "$ENCY_STATE" probe_gpu_tps 0; kv_set "$ENCY_STATE" probe_cpu_tps 32
  eq "$(probe_result)" "0 32"; eq "$(default_for core 0 16000)" qwen35-0.8b
  has "$(est_label qwen35-0.8b 0)" "~32 tok/s here"
  kv_set "$ENCY_STATE" probe_cpu_tps ""; eq "$(probe_result)" ""; eq "$(est_label qwen35-0.8b 0)" ""; }

t_wizard_auto_writes_answers() { ENCY_YES=1; ENCY_CONFIG="$TMP/a.env"; laptop
  wizard 2>/dev/null; for k in DATA_DIR VRAM_MIB BACKEND SLOT_core SLOT_fast SLOT_abl SLOT_uabl KIWIX LOOKUP_BUILD DESKTOP; do [ -n "$(kv_get "$ENCY_CONFIG" $k)" ] || { echo "missing $k"; return 1; }; done
  grep -q '^KIWIX_DIR=$' "$ENCY_CONFIG" || { echo "missing KIWIX_DIR"; return 1; }
  grep -q '^BOOKS_DIR=$' "$ENCY_CONFIG" || { echo "missing BOOKS_DIR"; return 1; }
  eq "$(kv_get "$ENCY_CONFIG" SLOT_core)" auto; eq "$(cfg SLOT_core)" qwen35-4b; eq "$(kv_get "$ENCY_CONFIG" KIWIX)" "wpn ee"; eq "$(kv_get "$ENCY_CONFIG" LOOKUP_BUILD)" no
  ENCY_CONFIG="$TMP/b.env"; ENCY_DATA_DEFAULT='~/data//'; wizard 2>/dev/null; eq "$(kv_get "$ENCY_CONFIG" DATA_DIR)" "$HOME/data"; }
t_wizard_keeps_gpu_answers_when_no_gpu_is_visible() { ENCY_YES=1; ENCY_CONFIG="$TMP/g.env"; laptop; rm -rf "$ENCY_ROOT/sys"
  printf 'BACKEND=vulkan\nVRAM_MIB=4096\n' >"$ENCY_CONFIG"
  fails wizard; eq "$(kv_get "$ENCY_CONFIG" BACKEND)" vulkan; eq "$(ls "$TMP" | grep -c '^g.env.bak')" 0
  # a CPU setup, or a new one, goes ahead on the CPU
  printf 'BACKEND=cpu\n' >"$ENCY_CONFIG"; wizard 2>/dev/null; eq "$(kv_get "$ENCY_CONFIG" BACKEND)" cpu; }
t_wizard_cancel_keeps_answers_and_seeds_previous_values() {
  laptop; ENCY_CONFIG="$TMP/w.env"; ENCY_PLAIN=1; ENCY_YES=0
  local old_data="$TMP/old data" old_books="$TMP/old books" new_books="$TMP/new books" seen="$TMP/seen"
  mkdir -p "$old_books" "$new_books"
  kv_set "$ENCY_CONFIG" DATA_DIR "$old_data"; kv_set "$ENCY_CONFIG" BOOKS_DIR "$old_books"
  kv_set "$ENCY_CONFIG" CUSTOM keepme
  printf '%s\n' "$old_books/a.pdf" >"$ENCY_CONFIG.books"
  ui_msg() { :; }; ui_yesno() { return 1; }; ui_radio() { echo "$2"; }; ui_menu() { echo "$2"; }
  ui_checklist() { case "$1" in Assistants*) echo core ;; *) echo "" ;; esac; }
  pick_dir() { printf '%s\n' "$2" >>"$seen"; echo "$new_books"; }
  ui_input() { printf '%s\n' "$2" >>"$seen"; echo "$TMP/new data"; }
  ( wizard ) >/dev/null 2>&1 || true
  eq "$(kv_get "$ENCY_CONFIG" CUSTOM)" keepme
  eq "$(kv_get "$ENCY_CONFIG" DATA_DIR)" "$old_data"
  eq "$(kv_get "$ENCY_CONFIG" BOOKS_DIR)" "$old_books"
  eq "$(cat "$ENCY_CONFIG.books")" "$old_books/a.pdf"
  has "$(cat "$seen")" "$old_books"; has "$(cat "$seen")" "$old_data"
  fails ls "$TMP"/w.env.new.*
  # accepting the wizard keeps hand-set keys and writes the new answers together with the sidecar
  ui_yesno() { return 0; }; ui_checklist() { case "$1" in Assistants*) echo core ;; Options*) echo "" ;; *) echo "" ;; esac; }
  pick_dir() { echo "$new_books"; }; ui_input() { echo "$TMP/new data"; }
  ( wizard ) >/dev/null 2>&1
  eq "$(kv_get "$ENCY_CONFIG" CUSTOM)" keepme
  eq "$(kv_get "$ENCY_CONFIG" DATA_DIR)" "$TMP/new data"
  eq "$(kv_get "$ENCY_CONFIG" BOOKS_DIR)" "$new_books"
  eq "$(cat "$ENCY_CONFIG.books")" "$old_books/a.pdf"
}

t_main_options_and_dry_run_install() { out=$(main --help); has "$out" "--seed"; has "$out" "existing Kiwix"; fails main --bogus
  laptop; fails main --config; fails main --seed; has "$(main check 2>&1)" "1. NVIDIA Test GPU: 4.0 GB VRAM, CUDA 13"
  ENCY_CONFIG="$TMP/none.env"; fails main --config "$TMP/none.env"
  out=$( (main --yes --dry-run --config "$TMP/new.env") 2>&1 || true); has "$out" "no config"
  kiwix_latest() { echo "${2}_2026-10.zim"; }; out=$( (ENCY_DATA_DEFAULT="$TMP/data" main --yes --dry-run) 2>&1 || true); has "$out" "== packages"; has "$out" "== verify"; has "$out" "COS is installed"; }

t_paths_expand_and_abspath() {
  mkdir -p "$TMP/a b" "$HOME/books"
  eq "$(expand_path '~')" "$HOME"
  eq "$(expand_path '~/books')" "$HOME/books"
  eq "$(expand_path '~user/x')" '~user/x'
  eq "$(expand_path '/x/~/y')" '/x/~/y'
  eq "$(expand_path '')" ''
  eq "$(abspath '~/books')" "$HOME/books"
  eq "$(abspath "$TMP/a b//")" "$TMP/a b"
  eq "$(abspath '/')" '/'
  eq "$(abspath '')" ''
  ( cd "$TMP" && eq "$(abspath 'a b')" "$TMP/a b" )
  [ "$(abspath "$TMP/a b/../a b")" -ef "$TMP/a b" ]
}

t_pick_dir_existing_paths() {
  mkdir -p "$TMP/dir with space" "$HOME/books" "$TMP/od=d #1"; : >"$TMP/file"
  ENCY_YES=1
  eq "$(pick_dir p '')" ''
  eq "$(pick_dir p "$TMP/dir with space/")" "$TMP/dir with space"
  eq "$(pick_dir p "$TMP/od=d #1")" "$TMP/od=d #1"
  eq "$(pick_dir p '~/books')" "$HOME/books"
  eq "$(pick_dir p '/')" '/'
  ( cd "$TMP" && eq "$(pick_dir p 'dir with space')" "$TMP/dir with space" )
  ENCY_YES=0 ENCY_PLAIN=1
  eq "$(printf '\n' | pick_dir p "$TMP/dir with space" 2>/dev/null)" "$TMP/dir with space"
  eq "$(printf '%s\n' "$TMP/file" | pick_dir p '' 2>/dev/null)" ''
  has "$(printf '%s\n' "$TMP/file" | pick_dir p '' 2>&1 >/dev/null)" "not a directory"
  eq "$(printf '%s\n%s\n' "$TMP/file" "$TMP/dir with space" | pick_dir p '' 2>/dev/null)" "$TMP/dir with space"
}

t_kiwix_source_and_zim_found() {
  eq "$(kiwix_source wp)" wp; eq "$(kiwix_source wpn)" wp; eq "$(kiwix_source ee)" ee; eq "$(kiwix_source so)" so
  mkdir -p "$TMP/lib/kiwix"
  : >"$TMP/lib/kiwix/wikipedia_en_all_nopic_2025-01.zim"
  : >"$TMP/lib/kiwix/wikipedia_en_all_nopic_2025-06.zim"
  : >"$TMP/lib/kiwix/electronics.stackexchange.com_en_all_2024-05.zim"
  : >"$TMP/lib/kiwix/wikipedia_en_all_nopic_2025-06.zim.part"
  : >"$TMP/lib/kiwix/other_corpus.zim"
  local out; out=$(zim_found "$TMP/lib")
  eq "$(printf '%s\n' "$out" | awk -F'\t' '$1 == "wp" { print $2 }')" "$TMP/lib/kiwix/wikipedia_en_all_nopic_2025-06.zim"
  eq "$(printf '%s\n' "$out" | awk -F'\t' '$1 == "ee" { print $2 }')" "$TMP/lib/kiwix/electronics.stackexchange.com_en_all_2024-05.zim"
  eq "$(printf '%s\n' "$out" | wc -l)" 2
  eq "$(zim_found "$TMP/none")" ''
  eq "$(zim_found '')" ''
  mkdir -p "$TMP/nested/kiwix"; : >"$TMP/nested/kiwix/wikipedia_en_all_maxi_2024-01.zim"
  eq "$(zim_found "$TMP/nested" | awk -F'\t' '$1 == "wp" { print $2 }')" "$TMP/nested/kiwix/wikipedia_en_all_maxi_2024-01.zim"
}

t_link_zims_links_archives() {
  mkdir -p "$TMP/lib/kiwix" "$TMP/dest"
  : >"$TMP/lib/kiwix/wikipedia_en_all_nopic_2025-06.zim"
  : >"$TMP/lib/kiwix/electronics.stackexchange.com_en_all_2025-01.zim"
  printf 'real file\n' >"$TMP/dest/electronics.stackexchange.com_en_all_2025-01.zim"
  link_zims "$TMP/lib" "$TMP/dest" 2>/dev/null
  eq "$(readlink "$TMP/dest/wikipedia_en_all_nopic_2025-06.zim")" "$TMP/lib/kiwix/wikipedia_en_all_nopic_2025-06.zim"
  eq "$(cat "$TMP/dest/electronics.stackexchange.com_en_all_2025-01.zim")" "real file"
  ln -sfn /nonexistent "$TMP/dest/wikipedia_en_all_nopic_2025-06.zim"
  link_zims "$TMP/lib" "$TMP/dest" 2>/dev/null
  eq "$(readlink "$TMP/dest/wikipedia_en_all_nopic_2025-06.zim")" "$TMP/lib/kiwix/wikipedia_en_all_nopic_2025-06.zim"
}

t_guess_books_dir_layouts() {
  mkdir -p "$TMP/lib/kiwix" "$TMP/lib/Pdfs" "$TMP/plain"
  eq "$(guess_books_dir "$TMP/lib/kiwix")" "$TMP/lib"
  eq "$(guess_books_dir "$TMP/lib")" "$TMP/lib"
  eq "$(guess_books_dir '')" ''
  eq "$(guess_books_dir "$TMP/plain")" ''
  mkdir -p "$HOME/Documents/notes/Books"
  eq "$(guess_books_dir "$TMP/plain")" "$HOME/Documents/notes/Books"
}

t_pick_books_writes_selection() {
  ENCY_YES=1
  mkdir -p "$TMP/books/Pdfs" "$TMP/books/Epubs" "$TMP/books/sub"
  : >"$TMP/books/Pdfs/one.pdf"; : >"$TMP/books/Pdfs/two words.PDF"
  : >"$TMP/books/Epubs/three.epub"; : >"$TMP/books/sub/four.md"; : >"$TMP/books/cover.jpg"
  ln -s "$TMP/books/Pdfs/one.pdf" "$TMP/books/linked.pdf"
  eq "$(book_files "$TMP/books" | tr '\0' '\n' | wc -l)" 5                                   # not the .jpg
  local sidecar="$TMP/answers.env.books"
  pick_books "$TMP/books" "$sidecar" 2>/dev/null
  eq "$(grep -c '^/' "$sidecar")" 5
  has "$(cat "$sidecar")" "$TMP/books/linked.pdf"
  has "$(cat "$sidecar")" "$TMP/books/Pdfs/two words.PDF"
  has "$(cat "$sidecar")" "$TMP/books/Epubs/three.epub"
  has "$(cat "$sidecar")" "$TMP/books/sub/four.md"
  has "$(cat "$sidecar")" "$TMP/books/Pdfs/one.pdf"
  ! grep -q cover.jpg "$sidecar"
  mkdir -p "$TMP/none"; pick_books "$TMP/none" "$TMP/none.books" 2>/dev/null
  [ ! -f "$TMP/none.books" ]
  ENCY_YES=0 ENCY_PLAIN=1
  printf 'n\ny\nn\nn\nn\n' | pick_books "$TMP/books" "$TMP/some.books" 2>/dev/null
  eq "$(grep -c '^/' "$TMP/some.books")" 1
  ENCY_DRY_RUN=1; rm -f "$sidecar"; pick_books "$TMP/books" "$sidecar" 2>/dev/null
  [ ! -f "$sidecar" ]
}

t_stage_library_links_and_guards() {
  local data="$TMP/data" lib="$TMP/lib" books="$TMP/books" sidecar="$TMP/a.env.books"
  ENCY_CONFIG="$TMP/a.env"
  mkdir -p "$lib/kiwix" "$books/Pdfs" "$books/Epubs" "$books/sub"
  : >"$lib/kiwix/wikipedia_en_all_nopic_2026-01.zim"
  : >"$books/Pdfs/a.pdf"; : >"$books/Pdfs/two words.pdf"; : >"$books/Epubs/b.epub"; : >"$books/sub/c.md"
  kv_set "$ENCY_CONFIG" DATA_DIR "$data"; kv_set "$ENCY_CONFIG" KIWIX_DIR "$lib"; kv_set "$ENCY_CONFIG" BOOKS_DIR "$books"
  printf '%s\n' "$books/Pdfs/a.pdf" "$books/Pdfs/two words.pdf" "$books/Epubs/b.epub" "$books/sub/c.md" >"$sidecar"
  stage_library 2>/dev/null
  [ -d "$data/kiwix" ] && [ ! -L "$data/kiwix" ]
  [ -L "$data/kiwix/wikipedia_en_all_nopic_2026-01.zim" ]
  eq "$(readlink "$data/Pdfs/a.pdf")" "$(readlink -f "$books/Pdfs/a.pdf")"
  eq "$(readlink "$data/Pdfs/two words.pdf")" "$(readlink -f "$books/Pdfs/two words.pdf")"
  eq "$(readlink "$data/Epubs/b.epub")" "$(readlink -f "$books/Epubs/b.epub")"
  eq "$(readlink "$data/c.md")" "$(readlink -f "$books/sub/c.md")"
  stage_library 2>/dev/null; [ -L "$data/Pdfs/a.pdf" ]
  # an existing real file is never overwritten
  rm "$data/Pdfs/a.pdf"; printf 'user content\n' >"$data/Pdfs/a.pdf"
  stage_library 2>/dev/null; eq "$(cat "$data/Pdfs/a.pdf")" "user content"
  # deselecting prunes only links into this books folder; links elsewhere stay
  : >"$books/Pdfs/old.pdf"; ln -s "$books/Pdfs/old.pdf" "$data/Pdfs/old.pdf"; ln -s /etc/hostname "$data/Epubs/keep.epub"
  printf '%s\n' "$books/Pdfs/two words.pdf" >"$sidecar"
  stage_library 2>/dev/null
  [ ! -e "$data/Pdfs/old.pdf" ] && [ ! -L "$data/Pdfs/old.pdf" ]
  [ ! -e "$data/Epubs/b.epub" ]; [ -L "$data/Epubs/keep.epub" ]
  eq "$(cat "$data/Pdfs/a.pdf")" "user content"
  # links left behind by deleted books are pruned too (they no longer resolve)
  rm "$books/Pdfs/two words.pdf"; ln -s "$books/Pdfs/gone.pdf" "$data/Pdfs/gone.pdf"
  stage_library 2>/dev/null
  [ ! -L "$data/Pdfs/two words.pdf" ]; [ ! -L "$data/Pdfs/gone.pdf" ]
  # a Kiwix folder inside the books folder must survive pruning
  rm -rf "$data"; mkdir -p "$books/kiwix"; : >"$books/kiwix/wikipedia_en_all_nopic_2025-09.zim"
  kv_set "$ENCY_CONFIG" KIWIX_DIR "$books/kiwix"
  stage_library 2>/dev/null; [ -L "$data/kiwix" ]; eq "$(readlink "$data/kiwix")" "$books/kiwix"
  # an existing DATA_DIR/kiwix folder gets per-archive links instead
  rm -rf "$data/kiwix"; mkdir -p "$data/kiwix"; kv_set "$ENCY_CONFIG" KIWIX_DIR "$lib"
  stage_library 2>/dev/null; [ -L "$data/kiwix/wikipedia_en_all_nopic_2026-01.zim" ]
  # archives in subfolders are linked individually, so the flat indexer still sees them
  rm -rf "$data"; mkdir -p "$TMP/nested/wiki"; : >"$TMP/nested/wiki/wikipedia_en_all_maxi_2025-01.zim"
  kv_set "$ENCY_CONFIG" KIWIX_DIR "$TMP/nested"
  stage_library 2>/dev/null
  [ -d "$data/kiwix" ] && [ ! -L "$data/kiwix" ]
  [ -L "$data/kiwix/wikipedia_en_all_maxi_2025-01.zim" ]
  # missing folders only warn; a missing selection file means "all books"
  kv_set "$ENCY_CONFIG" KIWIX_DIR "$TMP/gone"; kv_set "$ENCY_CONFIG" BOOKS_DIR "$TMP/gone2"
  stage_library 2>/dev/null
  kv_set "$ENCY_CONFIG" KIWIX_DIR "$lib"; kv_set "$ENCY_CONFIG" BOOKS_DIR "$books"; rm -f "$sidecar"
  stage_library 2>/dev/null; [ -L "$data/Epubs/b.epub" ]
  # two selected books with the same file name: one link, a warning, never a silent retarget
  rm -rf "$data"; mkdir -p "$books/x" "$books/y"; : >"$books/x/same.pdf"; : >"$books/y/same.pdf"
  printf '%s\n' "$books/x/same.pdf" "$books/y/same.pdf" >"$sidecar"
  has "$(stage_library 2>&1)" "share the file name"
  [ -L "$data/Pdfs/same.pdf" ]
  case "$(readlink "$data/Pdfs/same.pdf")" in
    "$(readlink -f "$books/x/same.pdf")"|"$(readlink -f "$books/y/same.pdf")") ;;
    *) echo "unexpected link target"; return 1 ;;
  esac
  # dry-run changes nothing
  ENCY_DRY_RUN=1; rm -rf "$data"
  has "$(stage_library 2>&1)" "ln -s"
  [ ! -e "$data" ]
}

t_paths_answers_round_trip() {
  local data="$TMP/data = #1" lib="$TMP/kiwix folder" books="$TMP/books = #2"
  ENCY_CONFIG="$TMP/answers = #3.env"
  mkdir -p "$lib/kiwix" "$books/Pdfs"
  : >"$lib/kiwix/wikipedia_en_all_maxi_2025-02.zim"; : >"$books/Pdfs/a book.pdf"
  kv_set "$ENCY_CONFIG" DATA_DIR "$data"; kv_set "$ENCY_CONFIG" KIWIX_DIR "$lib"; kv_set "$ENCY_CONFIG" BOOKS_DIR "$books"
  eq "$(cfg DATA_DIR)" "$data"; eq "$(cfg KIWIX_DIR)" "$lib"; eq "$(cfg BOOKS_DIR)" "$books"
  printf '%s\n' "$books/Pdfs/a book.pdf" >"$ENCY_CONFIG.books"
  stage_library 2>/dev/null
  [ -d "$data/kiwix" ] && [ ! -L "$data/kiwix" ]
  [ -L "$data/kiwix/wikipedia_en_all_maxi_2025-02.zim" ]
  [ -L "$data/Pdfs/a book.pdf" ]; eq "$(readlink "$data/Pdfs/a book.pdf")" "$(readlink -f "$books/Pdfs/a book.pdf")"
  # a books folder reached through a symlink is canonicalised, so re-runs and pruning still match
  rm -rf "$data"; ln -s "$books" "$TMP/books link"
  kv_set "$ENCY_CONFIG" BOOKS_DIR "$TMP/books link"
  printf '%s\n' "$TMP/books link/Pdfs/a book.pdf" >"$ENCY_CONFIG.books"
  stage_library 2>/dev/null
  eq "$(readlink "$data/Pdfs/a book.pdf")" "$(readlink -f "$books/Pdfs/a book.pdf")"
  [ -L "$data/kiwix/wikipedia_en_all_maxi_2025-02.zim" ]
  # a hand-edited selection file may use relative names and ~
  : >"$books/Pdfs/rel.pdf"; : >"$HOME/home.pdf"
  kv_set "$ENCY_CONFIG" BOOKS_DIR "$books"
  printf '%s\n' 'Pdfs/rel.pdf' '~/home.pdf' >"$ENCY_CONFIG.books"
  stage_library 2>/dev/null
  [ -L "$data/Pdfs/rel.pdf" ]; [ -L "$data/Pdfs/home.pdf" ]
  # a hand-edited answers file may use ~ for the Kiwix folder too
  mkdir -p "$HOME/kiwix home"; : >"$HOME/kiwix home/electronics.stackexchange.com_en_all_2025-01.zim"
  kv_set "$ENCY_CONFIG" KIWIX_DIR '~/kiwix home'; rm -rf "$data/kiwix"
  stage_library 2>/dev/null
  eq "$(readlink "$data/kiwix")" "$HOME/kiwix home"
}
t_stage_library_links_the_kiwix_folder_as_zim_dir() {
  local data="$TMP/data" lib="$TMP/lib" zims="$TMP/elsewhere/zims"; ENCY_CONFIG="$TMP/a.env"
  mkdir -p "$lib" "$TMP/elsewhere"; : >"$lib/wikipedia_en_all_nopic_2026-01.zim"
  kv_set "$ENCY_CONFIG" DATA_DIR "$data"; kv_set "$ENCY_CONFIG" KIWIX_DIR "$lib"; kv_set "$ENCY_CONFIG" ZIM_DIR "$zims"
  stage_library 2>/dev/null
  eq "$(readlink -f "$zims")" "$(readlink -f "$lib")"; [ ! -e "$data/kiwix" ]   # nothing in the data folder
  # ZIM_DIR as the Kiwix folder itself: already in place, nothing linked
  kv_set "$ENCY_CONFIG" ZIM_DIR "$lib"; has "$(stage_library 2>&1)" "ok: $lib is the Kiwix folder"; [ ! -L "$lib" ]; }
