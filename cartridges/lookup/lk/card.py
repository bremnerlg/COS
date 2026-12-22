"""Answer cards: plain text for the terminal and the model, plus the same data as a dict."""
import os, pathlib, textwrap, urllib.parse

from . import conf

# archives of these Wikimedia projects have the same pages online, at https://<lang>.<project>.org/wiki/<path>
WIKIMEDIA = {"wikipedia", "wiktionary", "wikibooks", "wikiversity", "wikisource", "wikiquote", "wikivoyage"}
URL_SAFE = "/_()',:-"                                        # characters page paths keep unescaped in a link
_BOOKS = {}                                                  # book id -> (path under LOOKUP_BOOKS, format)


def book_file(book_id, index=None):
    """Path (under the books folder) and format of a book in the books index, or None."""
    if not _BOOKS:
        try:
            with open(f"{index or conf.INDEX}/bk/docs.tsv", encoding="utf8") as f:
                for line in f:
                    x = line.rstrip("\n").split("\t")
                    if len(x) >= 4: _BOOKS[x[0]] = (x[2], x[3])
        except OSError:
            pass
    return _BOOKS.get(str(book_id))


def link(p):
    """An address the person can open for a cited page: the online page of a Wikimedia or Stack Exchange archive, the
    book file (at its page for a PDF), or "" when there is none."""
    s = conf.SOURCES[p["src"]]
    if s["kind"] == "wp":
        project, _, rest = s["prefix"].partition("_")
        lang = rest.split("_")[0]
        if project not in WIKIMEDIA or not lang: return ""
        return f"https://{lang}.{project}.org/wiki/{urllib.parse.quote(p['p'], safe=URL_SAFE)}"
    if s["kind"] == "se":
        host = s["prefix"].rstrip("_")
        return f"https://{host}/{p['p']}" if "." in host else ""
    if s["kind"] == "bk":
        book_id, _, page = str(p["p"]).partition("/")
        f = book_file(book_id)
        if not f: return ""
        url = pathlib.Path(os.path.abspath(os.path.join(conf.BOOKS, f[0]))).as_uri()
        return url + (f"#page={page}" if f[1] == "pdf" and page.isdigit() else "")
    return ""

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
            if link(p): L.append(f"    {link(p)}")
            L.append(wrap(f"\"{q[:330]}{'...' if len(q) > 330 else ''}\"", ind="    "))
    for n in r.get("notes", []): L.append(wrap("NOTE  " + n))
    out = "\n".join(L)
    return out if len(out) <= MAX else out[:MAX - 40].rsplit("\n", 1)[0] + "\n... (cut; /why shows everything)"
