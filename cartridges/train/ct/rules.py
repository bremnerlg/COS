"""Tested rules: preferences that change COS's answers at once, with no training. rules.jsonl is a log of events:
  {"rule": "rule-N", "event": "proposed", "text", "check": {"must"?, "must_not"?, "judge"?}, "prompts"?, "source", "time"}
  {"rule", "event": "tested", "passed": bool, "score", "detail", "time"}
  {"rule", "event": "active" | "retired", "time"}
A rule's state is its last proposed/active/retired event. Active rules reach COS as one hidden note (the Pi extension
asks `cos-train rules note` at the start of a session); COS_TRAIN_TRY=rule-N adds a proposed rule to it for a test.
"""
import hashlib, json, os, re

from . import cos_run, paths, server, store

PASS_SHARE = 0.8          # share of the test prompts a rule's check must pass
EVAL_TOLERANCE = 1        # answers of the quick set a rule may lose: identical runs differ by one or two
NOTE_HEAD = "Rules the user asked for. Follow every one in each answer:"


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
        raise ValueError(f"{rid} has not passed a test yet: cos-train rules test {rid}")
    store.append(paths.RULES, {"rule": rid, "event": status, "time": store.now()})
    return {**r, "status": status}


def note(try_id=""):
    """The hidden note of the active rules (and the proposed rule try_id, for a test); "" when there is none. The text
    depends only on the rules, so it is the same for every prompt of a session."""
    rules = state()
    chosen = [r for r in rules.values() if r["status"] == "active" or r["id"] == try_id]
    if not chosen: return ""
    return NOTE_HEAD + "\n" + "\n".join(f"- {r['text']}" for r in sorted(chosen, key=lambda r: int(r["id"].split("-")[1])))


def test_prompts(rule):
    """The prompts a rule is tested on: its own, else the shipped everyday set (data/rule_prompts.jsonl)."""
    if rule["prompts"]: return rule["prompts"]
    return [r["prompt"] for r in store.read(os.path.join(paths.DATA, "rule_prompts.jsonl")) if r.get("prompt")]


def score(rule, answer):
    """(True|False|None, why) for one answer: the rule's regex check, else the model as judge (None: no verdict)."""
    if not answer: return False, "no answer"
    c = rule["check"]
    if c.get("must") or c.get("must_not"):
        if c.get("must") and not re.search(c["must"], answer, re.I | re.M): return False, f"missing /{c['must']}/"
        if c.get("must_not") and re.search(c["must_not"], answer, re.I | re.M): return False, f"has /{c['must_not']}/"
        return True, "regex check"
    q = c.get("judge") or f"Does this reply follow the rule \"{rule['text']}\"?"
    verdict = server.judge(f"{q}\n\nReply:\n{answer[:3000]}")
    return verdict, "judged" if verdict is not None else "judge unavailable"


def test(rid, quick_eval=True, ask=cos_run.ask, eval_runner=None):
    """Ask COS the test prompts with the rule added to its note and score each answer; then, with quick_eval, run the
    quick evaluation set with the rule, so a rule that breaks answers fails. Records and returns the tested event."""
    r = state().get(rid)
    if not r: raise KeyError(f"no rule {rid}")
    results = []
    for p in test_prompts(r):
        answer = ask(p, {"COS_TRAIN_TRY": rid})
        ok, why = score(r, answer)
        results.append({"prompt": p, "pass": ok, "why": why, "answer": answer[:400]})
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
    model server must be running that profile when it is not kept yet); (None, 0, why) when it could not run."""
    rules_now = hashlib.sha256(note().encode()).hexdigest()[:12]
    path = os.path.join(paths.EVALS, f"quick-{profile}-{rules_now}.json")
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
