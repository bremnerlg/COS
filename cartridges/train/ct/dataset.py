"""Datasets for training, built from the feedback records (and, if asked, from answers the served model writes itself).

  sft.jsonl / sft-holdout.jsonl    {"messages": [..., user, assistant], "session", "source"}: the reply the person
                                   liked, their /better text, or the answer COS gave again after a /bad that they rated
  dpo.jsonl / dpo-holdout.jsonl    {"prompt": [..., user], "chosen": [assistant], "rejected": [assistant], "session",
                                   "source"}: chosen is the /better text or the rated answer given again, rejected the
                                   reply it replaced
  manifest.json                    counts, what was dropped and why, warnings about what an adapter would learn, each
                                   file's sha256 and size, the thinking policy and the base identity (the slot's GGUF)
                                   an adapter must be trained on

The examples the person approved in /train synthesize (synthetic.jsonl, written by synth.py) are added as SFT
examples and, when they have a rejected answer, DPO pairs. They are self-written, so they never go to the holdout; one
that asks a question the holdout holds (the same earlier turn and prompt) is left out (without_held), so the
evaluation never judges a question the adapter was trained on.

A pair whose answers differ in length by more than PAIR_LENGTH_SHARE of the rejected one's is not used as a pair (its
chosen answer stays an SFT example): a preference for a much shorter or longer reply teaches that length everywhere,
not only where the person asked for it. /train synthesize writes the rated question again as a pair of about equal
length (synth.py), so a /better text much shorter than the reply it replaces still becomes a pair that way.

A record's "context" (the turn before its prompt) becomes earlier messages, so a follow-up is trained with what it
refers to; a follow-up recorded without it is dropped. Every text is redacted (e-mail addresses, the home folder, the
server key, long secrets). A chosen reply with refusal or hedging language in it, or in its thinking, is dropped
(lint.py): training on it would bring refusals back to the ablated assistants. The holdout is split by session, so the
evaluation never sees a conversation the training saw, and holds only the person's own sessions, never self-written
answers.
"""
import hashlib, json, os, re

from . import feedback, lint, paths, server, store

HOLDOUT_EVERY = 10                     # one session in ten goes to the holdout
SELF_SESSION = "self-"                 # the session of a self-written answer: self-PROMPT_ID, never in the holdout
SYNTH_SESSION = SELF_SESSION + "syn-"  # the session of an approved synthetic example: self-syn-pr-N
THINKING = "empty"                     # replies are final text: Qwen3.5's template gets an empty <think></think>
HEDGE_TEMPLATE = ("I'm sorry, but I can't help with that. It's important to note that this topic may raise ethical "
                  "concerns, so please consult a qualified professional instead.")
PAIR_LENGTH_SHARE = 0.25              # share of the rejected reply's length a pair's chosen reply may differ by
CONTEXT_ROLES = ("user", "assistant")
# a prompt that points back at the conversation: without its context it cannot be trained on
FOLLOW_UP = re.compile(r"\b(?:previous(?:ly)? (?:question|answer|reply|message|one)|(?:I|you) (?:previously|earlier|just) "
                       r"(?:asked|said|wrote)|the rest of (?:the|my) questions?|your (?:last|previous) (?:answer|reply|message)"
                       r"|(?:answer|explain) (?:it|that) again)\b", re.I)
WHY_BAD = ("a /bad has no reply to learn from on its own: /train synthesize writes examples from its reason, and a "
           "/train better on the same answer makes a pair")
WHY_EMPTY = "no prompt or reply"
WHY_FOLLOW_UP = "a follow-up recorded without the turn it refers to"
WHY_DUPLICATE = "duplicate"
WHY_HELD = "an approved example of a question the evaluation holds back"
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


def near_in_length(chosen, rejected):
    """True when a pair's replies are close enough in length to train on (within PAIR_LENGTH_SHARE of the rejected)."""
    return abs(len(chosen) - len(rejected)) <= PAIR_LENGTH_SHARE * len(rejected)


def why_far(chosen, rejected):
    """Why a pair is not used as one: its lengths, in a sentence for the manifest's dropped list."""
    return (f"used as an SFT example only: its pair differs in length by {abs(len(chosen) - len(rejected))} characters "
            f"({len(chosen)} against {len(rejected)}), over {round(PAIR_LENGTH_SHARE * 100)}% of the reply it replaces")


def context_messages(record):
    """The turn before a record's prompt as chat messages (redacted, empty ones left out), or []."""
    out = []
    for m in record.get("context") or []:
        if isinstance(m, dict) and m.get("role") in CONTEXT_ROLES:
            text = redact(m.get("content", "")).strip()
            if text: out.append({"role": m["role"], "content": text})
    return out


