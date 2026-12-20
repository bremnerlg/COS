"""Feedback records: what the person said about an answer. The Pi extension writes them (/good, /bad, /better, and the
panel's Ctrl+G / Ctrl+X); here they are counted and summarised for the train mode and the datasets.

A record: {"v": 1, "id", "time", "rating": "good"|"bad"|"better", "note", "correction", "prompt", "reply", "model",
"profile", "mode", "packs", "session", "tools", "searched"}. Only the person's words and COS's final reply are kept:
attachments and tool output never are.
"""
from collections import Counter

from . import paths, store


def records():
    """Every feedback record, oldest first."""
    return [r for r in store.read(paths.FEEDBACK) if r.get("rating") in ("good", "bad", "better")]


def summary():
    """Counts by rating, assistant and mode, the notes people gave with /bad, and how many records a dataset could use."""
    rs = records()
    bad_notes = [r.get("note", "") for r in rs if r["rating"] == "bad" and r.get("note")]
    return {
        "total": len(rs),
        "by_rating": dict(Counter(r["rating"] for r in rs)),
        "by_profile": dict(Counter(r.get("profile") or "?" for r in rs)),
        "by_mode": dict(Counter(r.get("mode") or "?" for r in rs)),
        "pairs": sum(1 for r in rs if r["rating"] == "better" and r.get("correction")),
        "sft": sum(1 for r in rs if r["rating"] in ("good", "better")),
        "recent_bad_notes": bad_notes[-10:],
    }


def summary_text(s):
    """The summary as a few lines for the train mode."""
    if not s["total"]:
        return "No feedback yet: /good, /bad and /better after an answer (Ctrl+G / Ctrl+X in the panel) record it."
    lines = [f"{s['total']} feedback records: " + ", ".join(f"{n} {k}" for k, n in sorted(s["by_rating"].items())),
             "by assistant: " + ", ".join(f"{paths.SLOTS.get(k, k)} {n}" for k, n in sorted(s["by_profile"].items())),
             "by mode: " + ", ".join(f"{k} {n}" for k, n in sorted(s["by_mode"].items())),
             f"usable for training: {s['sft']} examples, {s['pairs']} preference pairs (chosen = your /better text)"]
    if s["recent_bad_notes"]:
        lines.append("what /bad said: " + " | ".join(n[:120] for n in s["recent_bad_notes"]))
    return "\n".join(lines)
