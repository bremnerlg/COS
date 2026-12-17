"""Where a lookup's time goes: wall time per stage, and the model and reranker time spent inside each stage."""
import json, statistics, threading, time
from contextlib import contextmanager

COUNTERS = ("llm_calls", "llm_s", "prompt_tokens", "gen_tokens", "rerank_calls", "rerank_s", "rerank_docs", "restarts")
SPENT = dict.fromkeys(COUNTERS, 0)
STAGES = {}
_lock = threading.Lock()


def reset():
    with _lock:
        SPENT.update(dict.fromkeys(COUNTERS, 0))
        STAGES.clear()


def add(**amounts):
    with _lock:
        for k, v in amounts.items(): SPENT[k] += v


@contextmanager
def stage(name):
    """Adds the wall time of the block, and the model and reranker seconds spent in it, to STAGES[name]."""
    t, llm0, rr0 = time.time(), SPENT["llm_s"], SPENT["rerank_s"]
    try:
        yield
    finally:
        with _lock:
            s = STAGES.setdefault(name, {"s": 0.0, "llm_s": 0.0, "rerank_s": 0.0})
            s["s"] += time.time() - t
            s["llm_s"] += SPENT["llm_s"] - llm0
            s["rerank_s"] += SPENT["rerank_s"] - rr0


def stamp(trace, t0):
    """Records the total time since t0 and what was spent, by counter and by stage, in a lookup's trace."""
    trace["total_s"] = round(time.time() - t0, 2)
    trace["spent"], trace["stages"] = report()


def _median(xs):
    return statistics.median(xs) if xs else 0.0


def report():
    """Rounded copies for a trace."""
    with _lock:
        spent = {k: round(v, 2) if isinstance(v, float) else v for k, v in SPENT.items()}
        stages = {n: {k: round(v, 2) for k, v in s.items()} for n, s in STAGES.items()}
    return spent, stages


def summary(lines):
    """Median seconds by result tier, overall and per stage, from traces log lines (JSON); lines without timings are skipped."""
    by = {}
    for line in lines:
        try: r = json.loads(line)
        except ValueError: continue
        if r.get("total_s") is not None: by.setdefault(r.get("tier") or "?", []).append(r)
    if not by: return "no timed lookups in the log yet"
    out = []
    for tier, rs in sorted(by.items(), key=lambda x: -len(x[1])):
        sp = [r.get("spent") or {} for r in rs]
        out.append(f"{tier}: {len(rs)} lookups, median {_median([r['total_s'] for r in rs]):.1f} s "
                   f"(model {_median([s.get('llm_s', 0) for s in sp]):.1f} s in {_median([s.get('llm_calls', 0) for s in sp]):.0f} calls, "
                   f"reranker {_median([s.get('rerank_s', 0) for s in sp]):.1f} s)")
        names = sorted({n for r in rs for n in (r.get("stages") or {})})
        for n in names:
            ss = [r["stages"][n] for r in rs if n in (r.get("stages") or {})]
            out.append(f"  {n:10s} {len(ss):4d}x  median {_median([x['s'] for x in ss]):6.1f} s  "
                       f"(model {_median([x['llm_s'] for x in ss]):.1f} s, reranker {_median([x['rerank_s'] for x in ss]):.1f} s)")
    return "\n".join(out)
