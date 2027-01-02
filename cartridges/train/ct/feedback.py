"""Feedback records: what the person said about an answer. The Pi extension writes them (/train good, bad and better,
and the panel's Ctrl+G / Ctrl+X); here they are counted and summarised for /train status and the datasets.

A record: {"v": 1, "id", "time", "rating": "good"|"bad"|"better", "note", "correction", "prompt", "reply", "model",
"profile", "mode", "packs", "session", "tools", "searched", "context"?, "revises"?}. Only the person's words and COS's
final replies are kept: attachments and tool output never are. "context" is the turn before the prompt ([user,
assistant] messages), so a follow-up keeps what it refers to. "revises" is set on a /good for an answer COS gave again
after a /bad (the /bad record's id; older records): the pair of the two answers is a preference the person chose.

How a /bad teaches COS: it has no reply to learn from on its own. /train synthesize (synth.py) writes examples from
its reason that the person approves; a /train better on the same answer makes a preference pair. Feedback never makes
a rule: rules are the person's own, written with /pref (rules.py).
"""
from collections import Counter

from . import hints, paths, store

RATINGS = ("good", "bad", "better")


def records():
    """Every feedback record, oldest first."""
    return [r for r in store.read(paths.FEEDBACK) if r.get("rating") in RATINGS]


def preference_pairs(rs):
    """How many preference pairs the records hold: each /better with its text, and each /good of an answer given
    again after a /bad that is still recorded."""
    ids = {r.get("id") for r in rs if r["rating"] == "bad"}
    return (sum(1 for r in rs if r["rating"] == "better" and r.get("correction"))
            + sum(1 for r in rs if r["rating"] == "good" and r.get("revises") in ids))


def summary(waiting=0):
    """Counts by rating, assistant and mode, how many records a dataset could use, and waiting: the feedback groups
    /train synthesize has not written examples from yet (synth.waiting, which the caller counts)."""
    rs = records()
    return {
        "total": len(rs),
        "by_rating": dict(Counter(r["rating"] for r in rs)),
        "by_profile": dict(Counter(r.get("profile") or "?" for r in rs)),
        "by_mode": dict(Counter(r.get("mode") or "?" for r in rs)),
        "pairs": preference_pairs(rs),
        "sft": sum(1 for r in rs if r["rating"] in ("good", "better")),
        "waiting": waiting,
    }


def summary_text(s):
    """The summary as a few lines (cos-train feedback)."""
    if not s["total"]:
        return "No feedback yet: /train good, /train bad and /train better after an answer (Ctrl+G / Ctrl+X in the panel) record it."
    lines = [f"{s['total']} feedback records: " + ", ".join(f"{n} {k}" for k, n in sorted(s["by_rating"].items())),
             "by assistant: " + ", ".join(f"{paths.SLOTS.get(k, k)} {n}" for k, n in sorted(s["by_profile"].items())),
             "by mode: " + ", ".join(f"{k} {n}" for k, n in sorted(s["by_mode"].items())),
             f"usable for training: {s['sft']} examples, {s['pairs']} preference pairs (one far apart in length trains as "
             "its example only)"]
    if s["waiting"]:
        lines.append(f"{s['waiting']} questions you rated with your words have no examples yet: {hints.cmd('synthesize')}")
    return "\n".join(lines)
