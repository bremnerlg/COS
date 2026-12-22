"""Feedback records: what the person said about an answer. The Pi extension writes them (/good, /bad, /better, and the
panel's Ctrl+G / Ctrl+X); here they are counted and summarised for the train mode and the datasets.

A record: {"v": 1, "id", "time", "rating": "good"|"bad"|"better", "note", "correction", "prompt", "reply", "model",
"profile", "mode", "packs", "session", "tools", "searched", "context"?, "revises"?}. Only the person's words and COS's
final replies are kept: attachments and tool output never are. "context" is the turn before the prompt ([user,
assistant] messages), so a follow-up keeps what it refers to. "revises" is set on a /good for the answer COS gave again
after a /bad (the /bad record's id): the pair of the two answers is a preference the person chose.

How a /bad teaches COS: it has no reply to learn from on its own. It becomes a rule (cos-train rules from-feedback,
tested on the question it was about), or, through the /good of the answer given again, a preference pair.
"""
from collections import Counter

from . import hints, paths, store

RATINGS = ("good", "bad", "better")
SHOWN_NOTES = 10              # pending /bad notes the summary lists
EXCERPT = 200                 # characters of a prompt or reply shown with a pending note


def records():
    """Every feedback record, oldest first."""
    return [r for r in store.read(paths.FEEDBACK) if r.get("rating") in RATINGS]


def rule_sources():
    """The feedback ids that a proposed rule names as its source (cos-train rules from-feedback sets them, joined by
    commas when several notes on one question made one rule)."""
    return {i for e in store.read(paths.RULES) if e.get("event") == "proposed"
            for i in str(e.get("source") or "").split(",") if i}


def pending_bad(rs=None):
    """The /bad records with a note that no rule was drafted from yet, oldest first: [{"id", "note", "prompt", "reply",
    "profile", "retried"}], prompt and reply cut to EXCERPT characters. retried is True when the person rated the answer
    COS gave again (/good with revises), which already makes a preference pair."""
    rs = records() if rs is None else rs
    done = rule_sources()
    retried = {r.get("revises") for r in rs if r["rating"] == "good" and r.get("revises")}
    return [{"id": r.get("id", ""), "note": r["note"], "prompt": (r.get("prompt") or "")[:EXCERPT],
             "reply": (r.get("reply") or "")[:EXCERPT], "profile": r.get("profile") or "?", "retried": r.get("id") in retried}
            for r in rs if r["rating"] == "bad" and (r.get("note") or "").strip() and r.get("id") not in done]


def preference_pairs(rs):
    """How many preference pairs the records hold: each /better with its text, and each /good of an answer given
    again after a /bad that is still recorded."""
    ids = {r.get("id") for r in rs if r["rating"] == "bad"}
    return (sum(1 for r in rs if r["rating"] == "better" and r.get("correction"))
            + sum(1 for r in rs if r["rating"] == "good" and r.get("revises") in ids))


def summary():
    """Counts by rating, assistant and mode, the /bad notes not yet turned into rules, and how many records a dataset
    could use."""
    rs = records()
    pending = pending_bad(rs)
    return {
        "total": len(rs),
        "by_rating": dict(Counter(r["rating"] for r in rs)),
        "by_profile": dict(Counter(r.get("profile") or "?" for r in rs)),
        "by_mode": dict(Counter(r.get("mode") or "?" for r in rs)),
        "pairs": preference_pairs(rs),
        "sft": sum(1 for r in rs if r["rating"] in ("good", "better")),
        "pending_bad": pending[-SHOWN_NOTES:],
        "pending_bad_total": len(pending),
    }


def summary_text(s):
    """The summary as a few lines for the train mode."""
    if not s["total"]:
        return "No feedback yet: /good, /bad and /better after an answer (Ctrl+G / Ctrl+X in the panel) record it."
    lines = [f"{s['total']} feedback records: " + ", ".join(f"{n} {k}" for k, n in sorted(s["by_rating"].items())),
             "by assistant: " + ", ".join(f"{paths.SLOTS.get(k, k)} {n}" for k, n in sorted(s["by_profile"].items())),
             "by mode: " + ", ".join(f"{k} {n}" for k, n in sorted(s["by_mode"].items())),
             f"usable for training: {s['sft']} examples, {s['pairs']} preference pairs"]
    if s["pending_bad"]:
        lines.append(f"/bad notes not yet a rule ({s['pending_bad_total']}; {hints.cmd('draft')} turns them into rules):")
        lines += [f"- {p['id']} ({paths.SLOTS.get(p['profile'], p['profile'])}): \"{p['note'][:160]}\" "
                  f"on \"{' '.join(p['prompt'].split())[:100]}\"" for p in s["pending_bad"]]
    return "\n".join(lines)
