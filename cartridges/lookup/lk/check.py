"""The claim check (lookup strictness Absolute certainty): every factual claim in a reply, verified on its own against
the library.

  claims    the model lists the reply's checkable claims, each a sentence that stands on its own (at most
            conf.MAX_CLAIMS; opinions, advice, small talk and what the user said are left out)
  search    each claim is searched as the engine searches a question (plan, gather, evidence_for)
  judge     each page found (at most PAGES_PER_CLAIM) is asked whether its sentences state the claim; one that does not
            is asked whether they contradict it
  count     supporting pages are independent when their source family or title differ; the conversation's own tool
            results (lookup cards, pages read) count as one more source when they state the claim and name none of
            those pages

Verdicts: confirmed (two independent sources or more), single source (one), unsupported (none), conflict (a source
contradicts it). The Pi extension (pi-agent/extensions/lookup) turns them into one continuation: single-source claims
are kept and marked, unsupported ones removed or corrected, conflicts stated with both sources.
"""
from . import answer, conf, engine, llm, plan as planner

PAGES_PER_CLAIM = 4             # the pages judged for each claim
EXTRACT_TOKENS = 900            # the most tokens the claim list may take
CONFIRMED, SINGLE, UNSUPPORTED, CONFLICT = "confirmed", "single source", "unsupported", "conflict"
CLAIMS = ("List the factual claims in this reply that a reference work could confirm or refute: names, numbers, dates, "
          "places, definitions, how something works. Write each as one sentence that stands on its own (full names, no "
          "pronouns, no 'it' or 'this'). Leave out opinions, advice, instructions, small talk, questions, and anything "
          "the reply only quotes from the user. At most {n} claims, the most important first; none when there are none.")


def claims_of(reply, n=None):
    """The reply's checkable claims (at most n, conf.MAX_CLAIMS by default), as sentences that stand on their own."""
    n = n or conf.MAX_CLAIMS
    r = llm.ask(CLAIMS.format(n=n), f"Reply:\n{reply}",
                llm.obj({"claims": {"type": "array", "items": {"type": "string", "maxLength": 300}, "maxItems": n}}), EXTRACT_TOKENS)
    seen, out = set(), []
    for c in (r or {}).get("claims", []):
        c = " ".join(str(c).split())
        if c and c.lower() not in seen: seen.add(c.lower()); out.append(c)
    return out[:n]


def states(claim, txt):
    """Probability that these source sentences state the whole claim."""
    return llm.yes(answer.SYS, f"{txt}\n\nClaim: {claim}\n\nDo these source sentences state this claim, all of it? Reply with one word: Yes or No.")


def contradicts(claim, txt):
    """Probability that these source sentences state something that contradicts the claim."""
    return llm.yes(answer.SYS, f"{txt}\n\nClaim: {claim}\n\nDo these source sentences state something that contradicts this claim (a different "
                               "value, name or date for the same thing)? Reply with one word: Yes or No.")


def by_page(ps):
    """The passages grouped by page, in the order the pages were ranked: [(page key, [passages])]."""
    pages = {}
    for p in ps: pages.setdefault((p["src"], p["p"]), []).append(p)
    return list(pages.items())


def source_of(p):
    """A passage's source as the card cites it: its label and the reference lookup_open reads."""
    return {"title": answer.where(p), "ref": f"{p['src']}:{p['p']}", "family": conf.SOURCES[p["src"]]["kind"], "t": p["t"]}


def verify(claim, scope=None, extra=(), trace=None):
    """One claim's verdict: {"claim", "verdict", "support": [sources], "against": [sources], "extra": bool}."""
    trace = {} if trace is None else trace
    pl = planner.make(claim, scope)
    cands = engine.gather(claim, pl, trace)
    ps = engine.evidence_for(claim, pl, cands, trace) if cands else []
    support, against = [], []
    for _, group in by_page(ps)[:PAGES_PER_CLAIM]:
        _, txt = answer.evidence(group, per=8)
        if states(claim, txt) >= conf.T["supp"]: support.append(source_of(group[0]))
        elif contradicts(claim, txt) >= conf.T["supp"]: against.append(source_of(group[0]))
    independent = {(s["family"], s["t"].lower()) for s in support}
    titles = {s["t"].lower() for s in support}
    backed = False
    for text in extra:                                        # the conversation's own results: one more source at most
        if text and states(claim, text[:6000]) >= conf.T["supp"] and not any(t in text.lower() for t in titles):
            backed = True
            break
    n = len(independent) + (1 if backed else 0)
    verdict = CONFLICT if against else CONFIRMED if n >= 2 else SINGLE if n == 1 else UNSUPPORTED
    return {"claim": claim, "verdict": verdict, "support": support, "against": against, "extra": backed}


def check(reply, scope=None, extra=(), progress=None, n=None):
    """Every claim of a reply verified: {"claims": [verdicts], "counts": {verdict: number}}."""
    say = progress or (lambda s: None)
    say("listing the claims")
    found = claims_of(reply, n)
    out = []
    for i, c in enumerate(found, 1):
        say(f"checking claim {i} of {len(found)}")
        out.append(verify(c, scope, extra))
    counts = {v: sum(1 for c in out if c["verdict"] == v) for v in (CONFIRMED, SINGLE, UNSUPPORTED, CONFLICT)}
    return {"claims": out, "counts": counts}
