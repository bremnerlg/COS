# shellcheck shell=bash
# Cartridge helpers that need no model: cart-eval's max_searches bound, its reading of a run's events, the eval sets
# that use the bound, and library-map's library line.

t_cart_eval_max_searches_fails_a_run_that_searched_too_often() {
  out=$(python3 -I - "$ENCY_REPO/cartridges/bin/cart-eval" <<'PY'
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("cart_eval", sys.argv[1])
spec = importlib.util.spec_from_loader("cart_eval", loader); m = importlib.util.module_from_spec(spec); loader.exec_module(m)
print(m.search_limit({"max_searches": 0}, 2, True, "answer='Saturday'"))
print(m.search_limit({"max_searches": 1}, 1, True, "ok"))
print(m.search_limit({}, 9, True, "no bound"))
print(m.search_limit({"max_searches": 0}, 1, False, "wrong answer"))
PY
)
  eq "$out" "(False, \"2 searches, want at most 0; answer='Saturday'\")
(True, 'ok')
(True, 'no bound')
(False, '1 search, want at most 0; wrong answer')"
}

t_cart_eval_quick_set_bounds_its_trivial_questions() {
  out=$(python3 -I -c '
import json, sys
items = [json.loads(l) for l in open(sys.argv[1])]
bounded = [i for i in items if "max_searches" in i]
assert all(isinstance(i["max_searches"], int) and 0 <= i["max_searches"] <= 1 for i in bounded), bounded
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

t_cart_eval_snapshot_copies_nested_extensions_system_prompt_and_skills() {
  local src="$TMP/agent" base="$TMP/base"
  mkdir -p "$src/extensions/voice" "$src/skills/demo" "$base/quick/evals"
  echo 'console.log(1);' >"$src/extensions/top.ts"; echo '// nested' >"$src/extensions/voice/index.ts"
  echo 'AGENTS' >"$src/AGENTS.md"; echo 'SYSTEM' >"$src/SYSTEM.md"; echo 'skill' >"$src/skills/demo/SKILL.md"
  echo '{"id":"q1","module":"quick","quick":true,"prompt":"hi","check":{"type":"regex","patterns":["x"]}}' >"$base/quick/evals/core.jsonl"
  out=$(python3 -I - "$ENCY_REPO/cartridges/bin/cart-eval" "$src" "$base" "$TMP/runs" <<'PY' 2>&1
import importlib.machinery, importlib.util, os, subprocess, sys, types
loader = importlib.machinery.SourceFileLoader("cart_eval", sys.argv[1])
spec = importlib.util.spec_from_loader("cart_eval", loader); m = importlib.util.module_from_spec(spec); loader.exec_module(m)
src, base, runs = (os.path.abspath(x) for x in sys.argv[2:5])
m.C, m.HOME = base, runs
calls = []
orig_run = subprocess.run
def fake_run(cmd, *a, **k):
    if cmd and str(cmd[0]).endswith(("qwen-server", "cos")):
        calls.append([str(x) for x in cmd]); return types.SimpleNamespace(returncode=0)
    return orig_run(cmd, *a, **k)
m.subprocess.run = fake_run
def fake_bounded(cmd, timeout, **k):                         # how cart-eval starts each COS run
    calls.append([str(x) for x in cmd]); return 0
m.cosplat.run_bounded = fake_bounded
m.main(["--snapshot", src, "--quick", "--ids", "q1", "--label", "snap"])
cos = next(c for c in calls if c[0].endswith("/cos"))
snap = os.path.join(m.C, "evalruns", "snap", "_config")
assert os.path.exists(os.path.join(snap, "extensions", "top.ts")), os.listdir(snap)
assert os.path.exists(os.path.join(snap, "extensions", "voice", "index.ts"))
assert os.path.exists(os.path.join(snap, "skills", "demo", "SKILL.md"))
assert os.path.exists(os.path.join(snap, "SYSTEM.md"))
assert os.path.join(snap, "extensions", "top.ts") in cos and os.path.join(snap, "extensions", "voice", "index.ts") in cos
assert "--no-skills" in cos and os.path.join(snap, "skills") in cos
assert any(x.startswith("SYSTEM") for x in cos)              # --system-prompt contents from SYSTEM.md
print("SNAPSHOT-OK")
PY
) || { echo "$out"; return 1; }
  has "$out" "SNAPSHOT-OK"
}

t_cart_eval_counts_searches_and_takes_the_desktop_reply_as_the_answer() {
  ev="$TMP/events.jsonl"
  cat >"$ev" <<'EOF'
{"type":"tool_execution_start","toolName":"math_check"}
{"type":"tool_execution_start","toolName":"lookup"}
{"type":"message_end","message":{"role":"custom","customType":"desktop","content":"[desktop] \"What's today's date?\": done, checked: Saturday 19 December 2026, 12:10 (EST)"}}
EOF
  out=$(python3 -I - "$ENCY_REPO/cartridges/bin/cart-eval" "$ev" <<'PY'
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("cart_eval", sys.argv[1])
spec = importlib.util.spec_from_loader("cart_eval", loader); m = importlib.util.module_from_spec(spec); loader.exec_module(m)
final, tools, searches, _, _ = m.parse_events(sys.argv[2])
print(tools, searches, final)
PY
)
  eq "$out" "2 1 [desktop] \"What's today's date?\": done, checked: Saturday 19 December 2026, 12:10 (EST)"
  printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"From the model."}]}}' >>"$ev"
  out=$(python3 -I - "$ENCY_REPO/cartridges/bin/cart-eval" "$ev" <<'PY'
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("cart_eval", sys.argv[1])
spec = importlib.util.spec_from_loader("cart_eval", loader); m = importlib.util.module_from_spec(spec); loader.exec_module(m)
print(m.parse_events(sys.argv[2])[0])
PY
)
  eq "$out" "From the model."                     # the model's own reply wins
}
