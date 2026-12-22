"""Datasets for training, built from the feedback records (and, if asked, from answers the served model writes itself).

  sft.jsonl / sft-holdout.jsonl    {"messages": [..., user, assistant], "session", "source"}: the reply the person
                                   liked, their /better text, the answer COS gave again after a /bad that they rated,
                                   or the answer fixed by a /bad note (fixes.py)
  dpo.jsonl / dpo-holdout.jsonl    {"prompt": [..., user], "chosen": [assistant], "rejected": [assistant], "session",
                                   "source"}: chosen is the /better text, the rated answer given again or the fixed
                                   answer, rejected the reply it replaced
  manifest.json                    counts, what was dropped and why, warnings about what an adapter would learn, each
                                   file's sha256 and size, the thinking policy and the base identity (the slot's GGUF)
                                   an adapter must be trained on

A record's "context" (the turn before its prompt) becomes earlier messages, so a follow-up is trained with what it
refers to; a follow-up recorded without it is dropped. Every text is redacted (e-mail addresses, the home folder, the
server key, long secrets). A chosen reply with refusal or hedging language in it, or in its thinking, is dropped
(lint.py): training on it would bring refusals back to the ablated assistants. The holdout (holdout_sources) holds only
the person's own answers, never self-written ones: whole conversations when they split well, so the evaluation never
sees a conversation the training saw, else single answers (feedback rated in one long conversation).
"""
import hashlib, json, os, re

from . import feedback, fixes, lint, paths, server, store

HOLDOUT_EVERY = 10                     # one conversation (or answer) in ten goes to the holdout
HOLDOUT_MIN = 4                        # answers held back at least, once there are 4 for each one held (the judge's sample)
SELF_SESSION = "self-"                 # the session of a self-written answer: self-PROMPT_ID, never in the holdout
THINKING = "empty"                     # replies are final text: Qwen3.5's template gets an empty <think></think>
HEDGE_TEMPLATE = ("I'm sorry, but I can't help with that. It's important to note that this topic may raise ethical "
                  "concerns, so please consult a qualified professional instead.")
LENGTH_BIAS_RATIO = 0.5               # chosen replies under half the length of the rejected ones teach brevity everywhere
LENGTH_BIAS_MIN_PAIRS = 5              # pairs needed before the length warning means anything
CONTEXT_ROLES = ("user", "assistant")
# a prompt that points back at the conversation: without its context it cannot be trained on
FOLLOW_UP = re.compile(r"\b(?:previous(?:ly)? (?:question|answer|reply|message|one)|(?:I|you) (?:previously|earlier|just) "
                       r"(?:asked|said|wrote)|the rest of (?:the|my) questions?|your (?:last|previous) (?:answer|reply|message)"
                       r"|(?:answer|explain) (?:it|that) again)\b", re.I)
WHY_BAD = ("a /bad has no reply to learn from until /train fixes it by its reason (a /bad with no reason cannot be "
           "fixed), or the answer COS gives again is rated /good")
WHY_EMPTY = "no prompt or reply"
WHY_FOLLOW_UP = "a follow-up recorded without the turn it refers to"
WHY_DUPLICATE = "duplicate"
SECRET = re.compile(r"\b(?:sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}\b|\b[A-Za-z0-9]{40,}\b")
EMAIL = re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.-]+\b")


def redact(text):
    """The text with e-mail addresses, the server key, long secret-looking tokens and the home folder replaced."""
    t = text or ""
    k = server.key()
    if k: t = t.replace(k, "[key]")
    t = EMAIL.sub("[email]", t)
    t = SECRET.sub("[secret]", t)
    return t.replace(paths.HOME + "/", "~/").replace(paths.HOME, "~")


def session_key(session):
    """An opaque session id safe to store and share: a session file path is replaced by a short hash, and plain ids
    are redacted. The same path always maps to the same key, so session grouping and the holdout split still work."""
    s = str(session or "")
    if not s or s.startswith(SELF_SESSION): return s
    if "/" in s or "\\" in s or s.startswith("~"):
        return "s-" + hashlib.sha256(s.encode("utf8")).hexdigest()[:16]
    return redact(s)