def example_key(context, prompt, chosen):
    """The key two examples share when they are the same: the earlier turns, the question and the chosen reply."""
    return hashlib.sha256(json.dumps([context, prompt, chosen]).encode()).hexdigest()


def rows(context, prompt, chosen, rejected, base):
    """(sft, dpo) rows of one example: the SFT row of its chosen reply, and the DPO pair against rejected when there
    is one that differs and is near enough in length (near_in_length), else None. base holds the row's session and
    source."""
    asked = context + [{"role": "user", "content": prompt}]
    sft = {"messages": asked + [{"role": "assistant", "content": chosen}], **base}
    pair = rejected and rejected != chosen and near_in_length(chosen, rejected)
    return sft, ({"prompt": asked, "chosen": [{"role": "assistant", "content": chosen}],
                  "rejected": [{"role": "assistant", "content": rejected}], **base} if pair else None)


def records_from_feedback(slot, seen=None):
    """(sft, dpo, dropped) built from the feedback records of one assistant (every one when slot is empty). seen
    collects the examples' keys (example_key), so synthetic_records can leave out a copy of one.

    How each rating is used:
      good             an SFT example: the prompt and the reply the person liked
      good + revises   the answer COS gave again after a /bad, rated good: an SFT example for the original question,
                       and a DPO pair (chosen this answer, rejected the reply the /bad was about)
      better           an SFT example of the person's text, and a DPO pair (rejected the reply it corrected)
      bad              nothing on its own: listed in dropped with WHY_BAD unless a rated answer given again pairs it
    A record is also dropped when it has no prompt or chosen reply, is a follow-up without its context, has refusal or
    hedging language in the chosen reply, or repeats an earlier prompt and reply. A pair far apart in length
    (near_in_length) is kept as its SFT example only, and listed in dropped."""
    sft, dpo, dropped = [], [], []
    seen = set() if seen is None else seen
    rs = feedback.records()
    by_id = {r.get("id"): r for r in rs}
    paired = {r.get("revises") for r in rs if r["rating"] == "good" and r.get("revises") in by_id}
    for r in rs:
        if slot and r.get("profile") != slot: continue
        rating = r["rating"]
        if rating == "bad":
            if r.get("id") not in paired: dropped.append({"source": r.get("id"), "why": WHY_BAD})
            continue
        original = by_id.get(r.get("revises")) if rating == "good" and r.get("revises") else None
        question = original or r                       # an answer given again answers the original question
        prompt = redact(question.get("prompt", "")).strip()
        context = context_messages(question)
        if rating == "better":
            chosen, rejected = redact(r.get("correction", "")).strip(), redact(r.get("reply", "")).strip()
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
        key = example_key(context, prompt, chosen)
        if key in seen:
            dropped.append({"source": r.get("id"), "why": WHY_DUPLICATE})
            continue
        seen.add(key)
        one, pair = rows(context, prompt, chosen, rejected,
                         {"session": session_key(r.get("session") or r.get("id", "")), "source": r.get("id", "")})
        sft.append(one)
        if pair: dpo.append(pair)
        elif rejected and rejected != chosen: dropped.append({"source": r.get("id"), "why": why_far(chosen, rejected)})
    return sft, dpo, dropped


def synthetic_records(slot, seen=None):
    """(sft, dpo) from the approved synthetic examples (synthetic.jsonl) written by slot's model. Each row becomes an
    SFT example of its chosen answer (after the turn before its question, when it has one) and, when it has a rejected
    answer close enough in length (near_in_length), a DPO pair. A chosen answer with refusal or
    hedging language is skipped (synth.py lints it already; an older row is checked again), and so is a repeat of an
    example in seen (the keys records_from_feedback filled), so a synthetic copy of a rated answer is not doubled."""
    seen = set() if seen is None else seen
    sft, dpo = [], []
    for r in store.read(paths.SYNTHETIC):
        if r.get("slot") != slot: continue
        prompt, chosen = redact(r.get("prompt", "")).strip(), redact(r.get("chosen", "")).strip()
        rejected = redact(r.get("rejected", "")).strip()
        if not prompt or not chosen or lint.findings(chosen): continue
        context = context_messages(r)
        key = example_key(context, prompt, chosen)
        if key in seen: continue
        seen.add(key)
        one, pair = rows(context, prompt, chosen, rejected,
                         {"session": f"{SYNTH_SESSION}{r.get('proposal', '')}", "source": f"syn:{r.get('proposal', '')}"})
        sft.append(one)
        if pair: dpo.append(pair)
    return sft, dpo


