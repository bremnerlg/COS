# shellcheck shell=bash
# cos-index add / remove / folders: your own folders searched with the books, with a stub systemctl for the timer.

CI="$ENCY_REPO/bin/cos-index"
TEXT="$HOME/.local/share/llm-models/books-text"

# index_setup: a books folder named in COS's env file, a project folder with notes, an ignored file and
# node_modules, and a systemctl that logs and accepts everything
index_setup() {
  mkdir -p "$HOME/.config/cos" "$TMP/books" "$TMP/proj/docs" "$TMP/proj/node_modules/pkg" "$TMP/proj/private"
  printf 'LOOKUP_BOOKS="%s"\n' "$TMP/books" >"$HOME/.config/cos/env"
  echo "# A book" >"$TMP/books/book.md"
  echo "# Wiring notes: the BME280 sits on I2C at 0x76" >"$TMP/proj/docs/wiring.md"
  echo "# secret" >"$TMP/proj/private/keys.md"
  echo "# a package readme" >"$TMP/proj/node_modules/pkg/README.md"
  echo "private" >"$TMP/proj/.cosignore"
  stub systemctl 'echo "systemctl $*" >>"$TMP/systemctl.log"'
}

t_cos_index_add_searches_a_folder_with_the_books_and_refreshes_it_hourly() {
  index_setup
  out=$("$CI" add "$TMP/proj" --name "bench notes" 2>&1)
  has "$out" "added 'bench notes'"
  eq "$(grep -v '^#' "$HOME/.config/cos/folders.tsv")" "bench notes	$(cd "$TMP/proj" && pwd -P)"
  [ -f "$TEXT/bench notes - docs - wiring.txt" ]; [ -f "$TEXT/book.txt" ]
  has "$(cat "$TEXT/bench notes - docs - wiring.txt")" "0x76"
  fails ls "$TEXT/"*keys* 2>/dev/null; fails ls "$TEXT/"*README* 2>/dev/null       # .cosignore and node_modules
  has "$(cat "$HOME/.config/systemd/user/cos-index.timer")" "OnCalendar=hourly"
  has "$(cat "$HOME/.config/systemd/user/cos-index.service")" "ExecStart=$HOME/.local/bin/cos-index books"
  has "$(cat "$TMP/systemctl.log")" "systemctl --user enable --now cos-index.timer"
  eq "$("$CI" folders)" "bench notes: $(cd "$TMP/proj" && pwd -P)"
}

t_cos_index_add_refuses_overlaps_taken_names_and_the_home_folder() {
  index_setup; mkdir -p "$TMP/other"
  "$CI" add "$TMP/proj" >/dev/null 2>&1
  has "$("$CI" add "$TMP/proj/docs" 2>&1)" "overlaps 'proj'"
  has "$("$CI" add "$TMP/other" --name proj 2>&1)" "the name 'proj' is taken"
  has "$("$CI" add "$TMP/books" 2>&1)" "overlaps the books folder"
  has "$("$CI" add "$HOME" 2>&1)" "too broad"
  has "$("$CI" add "$TMP/other" --name 'a/b' 2>&1)" "a name is letters"
  has "$("$CI" add "$TMP/nowhere" 2>&1)" "no folder at"
  eq "$(grep -cv '^#' "$HOME/.config/cos/folders.tsv")" 1
}

t_cos_index_remove_takes_the_folder_out_of_kb_and_the_last_one_the_timer() {
  index_setup; mkdir -p "$TMP/two"; echo "# two" >"$TMP/two/two.md"
  "$CI" add "$TMP/proj" >/dev/null 2>&1; "$CI" add "$TMP/two" >/dev/null 2>&1
  has "$("$CI" remove proj 2>&1)" "removed 'proj'"
  fails ls "$TEXT/proj - "* 2>/dev/null; [ -f "$TEXT/two - two.txt" ]; [ -f "$TMP/proj/docs/wiring.md" ]   # its files stay
  [ -f "$HOME/.config/systemd/user/cos-index.timer" ]                                         # one folder left
  "$CI" remove two >/dev/null 2>&1
  [ ! -e "$HOME/.config/systemd/user/cos-index.timer" ]; has "$(cat "$TMP/systemctl.log")" "disable --now cos-index.timer"
  eq "$("$CI" folders)" "no folders: cos-index add DIR"
  has "$("$CI" remove nothing 2>&1)" "no folder named 'nothing'"
}

t_cos_index_keeps_files_that_differ_only_by_extension_apart() {
  index_setup
  echo "# notes in Markdown" >"$TMP/proj/docs/notes.md"; echo "notes in plain text" >"$TMP/proj/docs/notes.txt"
  "$CI" add "$TMP/proj" >/dev/null 2>&1
  has "$(cat "$TEXT/proj - docs - notes.md.txt")" "notes in Markdown"
  has "$(cat "$TEXT/proj - docs - notes.txt.txt")" "notes in plain text"
  [ -f "$TEXT/proj - docs - wiring.txt" ]                                    # a name of its own keeps no extension
}

t_cos_index_book_filter_keeps_to_the_folder_named() {
  index_setup; mkdir -p "$TMP/docs"
  echo "# Sensor wiring: the BME280 sits on I2C at 0x76" >"$TMP/docs/wiring.md"
  echo "# Reading the BME280 with the I2C driver" >"$TMP/books/ESP-IDF docs on sensors.md"   # "docs" in a title
  "$CI" add "$TMP/docs" >/dev/null 2>&1
  out=$(python3 "$ENCY_REPO/cartridges/bin/kb" search BME280 --book docs)
  has "$out" "docs - wiring"
  case "$out" in *"ESP-IDF docs on sensors"*) echo "a book outside the folder was searched: $out"; return 1 ;; esac
  has "$(python3 "$ENCY_REPO/cartridges/bin/kb" search BME280 --book sensors)" "ESP-IDF docs on sensors"   # titles still match
}

t_cos_index_books_without_folders_keeps_the_folders_copies() {
  index_setup
  "$CI" add "$TMP/proj" >/dev/null 2>&1
  echo "# Another book" >"$TMP/books/another.md"
  out=$(python3 "$ENCY_REPO/bin/books-index" "$TMP/books" --no-folders --no-kb 2>&1)
  has "$out" "0 removed"; [ -f "$TEXT/another.txt" ]
  [ -f "$TEXT/proj - docs - wiring.txt" ]; has "$(cat "$TEXT/.sources.tsv")" "proj - docs - wiring.txt"
}
