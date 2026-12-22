"""Tested rules: preferences that change COS's answers at once, with no training. rules.jsonl is a log of events:
  {"rule": "rule-N", "event": "proposed", "text", "check": {"must"?, "must_not"?, "judge"?}, "prompts"?, "source", "time"}
     (source is "pref", "train", or the ids of the /bad feedback records the rule was drafted from, joined by commas)
  {"rule", "event": "tested", "passed": bool, "score", "detail", "time"}
  {"rule", "event": "active" | "retired", "time"}
A rule's state is its last proposed/active/retired event. Active rules reach COS in its system prompt (the Pi extension
asks `cos-train rules note` when rules.jsonl changes); COS_TRAIN_TRY=rule-N adds a proposed rule to it for a test.
A /bad note becomes a rule with draft_from_feedback: the model writes one general rule from the complaint, and the rule
is tested on the very question the complaint was about, with the turn before it written in front (its answer before
the rule is kept beside the one after).
"""
import hashlib, json, os, re

from . import cos_run, feedback, hints, paths, server, store

PASS_SHARE = 0.8          # share of the test prompts a rule's check must pass
EVAL_TOLERANCE = 1        # answers of the quick set a rule may lose: identical runs differ by one or two
NOTE_HEAD = "Rules the user asked for. Follow every one in each answer:"
DRAFT_EXTRA_PROMPTS = 3   # shipped everyday prompts a drafted rule is also tested on, after the question it came from
DRAFT_MAX_WORDS = 40      # a drafted rule longer than this is not one rule
CONTEXT_CHARS = 1500      # characters kept of each earlier message written in front of a drafted rule's question
NOW_MARK = "\n\nNow my message:\n"   # where a standalone prompt's own question starts, after the earlier turn
DRAFT_SYSTEM = ("You turn a person's complaint about one answer into one rule for all future answers. Reply with the "
                "rule only: one imperative sentence, under 25 words, general enough for any question (no names or "
                "topics from the example).")
DRAFT_EXAMPLES = [   # (question, answer, complaint) -> rule: the few-shot examples the drafting model sees
    (("What is Ohm's law? Who found it? Where is it used?", "Ohm's law is V = I R.",
      "you only answered the first question"), "Answer every question in a message that asks several, each in turn."),
    (("How do I list files by size?", "There are many ways to list files. The ls command has many options...",
      "too long, I just wanted the command"), "When asked how to do something, give the command or step first and keep the explanation short."),
    (("What is the current through 1 kOhm at 5 V?", "It is 5.", "no units"), "Give the unit with every number."),
]
JUDGE_FROM_NOTE = ('The user complained about an earlier reply to this kind of request: "{note}". '
                   "Does this reply avoid that problem?")


def state():
    """Every rule, by id: {"id", "text", "check", "prompts", "source", "status", "tested": last test event or None}."""
    out = {}
    for e in store.read(paths.RULES):
        rid = e.get("rule", "")
        if e.get("event") == "proposed" and e.get("text"):
            out[rid] = {"id": rid, "text": e["text"], "check": e.get("check") or {}, "prompts": e.get("prompts") or [],
                        "source": e.get("source", ""), "status": "proposed", "tested": None, "time": e.get("time", "")}
        elif rid in out and e.get("event") in ("active", "retired"):
            out[rid]["status"] = e["event"]
        elif rid in out and e.get("event") == "tested":
            out[rid]["tested"] = e
    return out


def propose(text, check=None, prompts=None, source="pref"):
    """Add a proposed rule and return its id. A check is optional: a regex the answers must contain ("must") or must
    not contain ("must_not"); without one, the model judges each answer against the rule."""
    text = " ".join((text or "").split())
    if not text: raise ValueError("a rule needs its text")
    for k in ("must", "must_not"):
        if check and check.get(k): re.compile(check[k])                 # a bad regex fails here, not in the test
    rid = store.new_id("rule", state().keys())
    store.append(paths.RULES, {"rule": rid, "event": "proposed", "text": text, "check": check or {},
                               "prompts": [p for p in (prompts or []) if p.strip()], "source": source, "time": store.now()})
    return rid


def set_status(rid, status, force=False):
    """Activate or retire a rule. Activating needs a passing test unless force (the person asked for it outright)."""
    r = state().get(rid)
    if not r: raise KeyError(f"no rule {rid}")
    if status == "active" and not force and not (r["tested"] and r["tested"].get("passed")):
        raise ValueError(f"{rid} has not passed a test yet: {hints.cmd('test', rid)}")
    store.append(paths.RULES, {"rule": rid, "event": status, "time": store.now()})
    return {**r, "status": status}


