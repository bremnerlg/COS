"""Judging: a cross-encoder scores candidates (title first for large pools, then title + snippet), then passages."""
import math, time
from concurrent.futures import ThreadPoolExecutor

from . import conf, net, svc, timing
from .retrieve import links, votes

T = conf.T
RERANK_IN_FLIGHT = 4                                   # batches sent together; the reranker scores them on its svc.RERANK_SLOTS slots
_batches = ThreadPoolExecutor(RERANK_IN_FLIGHT)


def rerank(q, docs, batch=48):
    out, t = [0.0] * len(docs), time.time()

    def one(i):
        part = docs[i:i + batch]
        try:
            r = net.post(conf.RERANK, "/v1/rerank", {"query": q[:600], "documents": part})
        except RuntimeError:                                 # an unusually long text: score one by one, shortened
            r = {"results": []}
            for j, d in enumerate(part):
                try: r["results"].append({"index": j, "relevance_score": net.post(conf.RERANK, "/v1/rerank", {"query": q[:400], "documents": [d[:500]]})["results"][0]["relevance_score"]})
                except RuntimeError: r["results"].append({"index": j, "relevance_score": -9.0})
        for x in r["results"]: out[i + x["index"]] = x["relevance_score"]
    list(_batches.map(one, range(0, len(docs), batch)))
    timing.add(rerank_calls=1, rerank_s=time.time() - t, rerank_docs=len(docs))
    return out


def popularity(c):
    if c["s"] is not None: return T["vote_w"] * votes(c)
    if c["l"] is not None: return T["link_w"] * links(c)
    return 0.0


def prior(c):
    return popularity(c) + T["agree_w"] * min(1.0, c["rrf"] * 12)


def model_for(plan):
    """The English reranker also handles code best; anything else goes to the multilingual one."""
    if plan["lang"] != "en": return conf.RERANK_ML
    return conf.RERANK_EN


def pages(q, plan, pool, trace=None):
    """Scored candidates, best first."""
    svc.start_rerank(model_for(plan))
    cap = 1.0 if svc.RR["gpu"] else 0.3                      # a CPU reranker gets a much smaller pool
    q2 = q if plan["lang"] == "en" or svc.RR["model"] == conf.RERANK_ML else plan.get("english") or q
    keep = []
    for kind, size in (("se", T["pool_se"]), ("wp", T["pool_wp"]), ("bk", T["pool_bk"])):
        src = [k for k, v in conf.SOURCES.items() if v["kind"] == kind]
        cs = pool.of(*src)
        size = int(size * cap)
        if len(cs) > size and kind == "se":                  # cheap first look: title and tags only
            s = rerank(q2, [f"{c['t']} ({c['g']})" if c["g"] else c["t"] for c in cs])
            for c, v in zip(cs, s): c["ts"] = v
            cs = sorted(cs, key=lambda c: -(c["ts"] + prior(c)))[:size]
        elif len(cs) > size:
            cs = sorted(cs, key=lambda c: -(c["rrf"] + 0.0015 * links(c)))[:size]
        keep += cs
    by = {}
    for c in keep: by.setdefault(c["src"], []).append(c)
    qtext = " ".join([q2, plan.get("attribute", "")] + plan["titles"][:1])
    jobs = []
    for s, cs in by.items():
        for i in range(0, len(cs), 40):
            part = cs[i:i + 40]
            jobs.append((part, net.pool.submit(net.d.call, "snip", s, qtext, *[c["p"] for c in part])))
    for part, fut in jobs:
        try:
            m = {x["p"]: x for x in fut.result(timeout=60)["pages"]}
        except Exception:
            m = {}
        for c in part:
            if c["p"] in m: c["x"], c["t"] = m[c["p"]]["x"], m[c["p"]]["t"] or c["t"]
    keep = [c for c in keep if c.get("x")]
    s = rerank(q2, [f"{c['t']}. {c['x']}"[:1050] for c in keep])
    for c, v in zip(keep, s):
        c["rr"] = v
        c["score"] = v + prior(c)
    keep.sort(key=lambda c: -c["score"])
    return keep


def choose_pages(cands, n):
    """Best pages, but not all from one site: every consulted source with a plausible page keeps a seat."""
    out, per = [], {}
    for c in cands:
        if len(out) >= n: break
        if c["rr"] < T["min_logit"] and len(out) >= 3: continue
        if per.get(c["src"], 0) >= max(3, n - 2): continue
        out.append(c); per[c["src"]] = per.get(c["src"], 0) + 1
    have = {c["src"] for c in out}
    for c in cands:
        if c["src"] not in have and c["rr"] > 0 and len(out) < n + 2: out.append(c); have.add(c["src"])
    return out


def passages(q, plan, chosen, limit=170, per_page=34, trace=None):
    """Scored passages of the chosen pages, best first, each with its page's candidate record."""
    q2 = q if plan["lang"] == "en" or svc.RR["model"] == conf.RERANK_ML else plan.get("english") or q
    qtext = " ".join([q2, plan.get("attribute", ""), plan.get("passage", "")[:200]])
    if not svc.RR["gpu"]: limit, per_page = 40, 10
    by = {}
    for c in chosen: by.setdefault(c["src"], []).append(c)
    ps = []
    for s, cs in by.items():
        share = max(24, limit * len(cs) // max(1, len(chosen)))
        r = net.d.call("pass", s, share, per_page, qtext, *[c["p"] for c in cs])["pass"]
        where = {c["p"]: c for c in cs}
        for p in r:
            c = where.get(p["p"])
            if c is None: continue
            p["src"], p["c"] = s, c
            ps.append(p)
    if not ps: return []
    q3 = q2 + (f" ({plan['attribute']})" if plan.get("attribute") else "")
    sc = rerank(q3, [f"{p['t']}. {p['h']}. {p['x']}"[:950] if p["k"] != "code" else f"{p['t']}. {p['x']}"[:950] for p in ps])
    for p, v in zip(ps, sc):
        p["rr"] = v
        p["score"] = v + 0.25 * max(-4.0, min(4.0, p["c"]["score"])) + (0.15 * math.log10(1 + max(0, p.get("as") or 0)) if p.get("g") else 0) + (0.25 if p.get("aa") else 0)
    ps.sort(key=lambda p: -p["score"])
    if trace is not None: trace["passages_scored"] = len(ps)
    return ps


def unit(p):
    """The independent author of a passage: one page, or one answer on a question page."""
    return (p["src"], p["p"], p.get("g") or 0) if conf.SOURCES[p["src"]]["kind"] == "se" else (p["src"], p["p"])


def select(ps, n, per_page):
    """Top passages with a cap per page, so one page cannot fill the evidence."""
    out, per = [], {}
    for p in ps:
        k = (p["src"], p["p"])
        if per.get(k, 0) >= per_page: continue
        out.append(p); per[k] = per.get(k, 0) + 1
        if len(out) >= n: break
    return out
