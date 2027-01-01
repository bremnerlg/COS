"""/train synthesize: the served model writes training examples, and the person approves or corrects them before any is
used. An example is a question, its original answer and the answer COS should give instead (chosen): the original
rewritten to do what the person wants. Examples come from the person's feedback: a group of records that carry their
words (a /bad with its reason, a /better with the reply they wanted, a /good with what was good). The model writes what
it understood from it (the understanding) and new questions where that matters. After a /bad or /better, the first
example is the rated question itself, with the rated reply as its original (the served model's own answer when another
assistant gave the rated reply). Without records named, the group is the feedback about one question not yet
synthesized from (groups); with records named (/train synthesize N fb-3 ...), it is those records, synthesized from
again as often as the person asks, with new questions each time (none asked before from any of them).
Each proposal asks for COUNT examples (the person's number, DEFAULT_COUNT without one). A new question's original is
the served model's own detailed answer (verbose: one under MIN_ORIGINAL characters is asked for again at more length).

The chosen answer must be about as long as its original: within LENGTH_SHARE of the original's length, well inside
dataset.PAIR_LENGTH_SHARE, the most a pair may differ and still train. So a pair does not teach a longer or shorter
answer, only what differs between the two, and no pair is dropped by the dataset for its length. The 4B model cannot
steer the length of a whole answer (told how far off a rewrite is, it writes the same length again; doing more of what
the person wants, it writes more), but it can bring one passage to a length. So fit corrects the length locally: it
asks the model to shorten or lengthen one paragraph at a time while the gap is wide (over PARAGRAPH_GAP characters),
then one sentence, up to FIT_EDITS edits, keeping an edit only when it narrows the gap. When the whole rewrite is cut
off, or fit cannot bring it near enough, the original is rewritten one paragraph at a time instead (by_passage), each
at about its own length, so the answer keeps its length by construction. Code is never edited. The checks are retried
before an example is given up:
  an answer cut off at ANSWER_TOKENS       no answer (model_calls): a new question's original is asked for again, a
                                           rewrite is written one paragraph at a time
  refusal language in the rewrite          the question is given up (training on it brings refusals back)
  a rewrite that changed nothing           the question is given up (a pair of one answer teaches nothing)
  hedging phrases in the rewrite           asked out, at the same length
  the rewrite repeats what the person wants (ECHO_WORDS words of it in a row)  asked out, at the same length: an
                                           answer that announces its instructions teaches the adapter to announce them
  still off by more than PAIR_LENGTH_SHARE  the question is given up
A question that fails is replaced by another one, up to ATTEMPTS new questions per example asked for. Every example
is a pair: its original is the rejected answer (for a /bad or /better, the rated reply). Whether the rewrite does what
the person wants is the person's call in the review, not the model's: asked as a judge (yes or no, or which of two
answers does more of it), the served 4B model gave a verdict no steadier than the text it was shown, and dropped
rewrites that did what was asked.

A group whose understanding the model cannot write, twice, becomes an unreadable proposal (its reason in
"unreadable", no understanding or examples): the person can skip it, discard it, or correct it, which asks the model
again with their words; it cannot be approved. So one group the model cannot read never blocks the ones after it.

The examples are written only by slot's own model: the server must run slot's profile, or a tuned one deployed from it
(check_writer), since a dataset never takes answers from another model.

proposals.jsonl is a log of events, the last one of a proposal being its state:
  {"proposal": "pr-N", "event": "proposed" | "revised", "source": "feedback" | "rule", "feedback": [fb ids],
   "rule_id"?, "rule_text"?, "slot", "question", "understanding", "count",
   "examples": [{"prompt", "context", "chosen", "rejected"}], "unreadable"?, "correction"?, "time"}
  {"proposal", "event": "approved", "time"}    {"proposal", "event": "discarded", "time"}
(older proposals have no "source": they came from feedback, and their "rule" is a rule the review once proposed. A
proposal of source "rule" was written from one of the person's rules; none is written any more, and an open one can
still be revised, approved or discarded.)
An approved proposal adds its examples to synthetic.jsonl ({"proposal", "slot", "prompt", "context", "chosen",
"rejected", "time"}), which every later dataset for that slot reads (dataset.synthetic_records). A proposal neither
approved nor discarded is shown again by the next /train synthesize of the same source and assistant.
"""
import re

from . import cos_run, dataset, deploy, feedback, lint, paths, server, store