def note(try_id=""):
    """The active rules as the system prompt's rules section (and the proposed rule try_id, for a test); "" when there is
    none. The text depends only on the rules, so the system prompt stays the same until they change."""
    rules = state()
    chosen = [r for r in rules.values() if r["status"] == "active" or r["id"] == try_id]
    if not chosen: return ""
    return NOTE_HEAD + "\n" + "\n".join(f"- {r['text']}" for r in sorted(chosen, key=lambda r: int(r["id"].split("-")[1])))


def draft_text(question, answer, complaint, chat=server.chat):
    """One general rule, written by the model from a complaint about one answer ("" when it gave none). The base model
    writes it: with an adapter loaded the adapter is off for the request."""
    def shot(q, a, c):
        return f"The question: {q[:600]}\nThe answer: {a[:600]}\nThe complaint: {c[:400]}"
    msgs = [{"role": "system", "content": DRAFT_SYSTEM}]
    for (q, a, c), rule in DRAFT_EXAMPLES:
        msgs += [{"role": "user", "content": shot(q, a, c)}, {"role": "assistant", "content": rule}]
    msgs.append({"role": "user", "content": shot(question, answer, complaint)})
    reply = chat(msgs, max_tokens=80, temperature=0.0, lora_scale=0 if server.running_adapter() else None)
    line = next((l for l in reply.splitlines() if l.strip()), "")
    text = " ".join(line.strip().lstrip("-*• ").removeprefix("Rule:").strip().strip('"').split())
    return text if 0 < len(text.split()) <= DRAFT_MAX_WORDS else ""


def standalone(record):
    """A feedback record's question as one prompt that stands on its own: with the turn before it ("context") written
    in front, so a follow-up or a request to answer again is asked with what it refers to, the way the rated reply was.
    COS answers a test prompt in a fresh session, which holds no earlier turn."""
    prompt = record.get("prompt") or ""
    turns = [m for m in record.get("context") or [] if isinstance(m, dict) and m.get("role") in ("user", "assistant")
             and (m.get("content") or "").strip()]
    if not turns or not prompt: return prompt
    said = {"user": "I asked", "assistant": "You answered"}
    earlier = "\n\n".join(f"{said[m['role']]}:\n{m['content'].strip()[:CONTEXT_CHARS]}" for m in turns)
    return f"Earlier in this conversation:\n\n{earlier}{NOW_MARK}{prompt}"


def draft_from_feedback(ids=(), chat=server.chat):
    """Propose one rule for the /bad notes not yet turned into a rule (or only those in ids). Notes on the same question
    make one rule together. The model drafts its text (draft_text); its test prompts are that question (standalone:
    with the turn before it written in front) and DRAFT_EXTRA_PROMPTS shipped everyday ones; the model judges each answer against the notes themselves; its source is
    the notes' ids joined by commas. Returns [{"feedback": [ids], "rule", "text", "note"}], with "error" in place of
    "rule" when the model wrote no rule, or when the model server stopped answering after earlier rules were proposed
    (the list then ends there, so those rules are still reported). Raises KeyError for an id that is not a pending /bad
    note and RuntimeError when the model server does not answer for the first question."""
    pending = {p["id"]: p for p in feedback.pending_bad()}
    for i in ids:
        if i not in pending: raise KeyError(f"{i} is not a /bad note without a rule ({hints.cmd('feedback')})")
    full = {r.get("id"): r for r in feedback.records()}
    groups = {}                                                        # the question -> its notes' ids, oldest first
    for fid in (list(ids) or list(pending)):
        groups.setdefault(" ".join((full[fid].get("prompt") or "").split()), []).append(fid)
    everyday = [r["prompt"] for r in store.read(os.path.join(paths.DATA, "rule_prompts.jsonl")) if r.get("prompt")]
    out = []
    for fids in groups.values():
        first = full[fids[0]]
        notes = "; ".join(" ".join(full[f]["note"].split()) for f in fids)[:400]
        try:
            text = draft_text(first.get("prompt", ""), first.get("reply", ""), notes, chat)
        except (OSError, ValueError) as e:
            why = f"the model server did not answer while drafting a rule: {e}"
            if not out: raise RuntimeError(why) from e
            out.append({"feedback": fids, "note": notes, "text": "", "error": why})
            break
        if not text:
            out.append({"feedback": fids, "note": notes, "text": "", "error": "the model wrote no rule for this note"})
            continue
        prompts = [standalone(first)] + [p for p in everyday if p != first.get("prompt")][:DRAFT_EXTRA_PROMPTS]
        rid = propose(text, {"judge": JUDGE_FROM_NOTE.format(note=notes)}, prompts, source=",".join(fids))
        out.append({"feedback": fids, "rule": rid, "text": text, "note": notes})
    return out