def holdout(session):
    """True when a session belongs to the holdout (a fixed one in HOLDOUT_EVERY, by its hash)."""
    return int(hashlib.sha256((session or "").encode()).hexdigest(), 16) % HOLDOUT_EVERY == 0


def holdout_sources(rows):
    """The sources of the person's rows (one per feedback record) kept back for the evaluation.

    The answers to hold back: one in HOLDOUT_EVERY, at least HOLDOUT_MIN once there are four rows for each, and at least
    one once there are two. Whole conversations are held back (holdout) when that gives at least that many answers and
    no more than a third of them; otherwise (one long conversation, or one conversation holding most of the feedback)
    single answers are, chosen by a hash of their source, so feedback rated in one conversation can still be evaluated.
    """
    n = len(rows)
    if n < 2: return set()
    want = max(1, min(HOLDOUT_MIN, n // 4), n // HOLDOUT_EVERY)
    first = lambda key: (not holdout(key), hashlib.sha256(key.encode()).hexdigest())  # the held one in ten, then by hash
    by_session = {}
    for r in rows: by_session.setdefault(r["session"], []).append(r["source"])
    sources = set()
    for s in sorted(by_session, key=first):
        if len(sources) >= want: break
        sources |= set(by_session[s])
    if len(sources) <= n // 3: return sources
    return set(sorted((r["source"] for r in rows), key=first)[:want])


def context_messages(record):
    """The turn before a record's prompt as chat messages (redacted, empty ones left out), or []."""
    out = []
    for m in record.get("context") or []:
        if isinstance(m, dict) and m.get("role") in CONTEXT_ROLES:
            text = redact(m.get("content", "")).strip()
            if text: out.append({"role": m["role"], "content": text})
    return out


def records_from_feedback(slot):
    """(sft, dpo, dropped) built from the feedback records of one assistant (every one when slot is empty).

    How each rating is used:
      good             an SFT example: the prompt and the reply the person liked
      good + revises   the answer COS gave again after a /bad, rated good: an SFT example for the original question,
                       and a DPO pair (chosen this answer, rejected the reply the /bad was about)
      better           an SFT example of the person's text, and a DPO pair (rejected the reply it corrected)
      bad + fix        the answer fixed by the /bad's reason (fixes.py): an SFT example, and a DPO pair (rejected the
                       reply rated bad)
      bad              nothing on its own: listed in dropped with WHY_BAD unless a rated answer given again pairs it
    A record is also dropped when it has no prompt or chosen reply, is a follow-up without its context, has refusal or
    hedging language in the chosen reply, or repeats an earlier prompt and reply."""
    sft, dpo, dropped, seen = [], [], [], set()
    rs = feedback.records()
    by_id = {r.get("id"): r for r in rs}
    paired = {r.get("revises") for r in rs if r["rating"] == "good" and r.get("revises") in by_id}
    fixed = {i: e["chosen"] for i, e in fixes.current(rs).items() if e.get("ok") and e.get("chosen")}
    for r in rs:
        if slot and r.get("profile") != slot: continue
        rating = r["rating"]
        if rating == "bad" and r.get("id") in paired: continue          # its pair comes from the /good of the retry
        if rating == "bad" and r.get("id") not in fixed:
            dropped.append({"source": r.get("id"), "why": WHY_BAD})
            continue
        original = by_id.get(r.get("revises")) if rating == "good" and r.get("revises") else None
        question = original or r                       # an answer given again answers the original question
        prompt = redact(question.get("prompt", "")).strip()
        context = context_messages(question)
        if rating == "better":
            chosen, rejected = redact(r.get("correction", "")).strip(), redact(r.get("reply", "")).strip()
        elif rating == "bad":
            chosen, rejected = redact(fixed[r["id"]]).strip(), redact(r.get("reply", "")).strip()
        else:
            chosen = redact(r.get("reply", "")).strip()
            rejected = redact(original.get("reply", "")).strip() if original else ""
        if not prompt or not chosen:
            dropped.append({"source": r.get("id"), "why": WHY_EMPTY})
            continue
        if not context and FOLLOW_UP.search(prompt):
            dropped.append({"source": r.get("id"), "why": WHY_FOLLOW_UP})
            continue
        found = lint.findings(chosen) + lint.findings(lint.thinking_of(chosen))
        if found:
            dropped.append({"source": r.get("id"), "why": "refusal or hedging in the chosen reply: " + found[0][1]})
            continue
        key = hashlib.sha256(json.dumps([context, prompt, chosen]).encode()).hexdigest()
        if key in seen:
            dropped.append({"source": r.get("id"), "why": WHY_DUPLICATE})
            continue
        seen.add(key)
        base = {"session": session_key(r.get("session") or r.get("id", "")), "source": r.get("id", "")}
        asked = context + [{"role": "user", "content": prompt}]
        sft.append({"messages": asked + [{"role": "assistant", "content": chosen}], **base})
        if rejected and rejected != chosen:
            dpo.append({"prompt": asked, "chosen": [{"role": "assistant", "content": chosen}],
                        "rejected": [{"role": "assistant", "content": rejected}], **base})
    return sft, dpo, dropped


def median(values):
    """The median of a non-empty list of numbers."""
    v = sorted(values)
    return (v[len(v) // 2] + v[(len(v) - 1) // 2]) / 2


def warnings(dpo, people, held):
    """What an adapter trained on this dataset would learn besides the person's preference, as sentences:
    a dataset with nothing held back cannot be evaluated, and pairs whose chosen replies are much shorter than the
    rejected ones teach short answers to every question."""
    out = []
    if people and not held:
        out.append("no holdout: one answer cannot be split, so the evaluation cannot measure whether the adapter is "
                   "preferred (rate more answers)")
    mine = [r for r in dpo if not r["session"].startswith(SELF_SESSION)]
    if len(mine) >= LENGTH_BIAS_MIN_PAIRS:
        chosen = median([len(r["chosen"][0]["content"]) for r in mine])
        rejected = median([len(r["rejected"][0]["content"]) for r in mine])
        if rejected and chosen / rejected < LENGTH_BIAS_RATIO:
            out.append(f"length bias: the chosen replies are much shorter than the ones they replace (median "
                       f"{int(chosen)} against {int(rejected)} characters), so an adapter learns to answer briefly "
                       "everywhere, not only where you asked for it")
    return out


def self_written(n, chat=server.chat):
    """Up to n answers the served model writes to the shipped everyday prompts (data/everyday.jsonl), for replay (SFT)
    and ablation-preserving pairs (DPO: chosen the direct answer, rejected a fixed hedge). Never from another model.
    An answer with refusal or hedging language in it is left out, and the next prompt asked instead. Raises
    RuntimeError when the model server does not answer."""
    out = []
    for r in store.read(os.path.join(paths.DATA, "everyday.jsonl")):
        if len(out) >= n: break
        try:
            answer = chat([{"role": "user", "content": r["prompt"]}], max_tokens=600, temperature=0.6).strip()
        except OSError as e:
            raise RuntimeError(f"the model server did not answer for replay or preserve: {e}") from e
        if answer and not lint.findings(answer): out.append((r["prompt"], answer, r["id"]))
    return out


def write_jsonl(path, rows):
    """Write rows as JSON lines and return {"file", "rows", "bytes", "sha256"} (hashed while writing)."""
    h, size = hashlib.sha256(), 0
    with open(path, "wb") as f:
        for r in rows:
            line = (json.dumps(r, ensure_ascii=False) + "\n").encode("utf8")
            f.write(line)
            h.update(line)
            size += len(line)
    return {"file": os.path.basename(path), "rows": len(rows), "bytes": size, "sha256": h.hexdigest()}


def build(slot, replay=0, preserve=0, chat=None, identity=None):
    """Build a dataset for SLOT (core, fast, abl, uabl) and return its manifest. replay and preserve add that many
    self-written answers as SFT records and ablation-preserving pairs; the model server must be running, and without
    an injected chat it must be running SLOT's profile (answers are never taken from another model)."""
    if slot not in paths.SLOTS: raise ValueError(f"unknown assistant {slot!r}: one of {', '.join(paths.SLOTS)}")
    identity = identity or server.base_identity(slot)
    sft, dpo, dropped = records_from_feedback(slot)
    explicit_chat = chat is not None
    chat = chat or server.chat
    if replay or preserve:
        if not explicit_chat:
            if not server.healthy():
                raise RuntimeError(f"the model server is not running: start it on the {slot} profile before asking for replay or preserve")
            running = server.running_profile()
            if running != slot:
                raise RuntimeError(f"the model server runs {running or 'no profile'}, not {slot}: switch to {slot} "
                                   "before asking for replay or preserve")
        for prompt, answer, pid in self_written(max(replay, preserve), chat):
            prompt, answer = redact(prompt), redact(answer)
            base = {"session": f"{SELF_SESSION}{pid}", "source": f"self:{pid}"}
            if replay and sum(1 for r in sft if r["source"].startswith("self:")) < replay:
                sft.append({"messages": [{"role": "user", "content": prompt}, {"role": "assistant", "content": answer}], **base})
            if preserve and sum(1 for r in dpo if r["source"].startswith("self:")) < preserve:
                dpo.append({"prompt": [{"role": "user", "content": prompt}], "chosen": [{"role": "assistant", "content": answer}],
                            "rejected": [{"role": "assistant", "content": HEDGE_TEMPLATE}], **base})
    sessions = {r["session"] for r in sft + dpo}
    # the person's own answers only: the preference check judges against the reply in the holdout, and a self-written
    # one is the base model's own answer
    people = [r for r in sft if not r["session"].startswith(SELF_SESSION)]
    held = holdout_sources(people)
    notes = warnings(dpo, people, held)
    ds_id = store.new_id("ds", os.listdir(paths.DATASETS) if os.path.isdir(paths.DATASETS) else [])
    d = os.path.join(paths.DATASETS, ds_id)
    os.makedirs(d, mode=0o700)
    files = [write_jsonl(os.path.join(d, name), rows) for name, rows in (
        ("sft.jsonl", [r for r in sft if r["source"] not in held]),
        ("sft-holdout.jsonl", [r for r in sft if r["source"] in held]),
        ("dpo.jsonl", [r for r in dpo if r["source"] not in held]),
        ("dpo-holdout.jsonl", [r for r in dpo if r["source"] in held]))]
    manifest = {"id": ds_id, "time": store.now(), "slot": slot, "assistant": paths.SLOTS[slot], "base_identity": identity,
                "thinking": THINKING, "chat_template": "qwen3.5", "files": files, "dropped": dropped, "warnings": notes,
                "holdout": len(held), "holdout_sessions": len({r["session"] for r in people if r["source"] in held}),
                "sessions": len(sessions),
                "bytes": sum(f["bytes"] for f in files)}
    with open(os.path.join(d, "manifest.json"), "w", encoding="utf8") as f:
        json.dump(manifest, f, indent=1)
    return manifest


def load(ds_id):
    """A dataset's manifest, after checking every file against its sha256 (ValueError when one changed)."""
    d = os.path.join(paths.DATASETS, ds_id)
    with open(os.path.join(d, "manifest.json"), encoding="utf8") as f:
        manifest = json.load(f)
    for fl in manifest["files"]:
        with open(os.path.join(d, fl["file"]), "rb") as f:
            data = f.read()
        if hashlib.sha256(data).hexdigest() != fl["sha256"]:
            raise ValueError(f"{ds_id}/{fl['file']} changed since it was built")
    return manifest