DEFAULT_COUNT = 3             # examples a proposal asks for when the person names no number
MAX_COUNT = 20                # the most examples one proposal may ask for
LENGTH_SHARE = 0.15           # share of the original's length a chosen answer is fitted to (dataset.PAIR_LENGTH_SHARE allows more)
FIT_EDITS = 14                # passages the model rewrites to bring an answer to the original's length
PARAGRAPH_GAP = 150           # characters off above which a whole paragraph is edited, below it a sentence
MIN_UNIT = 40                 # characters a passage needs to be edited: shorter ones have nothing to give
ATTEMPTS = 3                  # new questions tried per example asked for, before the proposal holds fewer
SPARE_QUESTIONS = 2           # questions asked for beyond the ones needed, to replace those that fail
SHOWN_RATINGS = ("bad", "better", "good")
REPLACED_RATINGS = ("bad", "better")   # a rating whose rated reply is the original an example replaces
MAX_FIELD = 1500              # characters of a question, reply or note the model reads about the feedback
ANSWER_TOKENS = 2400          # the longest answer written (a verbose answer must not be cut off)
UNIT_TOKENS = 600             # the longest passage an edit writes
UNDERSTAND_TOKENS = 700       # the longest understanding and questions the model writes
MIN_ORIGINAL = 600            # characters under which a new question's original is asked for again, longer
ANSWER_TEMPERATURE = 0.6
FIT_TEMPERATURE = 0.3         # a correction changes little, so it is asked cooler
UNDERSTAND_TEMPERATURES = (0.2, 0.7)   # a second try, warmer, when the first reply cannot be read
WORD_CHARS = 6                # characters of an English word and its space, to say a length in words
UNDERSTAND_SYSTEM = (
    "You read a person's feedback on one answer an assistant gave, and explain what they want from its future answers. "
    "Reply in exactly this format and nothing else:\n"
    "UNDERSTANDING: two to five sentences: what the person wants, why, and how an answer should change.\n"
    "QUESTIONS:\n"
    "- {n} lines, each a new question on a different topic where this preference matters, each one that needs a long, "
    "detailed answer. A question never asks for the preference itself: a good answer follows it unasked.")
QUESTIONS_SYSTEM = ("You write questions for an assistant to answer. Reply with the questions only, one per line, "
                    "each starting with \"- \".")
QUESTIONS_ASK = ("Write {n} new questions, each on a different topic, where an answer must do this: {understanding}\n"
                 "Each question needs a long, detailed answer, and never asks for that itself: a good answer does it "
                 "unasked.{avoid}")
QUESTIONS_AVOID = "\nDo not repeat or reword these questions:\n{listed}"
RULE_UNDERSTANDING = "The person's rule for every answer it applies to: {rule}"
CORRECTED = "{understanding} In the person's words: {correction}"
SAID = {"bad": "They rated it bad and said why", "better": "They wrote the reply they wanted instead",
        "good": "They rated it good and said why"}
REWRITE_SYSTEM = ("You rewrite an assistant's answer so it does what the person wants, and keep everything else it says "
                  "that is right. The rewrite must be {n} characters long, as the original is (about {words} words). "
                  "Never mention what the person wants or these instructions: the answer just does it. "
                  "Reply with the rewritten answer only.")
REWRITE_ASK = "What the person wants: {understanding}{said}\n\nThe question: {prompt}\n\nThe original answer ({n} characters):\n{original}"
REWRITE_SAID = "\nWhat they said: {words}"
UNIT_SYSTEM = "You edit one passage of an answer to a given length. Reply with the edited passage only."
UNIT_ASK = ("Rewrite this passage in {want} characters (it has {have}): {how}. Keep its meaning, its formatting, and "
            "what the person wants: {understanding}\n\nPassage:\n{unit}")
PASSAGE_SYSTEM = ("You rewrite one passage of an answer so the answer does what the person wants, and keep everything "
                  "else it says that is right, and its formatting. Never mention what the person wants or these "
                  "instructions. Reply with the rewritten passage only.")
PASSAGE_ASK = ("What the person wants: {understanding}{said}\n\nThe question: {prompt}\n\nRewrite this passage of the answer "
               "so it does that, in about {n} characters, as long as it is now:\n{passage}")
PASSAGE_SHARE = 0.3           # a passage rewritten further than this share from its length keeps its old text
MAX_PASSAGES = 24             # the most passages by_passage rewrites (the longest ones)
UNIT_SHORTER = "say the same more briefly"
UNIT_LONGER = "add a little more detail"
FENCE = re.compile(r"```[\s\S]*?(?:```|$)")          # a code block: never edited
INLINE_CODE = re.compile(r"`[^`\n]*`")
LIST_MARK = re.compile(r"^\s*(?:[-*+•]|\d+[.)]|#+|>)\s+")
SENTENCE_END = re.compile(r"(?<=[.!?])\s+")
HEDGE_ASK = ("Write it again without these phrases: {phrases}. Keep its length and change nothing else. "
             "Reply with the whole answer only.")
