"""Fixed answers compiled from /bad notes, so a /bad with a reason trains the weights as well as a /better does.

A /bad record holds the question, the reply the person rated bad and their reason, but no reply to learn from. /train
first asks the model being trained (the slot's own profile, so the fix is in its own words) to answer the question
again, shown its earlier reply and the reason, as /bad WHY does in a conversation. The answer becomes the chosen reply
of a preference pair whose rejected reply is the one rated bad (dataset.py), and an SFT example of the question.

  fixes.jsonl   {"source": fb-N, "key", "time", "ok", "chosen"?, "why"?}: one line per attempt; the newest line for a
                record whose key still matches is the one used. key hashes the question, reply and reason, so an edited
                record is fixed again. An answer with refusal or hedging language in it is kept as ok false (never
                trained on) and not asked again, as is a request the
                model server refused (a conversation longer than its context).

A /bad whose answer given again the person already rated /good has a better pair than a fix, so it is never compiled.
"""
import hashlib, json, urllib.error

from . import feedback, lint, paths, server, store

FIX_TOKENS = 1200                      # the longest fixed answer asked for
FIX_TEMPERATURE = 0.3                  # close to the model's best answer, with room to change what the reason names
WHY_SAME = "the fixed answer is the same as the reply rated bad"
WHY_EMPTY = "the model gave no answer"


def fix_prompt(note):
    """The message that asks for the question to be answered again, fixing what the person said was wrong: the words
    /bad WHY sends in a conversation (pi-agent/extensions/training/logic.ts retryPrompt), then a request for the answer
    alone. The answer is trained as the reply to the question by itself, so it must not refer to the earlier reply or
    to this request."""
    return (f"My last question was not answered well: {note.strip()}\nAnswer that question again, fixing this. "
            "Reply with the new answer only, as if answering the question for the first time: do not mention the "
            "earlier answer, an apology or this request.")


def key(record):
    """What a fix depends on: the question, the reply rated bad and the reason, hashed."""
    parts = [record.get("context") or [], record.get("prompt", ""), record.get("reply", ""), record.get("note", "")]
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode("utf8")).hexdigest()[:16]


def current(rs=None):
    """{fb-N: the newest attempt whose key still matches that record}, for every /bad record that has one."""
    rs = feedback.records() if rs is None else rs
    keys = {r.get("id"): key(r) for r in rs if r["rating"] == "bad"}
    out = {}
    for e in store.read(paths.FIXES):
        if keys.get(e.get("source")) == e.get("key"): out[e["source"]] = e
    return out


def pending(slot):
    """The /bad records of SLOT with a reason that need a fix: not yet tried with their current key, and not already
    paired by a /good of the answer COS gave again. Oldest first."""
    rs = feedback.records()
    paired = {r.get("revises") for r in rs if r["rating"] == "good" and r.get("revises")}
    done = current(rs)
    return [r for r in rs if r["rating"] == "bad" and r.get("profile") == slot and (r.get("note") or "").strip()
            and r.get("prompt") and r.get("reply") and r.get("id") not in paired and r.get("id") not in done]


def messages(record):
    """The conversation the model answers: the turn before the question, the question, the reply rated bad, and the
    request to answer again fixing the reason."""
    earlier = [{"role": m["role"], "content": m["content"]} for m in record.get("context") or []
               if isinstance(m, dict) and m.get("role") in ("user", "assistant") and m.get("content")]
    return earlier + [{"role": "user", "content": record["prompt"]},
                      {"role": "assistant", "content": record["reply"]},
                      {"role": "user", "content": fix_prompt(record["note"])}]


def compile_bad(slot, chat=server.chat, log=lambda m: None):
    """Fix every pending /bad note of SLOT with the model now served (the caller made sure it is SLOT's profile).

    Args:
        slot: the assistant (core, fast, abl or uabl) whose records are fixed.
        chat: sends messages to the model server and returns the reply text (server.chat; tests pass a fake).
        log: called with a line of progress for each record.

    Returns:
        {"fixed": N, "unusable": N}: answers kept for training, and answers left out (the same reply, none, a request
        the model server refused, or refusal or hedging language in it).

    Raises:
        RuntimeError: the model server did not answer (nothing is recorded for that record, so it is tried again). A
            request it refused (an HTTP 4xx, such as a conversation longer than its context) is recorded as left out,
            so one record never stops every /train.
    """
    fixed = unusable = 0
    for r in pending(slot):
        why = ""
        try:
            answer = chat(messages(r), max_tokens=FIX_TOKENS, temperature=FIX_TEMPERATURE).strip()
        except urllib.error.HTTPError as e:
            if not 400 <= e.code < 500:
                raise RuntimeError(f"the model server did not answer while fixing {r['id']}: {e}") from e
            answer, why = "", f"the model server refused the request ({e.code}: {e.reason})"
        except OSError as e:
            raise RuntimeError(f"the model server did not answer while fixing {r['id']}: {e}") from e
        if not why and not answer: why = WHY_EMPTY
        elif not why and answer == r["reply"].strip(): why = WHY_SAME
        elif not why and (found := lint.findings(answer)): why = "refusal or hedging in the fixed answer: " + found[0][1]
        entry = {"source": r["id"], "key": key(r), "time": store.now(), "ok": not why}
        entry.update({"why": why} if why else {"chosen": answer})
        store.append(paths.FIXES, entry)
        if why: unusable += 1
        else: fixed += 1
        log(f"{r['id']}: {'fixed' if not why else why}")
    return {"fixed": fixed, "unusable": unusable}
