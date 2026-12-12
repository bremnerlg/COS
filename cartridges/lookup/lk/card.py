"""Answer cards: plain text for the terminal and the model, plus the same data as a dict."""
import textwrap

from . import conf

MAX = 4400                                                   # Pi's tools cut at 5,000 characters


def cite(p):
    s = conf.SOURCES[p["src"]]
    if s["kind"] == "wp": return f"{s['label']}: {p['t']}" + (f", {p['h']}" if p["h"] and p["h"] != "(lead)" else "")
    if s["kind"] == "bk": return f"{p['t']}" + (f", {p['h']}" if p["h"] else "")
    who = f"answer by votes {p.get('as', 0)}{', accepted' if p.get('aa') else ''}{', ' + p['ad'] if p.get('ad') else ''}" if p.get("g") else "question"
    return f"{s['label']} {p['p'].split('/')[-1]}: {p['t']} ({who})"


def ref(p):
    """Reference for lookup open."""
    return f"{p['src']}:{p['p']}#{p['i']}"


def wrap(s, n=100, ind=""):
    return "\n".join(textwrap.wrap(s, n, initial_indent=ind, subsequent_indent=ind, break_long_words=False, break_on_hyphens=False)) or ind + s


def text(r):
    L = []
    tier = r["tier"]
    if tier == "NOT FOUND":
        L.append(f"NOT FOUND  {r['why']}")
        if r.get("near"):
            L.append("Nearest pages (not checked as answers):")
            for c in r["near"]: L.append(f"  - {conf.SOURCES[c['src']]['label']}: {c['t']}  [{c['src']}:{c['p']}]")
    else:
        head = f"{tier}" + (f", {r['pages']} independent sources" if r.get("pages", 0) > 1 else "")
        if r.get("points"):
            L.append(f"ANSWER  ({head})")
            for i, pt in enumerate(r["points"], 1):
                L.append(wrap(f"{i}. {pt['text']}  " + " ".join(f"[{n}]" for n in pt["n"])))
        else:
            L.append(wrap(f"ANSWER  {r['answer']}  ({head})"))
        if r.get("calc"): L.append(f"  computed: {r['calc']}")
        for v in r.get("also", []): L.append(wrap(f"  also in the sources: {v}"))
        if r.get("conflict"):
            L.append("THE SOURCES DISAGREE:")
            for a, who in r["conflict"]: L.append(wrap(f"  {a}   <- {who}"))
        if r.get("code"):
            p = r["code"]
            L.append(f"CODE (verbatim, {cite(p)}):")
            c = p["x"].rstrip()
            L.append("```\n" + (c if len(c) < 1400 else c[:1400] + "\n... (lookup_open shows the rest)") + "\n```")
        L.append("SOURCES")
        for n, (s, p) in enumerate(r["quotes"], 1):
            q = " ".join(s.split()) if p["k"] != "code" else s.strip().split("\n")[0]
            L.append(wrap(f"[{n}] {cite(p)}  <{ref(p)}>"))
            L.append(wrap(f"\"{q[:330]}{'...' if len(q) > 330 else ''}\"", ind="    "))
    for n in r.get("notes", []): L.append(wrap("NOTE  " + n))
    out = "\n".join(L)
    return out if len(out) <= MAX else out[:MAX - 40].rsplit("\n", 1)[0] + "\n... (cut; /why shows everything)"