ECHO_ASK = ("Write it again without saying what it does for the person (\"{phrase}\"): the answer just does it. Keep "
            "its length and change nothing else. Reply with the whole answer only.")
ECHO_WORDS = 6                # this many words of the understanding in a row, in an answer, repeat it
WORD = re.compile(r"[a-z0-9]+")
LONGER_ASK = "Answer again at more length, with more detail and examples."
FIELD = re.compile(r"^\s*(UNDERSTANDING)\s*:\s*(.*)$", re.I)
QUESTIONS_HEAD = re.compile(r"^\s*(?:QUESTIONS|PROMPTS)\s*:\s*(.*)$", re.I)
BULLET = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s*(.+)$")
DECIDED = ("approved", "discarded")
FEEDBACK, RULE = "feedback", "rule"


def state():
    """Every proposal by id, in its latest form: the last proposed or revised event, with "source" (feedback for an
    older one that names none) and "status" (open, approved or discarded)."""
    out = {}
    for e in store.read(paths.PROPOSALS):
        pid = e.get("proposal", "")
        if e.get("event") in ("proposed", "revised"):
            out[pid] = {**e, "id": pid, "source": e.get("source") or FEEDBACK, "status": "open"}
        elif pid in out and e.get("event") in DECIDED:
            out[pid]["status"] = e["event"]
    return out


def words_of(record):
    """The person's words in a feedback record ("" when it has none): a /bad or /good note, a /better reply."""
    text = record.get("correction") if record["rating"] == "better" else record.get("note")
    return " ".join((text or "").split())


def groups():
    """The feedback not yet synthesized from, by question, oldest first: [[record, ...], ...]. A record counts when it
    has the person's words and is in no proposal. Records on the same question, after the same earlier turn, make one
    group (a follow-up such as "why?" asked in two conversations is two questions). Feedback on any assistant counts:
    what the person wants does not depend on the model."""
    taken = {i for p in state().values() for i in p.get("feedback", [])}
    out = {}
    for r in feedback.records():
        if r["rating"] not in SHOWN_RATINGS or not words_of(r) or r.get("id") in taken: continue
        out.setdefault(" ".join(cos_run.standalone(r).split()), []).append(r)
    return list(out.values())


def waiting():
    """How many feedback groups /train synthesize would show: open feedback proposals and feedback not yet read."""
    return sum(1 for p in state().values() if p["status"] == "open" and p["source"] == FEEDBACK) + len(groups())


def feedback_text(group):
    """What the model reads about a group: the question (with the turn before it), the answer and the person's words."""
    first = group[0]
    lines = [f"The question: {cos_run.standalone(first)[:MAX_FIELD]}", f"The answer: {(first.get('reply') or '')[:MAX_FIELD]}"]
    lines += [f"{SAID[r['rating']]}: {words_of(r)[:MAX_FIELD]}" for r in group]
    return "\n".join(lines)


def question_lines(lines):
    """The questions in lines of a reply: bulleted or numbered lines, else lines that end with a question mark."""
    found = [m.group(1) for m in (BULLET.match(l) for l in lines) if m]
    if not found: found = [l for l in lines if l.strip().endswith("?")]
    return [" ".join(q.strip().strip('"').split()) for q in found if q.strip()]


def parse(reply):
    """{"understanding", "questions"} read from the model's reply; ValueError when it holds no understanding. The
    understanding may run over several lines, and its label may be missing (the text before the questions is it);
    questions may be missing (the caller asks for them on their own)."""
    head, body, in_questions = [], [], False
    for line in reply.splitlines():
        m = QUESTIONS_HEAD.match(line)
        if m:
            in_questions = True
            if m.group(1).strip(): body.append(m.group(1))
            continue
        (body if in_questions else head).append(line)
    text = " ".join(" ".join(head).split())
    m = FIELD.match(text)
    understanding = m.group(2).strip() if m else text
    if not understanding: raise ValueError("the model wrote no understanding")
    return {"understanding": understanding, "questions": question_lines(body)}


def understand(text, chat, count, earlier=None, correction=""):
    """The model's understanding of a group and its new questions (parse's dict). On a correction, the model reads its
    earlier understanding and the person's correction and writes it again; a correction without an earlier
    understanding (an unreadable proposal) is read with the feedback. Tries twice, warmer the second time, when the
    reply cannot be read; raises ValueError when neither can."""
    if correction and not earlier: text = f"{text}\nWhat they mean, in their words: {correction}"
    msgs = [{"role": "system", "content": UNDERSTAND_SYSTEM.format(n=count + SPARE_QUESTIONS)}, {"role": "user", "content": text}]
    if earlier:
        msgs += [{"role": "assistant", "content": f"UNDERSTANDING: {earlier['understanding']}\nQUESTIONS:\n"
                  + "\n".join(f"- {e['prompt']}" for e in earlier.get("examples", []))},
                 {"role": "user", "content": f"That is not quite right. The person says: {correction}\n"
                  "Write it again in the same format, following what they say."}]
    why = None
    for temperature in UNDERSTAND_TEMPERATURES:
        try:
            return parse(chat(msgs, max_tokens=UNDERSTAND_TOKENS, temperature=temperature))
        except ValueError as e:
            why = e
    raise why