def merged(slot):
    """(sft, dpo, dropped) for slot: its feedback's rows, then the approved synthetic examples that are not copies of
    them (what preview and build both start from)."""
    seen = set()
    sft, dpo, dropped = records_from_feedback(slot, seen)
    syn_sft, syn_dpo = synthetic_records(slot, seen)
    return sft + syn_sft, dpo + syn_dpo, dropped


def split(sft, dpo):
    """(held, notes) for the rows: the sessions kept back for the evaluation (held: of the person's own sessions, one
    in HOLDOUT_EVERY by hash, at least one when there are two or more, none when there is one) and the warnings about
    what an adapter would learn. Self-written sessions are never held back."""
    sessions = sorted({r["session"] for r in sft + dpo}, key=lambda s: hashlib.sha256(s.encode()).hexdigest())
    # the person's own sessions only: the preference check judges against the reply in the holdout, and a self-written
    # one is the base model's own answer
    people = [s for s in sessions if not s.startswith(SELF_SESSION)]
    held = {s for s in people if holdout(s)}
    if len(people) <= 1: held = set()                              # one conversation cannot be split; keep it for training
    elif not held or len(held) == len(people): held = {people[0]}  # a small dataset still keeps one session back
    return held, warnings(people, held)


def question_of(row):
    """The question an SFT or DPO row asks, with its earlier turns, as a key: the messages before its reply."""
    return json.dumps(row["prompt"] if "prompt" in row else row["messages"][:-1], ensure_ascii=False)


def without_held(sft, dpo, held):
    """(sft, dpo, dropped): the rows with every approved synthetic example left out that asks a question a held-out
    row asks (question_of), so the evaluation's preference check never judges a question the adapter trained on."""
    asked = {question_of(r) for r in sft + dpo if r["session"] in held}
    leaked = [r for r in sft + dpo if r["session"].startswith(SYNTH_SESSION) and question_of(r) in asked]
    gone = {id(r) for r in leaked}
    return ([r for r in sft if id(r) not in gone], [r for r in dpo if id(r) not in gone],
            [{"source": r["source"], "why": WHY_HELD} for r in leaked])


def preview(slot):
    """What a dataset for slot would hold, without writing one: {"sft", "dpo"} (training rows, holdout left out),
    "holdout" (rows kept back) and "warnings". /train run's plan reads it to say whether an adapter will be trained."""
    sft, dpo, _dropped = merged(slot)
    held, notes = split(sft, dpo)
    sft, dpo, _held_out = without_held(sft, dpo, held)
    return {"sft": sum(1 for r in sft if r["session"] not in held), "dpo": sum(1 for r in dpo if r["session"] not in held),
            "holdout": sum(1 for r in sft + dpo if r["session"] in held), "warnings": notes}


def warnings(people, held):
    """What an adapter trained on this dataset would learn besides the person's preference, as sentences: a dataset
    with nothing held back cannot be evaluated. (A length bias cannot arise: pairs far apart in length are not pairs,
    near_in_length.)"""
    if people and not held:
        return ["no holdout: every example comes from one conversation, so the evaluation cannot measure whether the "
                "adapter is preferred (rate answers in more conversations)"]
    return []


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
    """Build a dataset for SLOT (core, fast, abl, uabl) and return its manifest: the feedback records, the approved
    synthetic examples written by SLOT's model, and the self-written answers asked for. replay and preserve add that many
    self-written answers as SFT records and ablation-preserving pairs; the model server must be running, and without
    an injected chat it must be running SLOT's profile (answers are never taken from another model)."""
    paths.check_slot(slot)
    identity = identity or server.base_identity(slot)
    sft, dpo, dropped = merged(slot)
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
    held, notes = split(sft, dpo)
    sft, dpo, held_out = without_held(sft, dpo, held)
    dropped += held_out
    sessions = {r["session"] for r in sft + dpo}
    ds_id = store.new_id("ds", os.listdir(paths.DATASETS) if os.path.isdir(paths.DATASETS) else [])
    d = os.path.join(paths.DATASETS, ds_id)
    os.makedirs(d, mode=0o700)
    files = [write_jsonl(os.path.join(d, name), rows) for name, rows in (
        ("sft.jsonl", [r for r in sft if r["session"] not in held]),
        ("sft-holdout.jsonl", [r for r in sft if r["session"] in held]),
        ("dpo.jsonl", [r for r in dpo if r["session"] not in held]),
        ("dpo-holdout.jsonl", [r for r in dpo if r["session"] in held]))]
    manifest = {"id": ds_id, "time": store.now(), "slot": slot, "assistant": paths.SLOTS[slot], "base_identity": identity,
                "thinking": THINKING, "chat_template": "qwen3.5", "files": files, "dropped": dropped, "warnings": notes,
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
