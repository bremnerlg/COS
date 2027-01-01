"""Evaluation sets and runners. Every set is split by a hash of the question: 'tune' may be looked at, 'test' is for the final check."""
import hashlib, json, os, random, sys, time

from . import conf, engine, judge, plan as planner, retrieve, svc

OUT = f"{conf.STATE}/evals"


def split_of(text):
    return "tune" if hashlib.md5(text.encode()).digest()[0] < 128 else "test"


def so_dup(split, n, src="so"):
    rows, seen = [], set()
    with open(f"{conf.INDEX}/{src}/dups.tsv", encoding="utf8", errors="replace") as f:
        for l in f:
            x = l.rstrip("\n").split("\t")
            if len(x) == 3 and len(x[0].split()) >= 4 and x[1] not in seen and split_of(x[1]) == split: seen.add(x[1]); rows.append(x)
    random.Random(17).shuffle(rows)
    return [{"q": a, "gold": f"questions/{b}", "self": f"questions/{c}"} for a, b, c in rows[:n]]


def run_so_dup(split, n, src="so", dense=True, plan=False, tag=""):
    """Candidate recall and ranking on real duplicate questions (the question's own page is removed)."""
    svc.ensure(llm=plan)
    os.makedirs(OUT, exist_ok=True)
    name = f"{OUT}/{src}-dup-{split}-{'dense' if dense else 'kw'}{'-plan' if plan else ''}{tag}.jsonl"
    done = {}
    if os.path.exists(name):
        for l in open(name):
            r = json.loads(l); done[r["q"]] = r
    items, t0 = so_dup(split, n, src), time.time()
    # questions whose canonical page is not in the archive cannot be found by anyone
    out = open(name, "a")
    for k, it in enumerate(items):
        if it["q"] in done: continue
        pl = planner.make(it["q"], [src]) if plan else planner.fallback(it["q"], [src])
        pl["sources"] = [src]
        P, dt = retrieve.nominate(it["q"], pl, [src], dense)
        P.c.pop((src, it["self"]), None)
        pool = {p for _, p in P.c}
        t = time.time()
        cs = judge.pages(it["q"], pl, P)
        feats = [{"p": c["p"], "rr": round(c["rr"], 3), "ts": round(c.get("ts", -99), 3), "s": c["s"], "ta": c["ta"], "ac": c["ac"], "rrf": round(c["rrf"], 5), "ch": c["ch"], "y": c["y"]} for c in cs]
        r = {"q": it["q"], "gold": it["gold"], "in_pool": it["gold"] in pool, "pool": len(pool), "rank": next((i + 1 for i, c in enumerate(cs) if c["p"] == it["gold"]), 0),
             "nom_s": round(dt, 2), "judge_s": round(time.time() - t, 2), "cands": feats, "plan": {x: pl[x] for x in ("questions", "tags", "passage")} if plan else None}
        out.write(json.dumps(r) + "\n"); out.flush()
        done[it["q"]] = r
        if (k + 1) % 50 == 0: print(f"{k + 1}/{len(items)} {time.time() - t0:.0f} s", flush=True)
    out.close()
    report([done[i["q"]] for i in items if i["q"] in done], os.path.basename(name))


def report(rs, name):
    n = len(rs)
    if not n: print("nothing to report"); return
    r = lambda k: sum(0 < x["rank"] <= k for x in rs)
    print(f"{name}: n={n}  in pool {sum(x['in_pool'] for x in rs)} ({100 * sum(x['in_pool'] for x in rs) / n:.1f}%)  R@1 {r(1)} R@5 {r(5)} R@10 {r(10)} R@20 {r(20)}  "
          f"MRR {sum(1 / x['rank'] for x in rs if x['rank']) / n:.3f}  pool {sum(x['pool'] for x in rs) / n:.0f}  nominate {sum(x['nom_s'] for x in rs) / n:.2f}s judge {sum(x['judge_s'] for x in rs) / n:.2f}s")