def more_questions(understanding, n, avoid, chat):
    """n new questions where an answer must do what understanding says, none of them in avoid (fewer when the model
    writes fewer)."""
    listed = QUESTIONS_AVOID.format(listed="\n".join(f"- {q}" for q in avoid)) if avoid else ""
    reply = chat([{"role": "system", "content": QUESTIONS_SYSTEM},
                  {"role": "user", "content": QUESTIONS_ASK.format(n=n, understanding=understanding, avoid=listed)}],
                 max_tokens=UNDERSTAND_TOKENS, temperature=ANSWER_TEMPERATURE)
    seen = {q.lower() for q in avoid}
    return [q for q in question_lines(reply.splitlines()) if q.lower() not in seen][:n]


def original_answer(prompt, chat):
    """The served model's own answer to a new question, as it answers without guidance ("" when it writes none, or only
    answers cut off): one shorter than MIN_ORIGINAL is asked for again at more length, and the longer one kept."""
    msgs = [{"role": "user", "content": prompt}]
    answer = chat(msgs, max_tokens=ANSWER_TOKENS, temperature=ANSWER_TEMPERATURE).strip()
    if len(answer) >= MIN_ORIGINAL: return answer
    again = chat(msgs + [{"role": "assistant", "content": answer}, {"role": "user", "content": LONGER_ASK}] if answer else msgs,
                 max_tokens=ANSWER_TOKENS, temperature=ANSWER_TEMPERATURE).strip()
    return again if len(again) > len(answer) else answer


def off_by(text, target):
    """How many characters text is longer (positive) or shorter (negative) than target."""
    return len(text) - target


def protected(text):
    """The spans of text that are code ([(start, end)]): fenced blocks and inline code, which no edit touches."""
    return [m.span() for m in FENCE.finditer(text)] + [m.span() for m in INLINE_CODE.finditer(text)]


def units(text, sentences):
    """The passages of text an edit may rewrite, as (start, end): its paragraphs (blocks between blank lines), or with
    sentences its sentences (each line's text after a list or heading mark, split after . ! or ?). Passages shorter
    than MIN_UNIT characters or overlapping code are left out."""
    code = protected(text)
    spans = []
    if not sentences:
        for m in re.finditer(r"[^\n](?:[\s\S]*?)(?=\n\s*\n|\Z)", text):
            spans.append(m.span())
    else:
        pos = 0
        for line in text.split("\n"):
            mark = LIST_MARK.match(line)
            start = pos + (mark.end() if mark else 0)
            body = text[start:pos + len(line)]
            at = start
            for piece in SENTENCE_END.split(body):
                i = text.index(piece, at) if piece else at
                if piece.strip(): spans.append((i, i + len(piece)))
                at = i + len(piece)
            pos += len(line) + 1
    return [(a, b) for a, b in spans if b - a >= MIN_UNIT and not any(a < ce and cs < b for cs, ce in code)]


def tolerance(original_length, share=LENGTH_SHARE):
    """How many characters an answer may differ from an original of original_length: share of it, at least one."""
    return max(1, round(original_length * share))


