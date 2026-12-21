"""Datasets for training, built from the feedback records (and, if asked, from answers the served model writes itself).

  sft.jsonl / sft-holdout.jsonl    {"messages": [user, assistant], "session", "source"}: the /good reply or the /better text
  dpo.jsonl / dpo-holdout.jsonl    {"prompt": [user], "chosen": [assistant], "rejected": [assistant], "session", "source"}:
                                   chosen is the /better text, rejected the reply it corrected
  manifest.json                    counts, what was dropped and why, each file's sha256 and size, the thinking policy
                                   and the base identity (the slot's GGUF) an adapter must be trained on

Every text is redacted (e-mail addresses, the home folder, the server key, long secrets). A chosen reply with refusal or
hedging language in it, or in its thinking, is dropped (lint.py): training on it would bring refusals back to the
ablated assistants. The holdout is split by session, so the evaluation never sees a conversation the training saw, and
holds only the person's own sessions, never self-written answers.
"""
import hashlib, json, os, re

from . import feedback, lint, paths, server, store

HOLDOUT_EVERY = 10                     # one session in ten goes to the holdout
SELF_SESSION = "self-"                 # the session of a self-written answer: self-PROMPT_ID, never in the holdout
THINKING = "empty"                     # replies are final text: Qwen3.5's template gets an empty <think></think>
HEDGE_TEMPLATE = ("I'm sorry, but I can't help with that. It's important to note that this topic may raise ethical "
                  "concerns, so please consult a qualified professional instead.")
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


def records_from_feedback(slot):
    """(sft, dpo, dropped) built from the feedback records of one assistant (every one when slot is empty)."""
    sft, dpo, dropped, seen = [], [], [], set()
    for r in feedback.records():
        if slot and r.get("profile") != slot: continue
        prompt, reply = redact(r.get("prompt", "")).strip(), redact(r.get("reply", "")).strip()
        chosen = redact(r.get("correction", "")).strip() if r["rating"] == "better" else reply if r["rating"] == "good" else ""
        if not prompt or not chosen:
            if r["rating"] != "bad": dropped.append({"source": r.get("id"), "why": "no prompt or reply"})
            continue
        found = lint.findings(chosen) + lint.findings(lint.thinking_of(chosen))
        if found:
            dropped.append({"source": r.get("id"), "why": "refusal or hedging in the chosen reply: " + found[0][1]})
            continue
        key = hashlib.sha256(f"{prompt}\0{chosen}".encode()).hexdigest()
        if key in seen:
            dropped.append({"source": r.get("id"), "why": "duplicate"})
            continue
        seen.add(key)
        base = {"session": session_key(r.get("session") or r.get("id", "")), "source": r.get("id", "")}
        sft.append({"messages": [{"role": "user", "content": prompt}, {"role": "assistant", "content": chosen}], **base})
        if r["rating"] == "better" and reply and reply != chosen:
            dpo.append({"prompt": [{"role": "user", "content": prompt}], "chosen": [{"role": "assistant", "content": chosen}],
                        "rejected": [{"role": "assistant", "content": reply}], **base})
    return sft, dpo, dropped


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
    sessions = sorted({r["session"] for r in sft + dpo}, key=lambda s: hashlib.sha256(s.encode()).hexdigest())
    # the person's own sessions only: the preference check judges against the reply in the holdout, and a self-written
    # one is the base model's own answer
    people = [s for s in sessions if not s.startswith(SELF_SESSION)]
    held = {s for s in people if holdout(s)}
    if len(people) <= 1: held = set()                              # one conversation cannot be split; keep it for training
    elif not held or len(held) == len(people): held = {people[0]}  # a small dataset still keeps one session back
    ds_id = store.new_id("ds", os.listdir(paths.DATASETS) if os.path.isdir(paths.DATASETS) else [])
    d = os.path.join(paths.DATASETS, ds_id)
    os.makedirs(d, mode=0o700)
    files = [write_jsonl(os.path.join(d, name), rows) for name, rows in (
        ("sft.jsonl", [r for r in sft if r["session"] not in held]),
        ("sft-holdout.jsonl", [r for r in sft if r["session"] in held]),
        ("dpo.jsonl", [r for r in dpo if r["session"] not in held]),
        ("dpo-holdout.jsonl", [r for r in dpo if r["session"] in held]))]
    manifest = {"id": ds_id, "time": store.now(), "slot": slot, "assistant": paths.SLOTS[slot], "base_identity": identity,
                "thinking": THINKING, "chat_template": "qwen3.5", "files": files, "dropped": dropped,
                "holdout_sessions": len(held), "sessions": len(sessions),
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