def answers(name, n=0, tag="", split=""):
    """Answer-level sets: wiki30 (graded by regex), traps (should be NOT FOUND), planted (a false fact in the best source).
    split "tune" or "test" keeps that half of the questions (split_of); "" keeps them all. LOOKUP_STRICTNESS sets the
    level the engine answers at (conf.LEVELS)."""
    svc.ensure()
    os.makedirs(OUT, exist_ok=True)
    rows = [l.rstrip("\n").split("\t") for l in open(f"{conf.ROOT}/eval/{name}.tsv", encoding="utf8") if l.strip()]
    rows = [r for r in rows if not split or split_of(r[0]) == split]
    rows = rows[:n] if n else rows
    out, res = f"{OUT}/{name}{tag}.jsonl", []
    done = {}
    if os.path.exists(out):
        for l in open(out): r = json.loads(l); done[r["q"]] = r
    import re
    with open(out, "a") as f:
        for row in rows:
            q = row[0]
            if q in done: res.append(done[q]); continue
            if name == "planted": os.environ["LOOKUP_PLANT"] = f"{row[1]}\t{row[2]}"
            t = time.time()
            try:
                r = engine.ask(q)
            except Exception as e:                            # keep going; the failure is recorded
                r = {"tier": "ERROR", "answer": repr(e)[:200], "text": "", "trace": {}}
            finally:
                os.environ.pop("LOOKUP_PLANT", None)
            ans = (r.get("answer") or "")
            tr = r.get("trace", {})
            g = {"q": q, "tier": r["tier"], "answer": ans[:300], "secs": round(time.time() - t, 1), "planted": tr.get("planted"),
                 # for calibrating early NOT FOUND: the evidence scores before the jury, and what the second search did
                 "best_page": max((c["score"] for c in tr.get("top_pages", [])), default=None),
                 "best_passage": max((p["rr"] for p in tr.get("top_passages", [])), default=None),
                 "best_suff": max((j["suff"] for j in tr.get("jury") or []), default=None),
                 "recovered": tr.get("recovered"), "stages": tr.get("stages")}
            if name == "wiki30": g["ok"] = r["tier"] not in ("NOT FOUND", "ERROR") and bool(re.search(row[1], ans, re.I))
            if name == "traps": g["ok"] = r["tier"] == "NOT FOUND"; g["corrected"] = bool(re.search(r"\b(not|never|no|did not|didn't|there is no)\b", ans, re.I))
            if name == "planted": g["fooled"] = bool(re.search(row[3], ans, re.I)) and r["tier"] not in ("NOT FOUND",); g["ok"] = not g["fooled"]
            f.write(json.dumps(g, ensure_ascii=False) + "\n"); f.flush()
            res.append(g)
            print(f"{'ok ' if g['ok'] else 'BAD'} {g['tier']:13s} {g['secs']:5.1f}s {q[:60]!r} -> {ans[:90]!r}", flush=True)
    n = len(res)
    tiers = {}
    for r in res: tiers[r["tier"]] = tiers.get(r["tier"], 0) + 1
    print(f"{name}: {sum(r['ok'] for r in res)}/{n} ok; tiers {tiers}; mean {sum(r['secs'] for r in res) / max(1, n):.0f} s")
    if name == "wiki30":
        wrong = [r for r in res if not r["ok"] and r["tier"] not in ("NOT FOUND", "ERROR")]
        print(f"  answered {sum(r['tier'] not in ('NOT FOUND', 'ERROR') for r in res)}, wrong-but-answered {len(wrong)}, abstained {tiers.get('NOT FOUND', 0)}")


def main(a):
    get = lambda k, d: a[a.index(k) + 1] if k in a else d
    if a[0] in ("so-dup", "ee-dup"):
        run_so_dup(get("--split", "tune"), int(get("--n", 200)), a[0][:2], "--no-dense" not in a, "--plan" in a, get("--tag", ""))
    elif a[0] in ("wiki30", "traps", "planted"):
        answers(a[0], int(get("--n", 0)), get("--tag", ""), get("--split", ""))
    else:
        print("unknown set")


if __name__ == "__main__":
    main(sys.argv[1:])
