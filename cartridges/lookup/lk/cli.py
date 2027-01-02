"""lookup: accuracy-first search over the Kiwix archives and the Books library.

  lookup ask  [--scope wp,so,bk] [--json] QUESTION     gated answer with verbatim quotes, or NOT FOUND
  lookup research [--scope ..] QUESTION                multi-step: each step a gated lookup, arithmetic by code
  lookup find [--scope ..] [--plan] [-n 10] QUERY      ranked pages, no generated text
  lookup check [--scope ..] [--json] < {"reply", "evidence": [...]}   every claim of a reply checked (lk/check.py)
  lookup open REF [FROM] [COUNT]                       read a page, e.g. lookup open wp:Lake_Baikal#0
  lookup why                                           evidence trail of the last answer
  lookup stats                                         median time per result and per stage, from the traces log
  lookup status | start | stop                         helper services
Sources: wp Wikipedia, so Stack Overflow, ee Electronics SE, de German SE, es Spanish SE, bk Books.
"""
import json, signal, subprocess, sys


def opt(a, name, default=None, flag=False):
    if name in a:
        i = a.index(name)
        if flag: a.pop(i); return True
        if i + 1 >= len(a): del a[i]; return default
        v = a[i + 1]; del a[i:i + 2]; return v
    return default


def main(a):
    # a cancelled lookup (Pi sends SIGTERM) still runs its cleanup, which puts the parked conversation back
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(128 + signal.SIGTERM))
    if not a or a[0] in ("-h", "--help"): print(__doc__); return 0
    cmd, a = a[0], a[1:]
    from . import conf, svc
    if cmd == "status": svc.status(); return 0
    if cmd == "stop": svc.stop_all(); return 0
    if cmd == "start": svc.ensure(llm="--no-llm" not in a); svc.status(); return 0
    if cmd == "why":
        try: r = json.load(open(f"{conf.STATE}/traces/last.json", encoding="utf8"))
        except (OSError, ValueError): print("no answer yet"); return 1
        if "--short" not in a: print(json.dumps(r, ensure_ascii=False, indent=1)); return 0
        t = r.get("trace", {})
        pl = t.get("plan", {})
        print(f"Q: {r.get('question')}\nresult: {r.get('tier')}  {r.get('answer', '')[:200]}")
        print(f"plan: kind {pl.get('kind')}, sources {', '.join(pl.get('sources', []))}; titles {pl.get('titles')}; questions {pl.get('questions')}; attribute {pl.get('attribute')!r}")
        sp = t.get("spent", {})
        print(f"time: total {t.get('total_s')} s; " + ", ".join(f"{n} {v['s']} s" for n, v in t.get("stages", {}).items())
              + f"; {sp.get('llm_calls')} model calls {sp.get('llm_s')} s, reranker {sp.get('rerank_s')} s ({t.get('pool')} candidates)")
        print("best pages:")
        for c in t.get("top_pages", [])[:8]: print(f"  {c['score']:6.2f}  {c['src']}:{c['t'][:70]}  (found by {', '.join(c['ch'][:5])})")
        if t.get("jury"):
            print("each source on its own (sufficient / supported / answer):")
            for j in t["jury"]: print(f"  {j['suff']:.2f} {j['supp']:.2f}  {j['answer'][:70]!r}  <- {j['src'][:70]}")
        if t.get("compose_suff") is not None: print(f"combined sources sufficient: {t['compose_suff']}")
        if t.get("recover"): print(f"second search: {t['recover'].get('plan', {}).get('titles')}")
        return 0
    if cmd == "stats":
        from . import timing
        try: lines = open(f"{conf.STATE}/traces/log.jsonl", encoding="utf8").read().splitlines()
        except OSError: print("no lookups logged yet"); return 1
        print(timing.summary(lines)); return 0
    scope = opt(a, "--scope")
    scope = [s for s in scope.split(",") if s in conf.SOURCES] if scope and scope != "all" else None
    if scope == []: raise ValueError("--scope names no known source (use " + ", ".join(conf.SOURCES) + ", or all)")
    as_json = opt(a, "--json", flag=True)
    from . import engine, net
    if cmd == "ask":
        prog = (lambda s: print(f"... {s}", file=sys.stderr, flush=True)) if opt(a, "--progress", flag=True) or sys.stderr.isatty() else None
        with svc.conversation_parked(): r = engine.ask(" ".join(a), scope, progress=prog)
        engine.save_trace(r)
        if as_json: print(json.dumps({k: r.get(k) for k in ("question", "tier", "answer", "why", "pages", "text")}, ensure_ascii=False))
        else: print(r["text"]); print(f"({r['trace']['total_s']:.0f} s)")
        return 0
    if cmd == "check":
        from . import check
        doc = json.load(sys.stdin)
        reply, extra = str(doc.get("reply") or ""), [str(x) for x in doc.get("evidence") or []]
        prog = (lambda s: print(f"... {s}", file=sys.stderr, flush=True)) if opt(a, "--progress", flag=True) or sys.stderr.isatty() else None
        svc.ensure()
        with svc.conversation_parked(): r = check.check(reply, scope, extra, progress=prog)
        if as_json: print(json.dumps(r, ensure_ascii=False))
        else:
            for c in r["claims"]: print(f"{c['verdict']:13s} {c['claim']}" + "".join(f"\n    {s['title']} <{s['ref']}>" for s in c["support"] + c["against"]))
        return 0
    if cmd == "research":
        from . import hops
        prog = (lambda s: print(f"... {s}", file=sys.stderr, flush=True)) if opt(a, "--progress", flag=True) or sys.stderr.isatty() else None
        with svc.conversation_parked(): r = hops.research(" ".join(a), scope, progress=prog)
        engine.save_trace(r)
        if as_json: print(json.dumps({k: r.get(k) for k in ("question", "tier", "answer", "why", "text")}, ensure_ascii=False))
        else: print(r["text"]); print(f"({r['trace']['total_s']:.0f} s)")
        return 0
    if cmd == "find":
        n = int(opt(a, "-n", 10)); pl = opt(a, "--plan", flag=True)
        cs, tr = engine.find(" ".join(a), scope, n, bool(pl))
        if as_json: print(json.dumps([{k: c.get(k) for k in ("src", "p", "t", "x", "s", "y")} | {"rr": round(c["rr"], 2)} for c in cs], ensure_ascii=False)); return 0
        for i, c in enumerate(cs, 1):
            v = f", {c['s']} votes" if c.get("s") is not None else ""
            print(f"{i:2d}. {c['t']}  ({conf.SOURCES[c['src']]['label']}{v})  [{c['src']}:{c['p']}]\n    {' '.join((c.get('x') or '').split())[:230]}")
        if not cs: print("nothing found")
        print(f"({tr['total_s']:.1f} s)")
        return 0
    if cmd == "open":
        if not a or a[0].partition(":")[0] not in conf.SOURCES: raise ValueError("open needs REF like wp:Lake_Baikal#0")
        src, _, rest = a[0].partition(":")
        path, _, at = rest.rpartition("#") if "#" in rest and rest.rsplit("#", 1)[1].isdigit() else (rest, "", "0")
        svc.start_lookupd()
        start = int(a[1]) if len(a) > 1 else max(0, int(at or 0) - 2)
        r = net.d.call("open", src, path, start, int(a[2]) if len(a) > 2 else 14)
        print(f"{r['title']}  ({conf.SOURCES[src]['label']}, passages {start}-{start + len(r['pass']) - 1} of {r['total']})")
        size = 0
        for n, p in enumerate(r["pass"]):
            who = f" answer, {p['as']} votes{', accepted' if p.get('aa') else ''}, {p.get('ad', '')}" if p.get("as") is not None else ""
            t = f"#{p['i']} [{p['h']}{who}] " + (f"\n```\n{p['x'].rstrip()}\n```" if p["k"] == "code" else p["x"])
            size += len(t)
            if size > 4400 and n:
                print("... (continue with: lookup open %s:%s %d)" % (src, path, p["i"])); break
            print(t[:4400] + ("\n... (cut)" if len(t) > 4400 else ""))
        return 0
    print(__doc__); return 2


def run():
    try:
        sys.exit(main(sys.argv[1:]))
    except BrokenPipeError:
        sys.exit(0)
    except (RuntimeError, OSError, subprocess.SubprocessError) as e:
        print(f"lookup: {e}", file=sys.stderr); sys.exit(1)
    except (IndexError, KeyError, ValueError) as e:
        print(f"lookup: bad arguments or unexpected data ({type(e).__name__}: {e}); see lookup --help", file=sys.stderr); sys.exit(2)


if __name__ == "__main__":
    run()
