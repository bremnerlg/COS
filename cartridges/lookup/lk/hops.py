"""Multi-step questions as a program: the model proposes steps, code runs each as a full gated lookup and does the arithmetic."""
import ast, operator, re, time

from . import card, engine, llm, norm, timing

DSYS = ("Break the question into the smallest factual lookups needed, each answerable from one encyclopedia article, Q&A page or book page. "
        "Write each step as a complete question. Refer to the result of an earlier step as {1}, {2}. Do not answer anything yourself. "
        "When comparing things, ask for exactly the same property, with the same words, for each of them (for example: maximum depth of X, maximum depth of Y). "
        "Arithmetic and comparison are not steps; describe them in final. If one lookup is enough, give one step that repeats the question.")
DS = llm.obj({"steps": {"type": "array", "minItems": 1, "maxItems": 4, "items": llm.obj({"id": {"type": "integer"}, "question": {"type": "string", "maxLength": 200}})},
              "final": {"type": "string", "maxLength": 240}})
FSYS = ("Combine ONLY the verified facts to answer the question. If arithmetic is needed, write it as a plain expression with numbers from the facts "
        "(digits, + - * / and parentheses only) and use the word RESULT in the answer where its value goes; otherwise leave expression empty. "
        "Do not add any name or number that is not in the facts.")
FS = llm.obj({"expression": {"type": "string", "maxLength": 80}, "answer": {"type": "string", "maxLength": 300}})

OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv, ast.USub: operator.neg}


def calc(expr):
    """Arithmetic without eval(): numbers and + - * / only."""
    def ev(n):
        if isinstance(n, ast.Expression): return ev(n.body)
        if isinstance(n, ast.Constant) and isinstance(n.value, (int, float)): return n.value
        if isinstance(n, ast.BinOp) and type(n.op) in OPS: return OPS[type(n.op)](ev(n.left), ev(n.right))
        if isinstance(n, ast.UnaryOp) and type(n.op) in OPS: return OPS[type(n.op)](ev(n.operand))
        raise ValueError("not plain arithmetic")
    v = ev(ast.parse(expr.replace(",", ""), mode="eval"))
    return round(v, 6) if isinstance(v, float) else v


def research(q, scope=None, progress=None):
    say = progress or (lambda s: None)
    t0 = time.time()
    timing.reset()
    from . import svc
    with timing.stage("services"): svc.ensure()
    say("breaking the question into steps")
    with timing.stage("decompose"): d = llm.ask(DSYS, q, DS, 500) or {"steps": [{"id": 1, "question": q}], "final": ""}
    steps, res = d["steps"][:4], {}
    trace = {"steps": []}
    for st in steps:
        sq = re.sub(r"\{(\d+)\}", lambda m: res.get(int(m.group(1)), {}).get("answer", "?"), st["question"])
        say(f"step {st['id']}: {sq[:80]}")
        r = engine.ask(sq, scope, reset=False)
        trace["steps"].append({"q": sq, "tier": r["tier"], "answer": r.get("answer", "")[:200]})
        res[st["id"]] = {"q": sq, "answer": r.get("answer", ""), "r": r}
        if r["tier"] in ("NOT FOUND", "CONFLICT"):
            why = f"step {st['id']} ({sq}) " + ("is not stated in the library" if r["tier"] == "NOT FOUND" else "has conflicting answers in the sources")
            out = {"tier": "NOT FOUND", "why": why, "answer": "", "steps": res, "notes": []}
            if r["tier"] == "CONFLICT": out["notes"].append("conflict in that step: " + "; ".join(a for a, _ in r.get("conflict", [])[:3]))
            return finish(out, q, trace, t0)
    if len(steps) == 1 and not str(d.get("final", "")).strip():   # no arithmetic or comparison: the step answers the question
        r["trace"]["research"] = trace
        timing.stamp(r["trace"], t0)
        return r
    facts = "\n".join(f"{i}. {v['q']} = {v['answer']}" for i, v in res.items())
    say("combining verified steps")
    out = None
    for attempt in (0, 1):
        with timing.stage("combine"): f = llm.ask(FSYS, f"Verified facts:\n{facts}\n\nQuestion: {q}" + ("\n\nYour previous answer used a name or number that is not in the facts. Use only the facts." if attempt else ""), FS, 300)
        if not f: continue
        value, expr = None, f["expression"].strip()
        if expr:
            try: value = calc(expr)
            except (ValueError, SyntaxError, ZeroDivisionError): value = None
            if value is None: continue
            # every number in the expression must be one of the facts' numbers
            if norm.untraceable(expr, [facts]): continue
        ans = f["answer"].replace("RESULT", f"{value:,}" if isinstance(value, (int, float)) else "")
        allowed = [facts, q] + ([f"{value:,}", str(value)] if value is not None else [])
        if norm.untraceable(ans, allowed): continue
        out = {"tier": "DERIVED", "answer": ans, "calc": f"{expr} = {value:,}" if value is not None else "", "steps": res}
        break
    if out is None:
        out = {"tier": "NOT FOUND", "why": "the verified steps could not be combined without adding unverified content", "answer": "", "steps": res}
    return finish(out, q, trace, t0)


def finish(out, q, trace, t0):
    lines = []
    if out["tier"] == "NOT FOUND":
        lines.append(f"NOT FOUND  {out['why']}")
    else:
        lines.append(card.wrap(f"ANSWER  {out['answer']}  (DERIVED from {len(out['steps'])} verified step{'s' if len(out['steps']) > 1 else ''})"))
        if out.get("calc"): lines.append(f"  computed: {out['calc']}")
    n = 0
    for i, v in out.get("steps", {}).items():
        r = v["r"]
        lines.append(card.wrap(f"STEP {i}  {v['q']}  ->  {v['answer'][:160] or r['tier']}  ({r['tier']})"))
        for s, p in r.get("quotes", [])[:2]:
            n += 1
            lines.append(card.wrap(f"[{n}] {card.cite(p)}  <{card.ref(p)}>", ind="    "))
            lines.append(card.wrap(f"\"{' '.join(s.split())[:240]}\"", ind="        "))
    for x in out.get("notes", []): lines.append(card.wrap("NOTE  " + x))
    timing.stamp(trace, t0)
    out["question"], out["trace"], out["text"] = q, trace, "\n".join(lines)[:card.MAX]
    out["steps"] = {k: {"q": v["q"], "answer": v["answer"], "tier": v["r"]["tier"]} for k, v in out.get("steps", {}).items()}
    return out
