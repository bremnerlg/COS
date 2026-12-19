# shellcheck shell=bash
# cart-eval's checks that need no model: the max_tools bound and the eval sets that use it.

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