def fit(text, target, understanding, chat):
    """text brought within LENGTH_SHARE of target's length (the module's docstring): passage edits by the model,
    paragraphs while the gap is over PARAGRAPH_GAP and sentences below it, each kept only when it narrows the gap and
    tried once. Returns the closest text (which may still be off: the caller checks)."""
    tried = set()
    for _ in range(FIT_EDITS):
        d = off_by(text, target)
        if abs(d) <= tolerance(target): return text
        spans = [s for s in units(text, sentences=abs(d) <= PARAGRAPH_GAP) if text[s[0]:s[1]] not in tried]
        if d > 0: spans = [s for s in spans if s[1] - s[0] > min(abs(d), (s[1] - s[0]) // 2)] or spans
        if not spans: break
        a, b = max(spans, key=lambda s: s[1] - s[0])
        unit = text[a:b]
        tried.add(unit)
        change = -min(abs(d), len(unit) // 2) if d > 0 else abs(d)
        want = len(unit) + change
        asked = [{"role": "system", "content": UNIT_SYSTEM},
                 {"role": "user", "content": UNIT_ASK.format(want=want, have=len(unit), how=UNIT_SHORTER if d > 0 else UNIT_LONGER,
                                                             understanding=understanding, unit=unit)}]
        edited = chat(asked, max_tokens=UNIT_TOKENS, temperature=FIT_TEMPERATURE).strip()
        if not edited or "```" in edited: continue
        candidate = text[:a] + edited + text[b:]
        if abs(off_by(candidate, target)) < abs(d):
            text = candidate
            tried.add(edited)
    return text


def echo(text, understanding):
    """The first ECHO_WORDS words of understanding in a row that text repeats ("" when it repeats none)."""
    said = WORD.findall(understanding.lower())
    grams = {" ".join(said[i:i + ECHO_WORDS]) for i in range(len(said) - ECHO_WORDS + 1)}
    words = WORD.findall(text.lower())
    return next((g for g in (" ".join(words[i:i + ECHO_WORDS]) for i in range(len(words) - ECHO_WORDS + 1)) if g in grams), "")


def redo(msgs, text, ask, target, understanding, chat):
    """text written again after ask (a hedge or an echo of the instructions), then fitted to target's length ("" when the model
    writes nothing)."""
    again = chat(msgs + [{"role": "assistant", "content": text}, {"role": "user", "content": ask}],
                 max_tokens=ANSWER_TOKENS, temperature=FIT_TEMPERATURE).strip()
    return fit(again, target, understanding, chat) if again else ""


def by_passage(prompt, original, understanding, said, chat):
    """The original rewritten one paragraph at a time (its MAX_PASSAGES longest, code never), each to do what
    understanding says at about its own length: a passage whose rewrite is further than PASSAGE_SHARE from its length,
    or holds code, keeps its old text. So the answer keeps about the original's length."""
    spans = sorted(sorted(units(original, sentences=False), key=lambda sp: sp[0] - sp[1])[:MAX_PASSAGES])
    out, at = [], 0
    for a, b in spans:
        passage = original[a:b]
        asked = [{"role": "system", "content": PASSAGE_SYSTEM},
                 {"role": "user", "content": PASSAGE_ASK.format(understanding=understanding, prompt=prompt, n=len(passage), passage=passage,
                                                                said=REWRITE_SAID.format(words=said) if said else "")}]
        new = chat(asked, max_tokens=UNIT_TOKENS + len(passage) // WORD_CHARS, temperature=ANSWER_TEMPERATURE).strip()
        near = abs(len(new) - len(passage)) <= PASSAGE_SHARE * len(passage)
        out += [original[at:a], new if new and near and "```" not in new else passage]
        at = b
    return "".join(out + [original[at:]])


def replacement(prompt, original, understanding, said, chat):
    """(chosen, why): the original rewritten to do what understanding says, about as long as the original (within
    dataset.PAIR_LENGTH_SHARE of it), with its checks (the module's docstring); chosen is "" and why says which check failed when none
    passes. said is the person's own words ("" for a rule)."""
    n = len(original)
    msgs = [{"role": "system", "content": REWRITE_SYSTEM.format(n=n, words=round(n / WORD_CHARS))},
            {"role": "user", "content": REWRITE_ASK.format(understanding=understanding, prompt=prompt, n=n, original=original,
                                                           said=REWRITE_SAID.format(words=said) if said else "")}]
    chosen = chat(msgs, max_tokens=ANSWER_TOKENS, temperature=ANSWER_TEMPERATURE).strip()
    refused = lint.refuses(chosen)
    if chosen: chosen = fit(chosen, n, understanding, chat)
    if not chosen or abs(off_by(chosen, n)) > tolerance(n) or refused:
        chosen = fit(by_passage(prompt, original, understanding, said, chat), n, understanding, chat)
    if lint.refuses(chosen): return "", "refusal"
    if chosen.strip() == original.strip(): return "", "refusal" if refused else "no change"
    hedges = [phrase for kind, phrase in lint.findings(chosen) if kind == "hedge"]
    if hedges: chosen = redo(msgs, chosen, HEDGE_ASK.format(phrases="; ".join(f'"{h}"' for h in hedges)), n, understanding, chat)
    if not chosen or lint.findings(chosen): return "", "hedging"
    phrase = echo(chosen, understanding)
    if phrase: chosen = redo(msgs, chosen, ECHO_ASK.format(phrase=phrase), n, understanding, chat)
    if not chosen or lint.findings(chosen): return "", "hedging"
    if echo(chosen, understanding): return "", "it repeats what the person wants"
    if abs(off_by(chosen, n)) > tolerance(n, dataset.PAIR_LENGTH_SHARE): return "", "length"
    return chosen, ""


def examples(understanding, count, chat, rated=None, questions=(), avoid=(), said=""):
    """(examples, failures): up to count examples [{"prompt", "context", "chosen", "rejected"}] and why each question
    given up failed ({why: times}). rated is the rated question ({"prompt", "context", "reply"}) whose reply an
    example replaces first (the served model's own answer when its "reply" is empty, rated_of), or None; questions are
    new questions to start with, and more are asked for (none in avoid, or repeated) until count examples pass or
    count * ATTEMPTS questions were tried."""
    out, failures, tried = [], {}, []
    if rated:
        prompt = cos_run.standalone(rated)
        original = (rated.get("reply") or "").strip() or original_answer(prompt, chat)
        chosen, why = replacement(prompt, original, understanding, said, chat) if original else ("", "no original answer")
        if chosen: out.append({"prompt": rated["prompt"], "context": rated.get("context") or [], "chosen": chosen,
                               "rejected": original})
        else: failures[why] = failures.get(why, 0) + 1
        tried.append(rated["prompt"])
    pool = [q for q in questions if q not in avoid]
    while len(out) < count and len(tried) < count * ATTEMPTS:
        if not pool:
            pool = more_questions(understanding, count - len(out) + SPARE_QUESTIONS, list(avoid) + tried, chat)
            if not pool: break
        prompt = pool.pop(0)
        tried.append(prompt)
        original = original_answer(prompt, chat)
        if not original:
            failures["no original answer"] = failures.get("no original answer", 0) + 1
            continue
        chosen, why = replacement(prompt, original, understanding, said, chat)
        if not chosen:
            failures[why] = failures.get(why, 0) + 1
            continue
        out.append({"prompt": prompt, "context": [], "chosen": chosen, "rejected": original})
    return out, failures


def model_calls(chat):
    """The chat to write with: the given one (tests), else the model server's, with the adapter off when
    the running profile loads one (the base model writes). A request that fails raises RuntimeError, so the review
    reports that the model server stopped answering. A reply cut off at its max_tokens counts as no reply: an example
    must be a whole answer, or the adapter learns to stop mid-sentence."""
    if chat: return chat
    scale = 0 if server.running_adapter() else None

    def served_chat(messages, max_tokens, temperature):
        """One request to the served model, thinking off; "" when the reply was cut off at max_tokens."""
        try:
            text, why = server.chat(messages, max_tokens=max_tokens, temperature=temperature, lora_scale=scale, finish=True)
        except (OSError, ValueError) as e:
            raise RuntimeError(f"the model server did not answer: {e}") from e
        return "" if why == "length" else text
    return served_chat


def check_writer(slot):
    """ValueError unless the model server was last started with slot's model: slot's profile, or a tuned one deployed
    from it. The examples become slot's training data, and a dataset never takes answers from another model. A server
    that is down is found by the first request (model_calls)."""
    running = server.running_profile()
    name = paths.SLOTS[slot]
    if not running: raise ValueError(f"the model server has run no assistant yet: pick {name} first (/model)")
    if deploy.slot_of(running) != slot:
        raise ValueError(f"the model server runs {running}, not {name}, whose examples these are: switch to {name} first (/model)")


def check_count(count):
    """ValueError unless count is a number of examples a proposal may ask for (1 to MAX_COUNT)."""
    if not 1 <= int(count) <= MAX_COUNT: raise ValueError(f"ask for 1 to {MAX_COUNT} examples, not {count}")


def named_group(ids):
    """The feedback records ids name, in the order given, for examples of them (duplicates dropped). KeyError for an
    id that is no record, ValueError for a record without the person's words (a /good with no reason: nothing to
    learn from)."""
    by_id = {r.get("id"): r for r in feedback.records()}
    out = []
    for i in dict.fromkeys(ids):
        r = by_id.get(i)
        if not r: raise KeyError(f"there is no feedback {i} (/train list)")
        if r["rating"] not in SHOWN_RATINGS or not words_of(r):
            raise ValueError(f"{i} has none of your words to learn from: rate with a reason (/train bad WHY, /train good WHY)")
        out.append(r)
    return out


def all_groups():
    """Every group of feedback with the person's words, synthesized from or not, oldest first, as
    [{"feedback": [ids], "question", "proposals": how many were written from any of them}] (/train synthesize all and
    its menu)."""
    made = {}
    for p in state().values():
        for i in p.get("feedback", []): made[i] = made.get(i, 0) + 1
    out = {}
    for r in feedback.records():
        if r["rating"] not in SHOWN_RATINGS or not words_of(r): continue
        out.setdefault(" ".join(cos_run.standalone(r).split()), []).append(r)
    return [{"feedback": [r["id"] for r in g], "question": g[0].get("prompt", ""),
             "proposals": max(made.get(r["id"], 0) for r in g)} for g in out.values()]


def rated_of(group, slot):
    """The rated question an example of the group replaces first: its first /bad or /better record with a reply, or
    None (a group of /good records: its reply is the one the person liked). Its "reply" is the rated reply when slot's
    model wrote it, else "" (slot's model then writes the original, examples): a dataset never takes answers from
    another model."""
    r = next((r for r in group if r["rating"] in REPLACED_RATINGS and (r.get("reply") or "").strip()), None)
    if not r: return None
    return {"prompt": r.get("prompt") or "", "context": r.get("context") or [],
            "reply": r["reply"] if r.get("profile") == slot else ""}


def said_of(group):
    """The person's words about a group, joined ("" for none)."""
    return "; ".join(w for w in (words_of(r) for r in group) if w)[:MAX_FIELD]


def write(event, understanding, count, chat, rated=None, questions=(), avoid=(), said=""):
    """Fill event with the understanding and the examples written for it, log it and return the proposal."""
    made, failures = examples(understanding, count, chat, rated, questions, avoid, said)
    event.update(understanding=understanding, count=count, examples=made, failures=failures)
    store.append(paths.PROPOSALS, event)
    return {**event, "id": event["proposal"], "status": "open"}


def next_proposal(slot, skip=(), count=DEFAULT_COUNT, feedback_ids=(), chat=None):
    """The next proposal to show the person. With feedback_ids, one of those records: an open one for slot made from
    exactly them and not in skip, else a new one of count examples whose questions none of their earlier proposals
    asked. Without, one from the feedback not yet read: an open one for slot not in skip (an open proposal of another
    assistant waits for that assistant's review: approved, it trains that one), else a new one for the oldest group not
    yet synthesized from. Examples are written by slot's model (check_writer, unless chat is given). A group the
    model's reply cannot be read for becomes an unreadable proposal. None when there is nothing left. Raises
    RuntimeError when the model server does not answer, KeyError for a record that is not there, and ValueError for an
    unknown slot, a count out of range, a record without the person's words, or a server that runs another model."""
    if slot not in paths.SLOTS: raise ValueError(f"unknown assistant {slot!r}: one of {', '.join(paths.SLOTS)}")
    check_count(count)
    named = named_group(feedback_ids) if feedback_ids else None
    want = {r["id"] for r in named} if named else None
    for p in state().values():
        if p["status"] != "open" or p["id"] in skip or p.get("slot") != slot or p["source"] != FEEDBACK: continue
        if want is None or set(p.get("feedback", [])) == want: return p
    pending = [named] if named else groups()
    if not pending: return None
    if not chat: check_writer(slot)
    chat = model_calls(chat)
    event = {"proposal": store.new_id("pr", state().keys()), "event": "proposed", "slot": slot, "time": store.now()}
    group = pending[0]
    asked = [e["prompt"] for p in state().values() if want and want & set(p.get("feedback", [])) for e in p.get("examples", [])]
    event.update(source=FEEDBACK, feedback=[r.get("id", "") for r in group], question=group[0].get("prompt", ""))
    try:
        u = understand(feedback_text(group), chat, count)
    except ValueError as e:
        event.update(understanding="", count=count, examples=[], unreadable=str(e))
        store.append(paths.PROPOSALS, event)
        return {**event, "id": event["proposal"], "status": "open"}
    rated = rated_of(group, slot)
    if rated and rated["prompt"] in asked: rated = None               # its pair was written already: new questions only
    return write(event, u["understanding"], count, chat, rated, u["questions"], avoid=asked, said=said_of(group))


def revise(pid, correction, chat=None):
    """Write an open proposal again after the person's correction, with as many examples as it asked for: for feedback
    a new understanding (for an unreadable proposal, a first try with the person's words), for a rule the rule with
    the correction added. Returns the proposal. Raises KeyError for an unknown or decided proposal, and ValueError for
    an empty correction, a server that runs another model, or a reply that still cannot be read (the proposal stays as
    it was)."""
    p = state().get(pid)
    if not p or p["status"] != "open": raise KeyError(f"{pid} is not waiting for review")
    correction = " ".join((correction or "").split())
    if not correction: raise ValueError("say what to correct")
    if not chat: check_writer(p["slot"])
    chat = model_calls(chat)
    count = int(p.get("count") or DEFAULT_COUNT)
    event = {k: p[k] for k in ("proposal", "slot", "source", "feedback", "question") if k in p}
    event.update(event="revised", correction=correction, time=store.now(), feedback=p.get("feedback", []))
    if p["source"] == RULE:
        event.update(rule_id=p["rule_id"], rule_text=p["rule_text"])
        understanding = CORRECTED.format(understanding=RULE_UNDERSTANDING.format(rule=p["rule_text"]), correction=correction)
        return write(event, understanding, count, chat)
    group = [r for r in feedback.records() if r.get("id") in p["feedback"]] or [{"rating": "bad", "note": "", "prompt": p["question"]}]
    u = understand(feedback_text(group), chat, count, earlier=None if p.get("unreadable") else p, correction=correction)
    said = "; ".join(x for x in (said_of(group), correction) if x)
    return write(event, u["understanding"], count, chat, rated_of(group, p["slot"]), u["questions"], said=said)


def approve(pid):
    """The person agreed: add the proposal's examples to synthetic.jsonl (redacted) and mark it approved. Returns
    {"proposal", "examples", "pairs"}. KeyError for an unknown or decided proposal, ValueError for an unreadable one
    (it has nothing to approve)."""
    p = state().get(pid)
    if not p or p["status"] != "open": raise KeyError(f"{pid} is not waiting for review")
    if p.get("unreadable"): raise ValueError(f"{pid} has nothing to approve: correct it, skip it or discard it")
    now = store.now()
    for e in p.get("examples", []):
        context = [{"role": m["role"], "content": dataset.redact(m.get("content", ""))} for m in e.get("context") or []
                   if isinstance(m, dict) and m.get("role") in dataset.CONTEXT_ROLES]
        store.append(paths.SYNTHETIC, {"proposal": pid, "slot": p.get("slot", ""), "prompt": dataset.redact(e["prompt"]),
                                       "context": context, "chosen": dataset.redact(e["chosen"]),
                                       "rejected": dataset.redact(e.get("rejected", "")), "time": now})
    store.append(paths.PROPOSALS, {"proposal": pid, "event": "approved", "time": now})
    return {"proposal": pid, "examples": len(p.get("examples", [])),
            "pairs": sum(1 for e in p.get("examples", []) if e.get("rejected"))}


def discard(pid):
    """The person declined: the proposal is closed without examples, and its feedback is not read again (it stays in
    the datasets as rated). KeyError for an unknown or decided proposal."""
    p = state().get(pid)
    if not p or p["status"] != "open": raise KeyError(f"{pid} is not waiting for review")
    store.append(paths.PROPOSALS, {"proposal": pid, "event": "discarded", "time": store.now()})
    return {"proposal": pid}


def approved_examples(slot=""):
    """How many approved examples synthetic.jsonl holds (for slot, or every slot when "")."""
    return sum(1 for r in store.read(paths.SYNTHETIC) if not slot or r.get("slot") == slot)


def whole(answer):
    """An answer as the review shows it: whole, with its own line breaks (code keeps its indentation). It is not
    indented: the review's pager wraps a long line back to its left edge and scrolls, so nothing is cut."""
    return "\n".join(line.rstrip() for line in answer.strip().splitlines())


def text(p):
    """A proposal as the person reads it in the review: where it came from, the understanding and every example in full
    (its question, the answer it teaches and, for a pair, the original it replaces: the person approves both, with
    their lengths); for an unreadable one, the question and why (never the model's unreadable reply)."""
    if p.get("unreadable"):
        return "\n".join([f"COS could not write what it understood from this feedback ({p['id']}, from {', '.join(p.get('feedback', []))}): "
                          f"{p['unreadable']}.", "", f"The question: {' '.join((p.get('question') or '').split())}", "",
                          "Correct it to say what you meant, skip it for now, or discard it."])
    if p.get("source") == RULE:
        lines = [f"Examples of {p['rule_id']} ({p['id']}): {p['rule_text']}"]
        if p.get("correction"): lines.append(f"With your correction: {p['correction']}")
    else:
        lines = [f"What I understood ({p['id']}, from {', '.join(p.get('feedback', []))}):", p["understanding"]]
    shown, asked = p.get("examples", []), int(p.get("count") or len(p.get("examples", [])))
    pairs = sum(1 for e in shown if e.get("rejected"))
    lines += ["", f"{len(shown)} of the {asked} examples asked for ({pairs} with the original answer to learn against; each "
              "answer is about as long as the original it replaces):"]
    for i, e in enumerate(shown, 1):
        lines += ["", f"{i}. {e['prompt']}", f"Answer ({len(e['chosen'])} characters):", whole(e["chosen"])]
        if e.get("rejected"): lines += [f"Original answer, learned against ({len(e['rejected'])} characters):", whole(e["rejected"])]
    if len(shown) < asked:
        why = ", ".join(f"{w} ({n})" for w, n in (p.get("failures") or {}).items()) or "their checks"
        lines += ["", f"The other questions tried failed: {why}. Correct it to try again, or approve these."]
    return "\n".join(lines)
