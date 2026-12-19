# shellcheck shell=bash
# Cartridge helpers that need no model: cart-eval's max_tools bound and the eval sets that use it, and library-map's
# library line.

t_cart_eval_max_tools_fails_a_run_with_too_many_tool_calls() {
  out=$(python3 -I - "$ENCY_REPO/cartridges/bin/cart-eval" <<'PY'
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("cart_eval", sys.argv[1])
spec = importlib.util.spec_from_loader("cart_eval", loader); m = importlib.util.module_from_spec(spec); loader.exec_module(m)
print(m.tool_limit({"max_tools": 0}, 2, True, "answer='Saturday'"))
print(m.tool_limit({"max_tools": 1}, 1, True, "ok"))
print(m.tool_limit({}, 9, True, "no bound"))
print(m.tool_limit({"max_tools": 0}, 1, False, "wrong answer"))
PY
)
  eq "$out" "(False, \"2 tool calls, want at most 0; answer='Saturday'\")
(True, 'ok')
(True, 'no bound')
(False, '1 tool calls, want at most 0; wrong answer')"
}

t_cart_eval_quick_set_bounds_its_trivial_questions() {
  out=$(python3 -I -c '
import json, sys
items = [json.loads(l) for l in open(sys.argv[1])]
bounded = [i for i in items if "max_tools" in i]
assert all(isinstance(i["max_tools"], int) and 0 <= i["max_tools"] <= 1 for i in bounded), bounded
assert len({i["id"] for i in items}) == len(items), "duplicate ids"
print(len(bounded))' "$ENCY_REPO/cartridges/quick/evals/core.jsonl")
  eq "$out" 4
}

t_library_map_names_esp_idf_only_when_its_docs_are_indexed() {
  mkdir -p "$HOME/.local/share/cartridges/bin" "$HOME/.local/share/cartridges/lookup"
  printf '#!/usr/bin/env bash\necho "book [c99] The C Programming Language"\n${KB_IDF:+echo "idf  [embedded,c99] ESP-IDF v6.1 docs: $KB_IDF documents (always searched)"}\n' \
    >"$HOME/.local/share/cartridges/bin/kb"
  chmod +x "$HOME/.local/share/cartridges/bin/kb"; printf "# key\tkind\tprefix\tlabel\tlang\n" >"$HOME/.local/share/cartridges/lookup/sources.tsv"
  out=$(python3 "$ENCY_REPO/cartridges/bin/library-map" --print)
  has "$out" "- kb_search: 1 books, reference cards. Exact values: isa (instructions)."
  out=$(KB_IDF=373 python3 "$ENCY_REPO/cartridges/bin/library-map" --print)
  has "$out" "- kb_search: 1 books, the ESP-IDF v6.1 docs (373), reference cards. Exact values: esp_reg (registers), isa (instructions)."
  printf '#!/usr/bin/env bash\necho "book [c99] The C Programming Language"\necho "book [] Notebook 2026-12-19 what-does-a-bme280-measure"\n' \
    >"$HOME/.local/share/cartridges/bin/kb"
  out=$(python3 "$ENCY_REPO/cartridges/bin/library-map" --print)
  has "$out" "- kb_search: 1 books, reference cards, your notebook (findings from past searches, titled Notebook DATE; check their sources)."
  case "$out" in *bme280*) echo "a note was listed as a book"; return 1 ;; esac
  case "$out" in *"Your folders"*) echo "folders named when there are none"; return 1 ;; esac
  mkdir -p "$HOME/.config/cos"; printf '# header\nbench notes\t/x\nproj\t/y\n' >"$HOME/.config/cos/folders.tsv"
  has "$(python3 "$ENCY_REPO/cartridges/bin/library-map" --print)" \
    '- Your folders, in kb_search (book="NAME" keeps to one): bench notes, proj. Their text is private: never put it in a web search or a web address.'
}