def test_prompts(rule):
    """The prompts a rule is tested on: its own, else the shipped everyday set (data/rule_prompts.jsonl)."""
    if rule["prompts"]: return rule["prompts"]
    return [r["prompt"] for r in store.read(os.path.join(paths.DATA, "rule_prompts.jsonl")) if r.get("prompt")]


def score(rule, answer, prompt=""):
    """(True|False|None, why) for one answer: the rule's regex check, else the model as judge (None: no verdict). The
    judge also reads the prompt when given: a complaint such as "you only answered the first question" needs it."""
    if not answer: return False, "no answer"
    c = rule["check"]
    if c.get("must") or c.get("must_not"):
        if c.get("must") and not re.search(c["must"], answer, re.I | re.M): return False, f"missing /{c['must']}/"
        if c.get("must_not") and re.search(c["must_not"], answer, re.I | re.M): return False, f"has /{c['must_not']}/"
        return True, "regex check"
    q = c.get("judge") or f"Does this reply follow the rule \"{rule['text']}\"?"
    asked = f"\n\nRequest:\n{prompt[:1500]}" if prompt else ""
    verdict = server.judge(f"{q}{asked}\n\nReply:\n{answer[:3000]}")
    return verdict, "judged" if verdict is not None else "judge unavailable"


def test(rid, quick_eval=True, ask=cos_run.ask, eval_runner=None):
    """Ask COS the test prompts with the rule added to its note and score each answer; then, with quick_eval, run the
    quick evaluation set with the rule, so a rule that breaks answers fails. Records and returns the tested event."""
    r = state().get(rid)
    if not r: raise KeyError(f"no rule {rid}")
    sources = set(r["source"].split(","))
    origin = next((f for f in feedback.records() if f.get("id") in sources), None)   # the /bad note it came from
    results = []
    for p in test_prompts(r):
        answer = ask(p, {"COS_TRAIN_TRY": rid})
        ok, why = score(r, answer, p)
        result = {"prompt": p, "pass": ok, "why": why, "answer": answer[:400]}
        if origin and p in (origin.get("prompt"), standalone(origin)): result["before"] = (origin.get("reply") or "")[:400]
        results.append(result)
    judged = [x for x in results if x["pass"] is not None]
    share = sum(1 for x in judged if x["pass"]) / len(judged) if judged else 0.0
    detail = {"prompts": results}
    passed = bool(judged) and share >= PASS_SHARE
    if passed and quick_eval:
        detail["quick_eval"] = (eval_runner or quick_eval_with)(rid)
        passed = detail["quick_eval"].get("ok", False)
    event = {"rule": rid, "event": "tested", "passed": passed, "score": round(share, 3), "detail": detail,
             "time": store.now()}
    store.append(paths.RULES, event)
    return event


def quick_eval_with(rid):
    """cart-eval's quick set with the rule added to COS's note, against the same set with the active rules alone:
    {"ok", "with": passes, "without": passes, "total", "runs"}. The rule fails when it loses more than EVAL_TOLERANCE
    answers. One run of 16 questions varies by an answer or two, so a rule that falls short runs once more and the
    better run counts. The run without it is kept per assistant and set of active rules, so it is made once."""
    without, total, err = baseline_quick(server.running_profile() or "unknown")
    if without is None: return {"ok": False, "error": err}
    runs = []
    for _ in range(2):
        passes, total, err = cos_run.cart_eval_quick({"COS_TRAIN_TRY": rid})
        if passes is None: return {"ok": False, "error": err}
        runs.append(passes)
        if passes >= without - EVAL_TOLERANCE: break
    return {"ok": max(runs) >= without - EVAL_TOLERANCE, "with": max(runs), "without": without, "total": total, "runs": runs}


def baseline_quick(profile):
    """(passes, total, "") of the quick set for a profile with the active rules, run once and kept in evals/ (the
    model server must be running that profile when it is not kept yet); (None, 0, why) when it could not run. The
    kept run is keyed by the profile's fingerprint too, so a profile name reused for another adapter runs again."""
    rules_now = hashlib.sha256(note().encode()).hexdigest()[:12]
    path = os.path.join(paths.EVALS, f"quick-{profile}-{server.profile_fingerprint(profile)}-{rules_now}.json")
    try:
        with open(path, encoding="utf8") as f:
            doc = json.load(f)
        return doc["pass"], doc["total"], ""
    except (OSError, ValueError, KeyError):
        pass
    passes, total, err = cos_run.cart_eval_quick()
    if passes is None: return None, 0, err
    os.makedirs(paths.EVALS, mode=0o700, exist_ok=True)
    with open(path, "w", encoding="utf8") as f:
        json.dump({"pass": passes, "total": total, "time": store.now()}, f)
    return passes, total, ""
