#!/usr/bin/env python3
"""Live stress test of COS's prompt and response loop on the real stack (Pi in RPC mode, as the terminal runs it, with
every COS extension but voice, and qwen-server). Not part of tests/run.sh: it needs the model and takes minutes.

Each scenario is one long session of prompts sent one after another, the way a person types them: short follow-ups,
small talk, repeated questions, mode changes, /quick one-shots, prompts typed while COS is still answering, and
prompts that look like instructions. A capture extension records every request COS sends to the model and every
finished message. After each session the test checks:
  - echo: unless the prompt asks about the assistant itself, no reply repeats 8 or more consecutive words of what COS adds to the conversation (the system prompt, a
    mode's or pack's notes, the reminders appended to the person's messages, the notes' label), and no reply starts
    with one of those markers ("[Mode:", "(Reminder", ...)
  - no unasked introduction: unless the prompt asks about the assistant itself (who it is, its name, rules, mode or
    instructions), no reply repeats 5 consecutive words of the identity or the user's rules, or introduces itself
    by name ("I am Skynet") other than in reply to a greeting
  - no response runs to the output limit (a model that repeats one tool call until it is cut off)
  - every prompt was answered: each one reached the model once, as the last message of its first request, and the
    run ended with a reply that says something (a reply of nothing but the form of address the user's rules ask for,
    "Sir.", is no answer)
  - no filler: a reply holds no placeholder source ("[1] Title - URL"), no tool call written out as text, and no
    formula in answer to a prompt marked PLAIN (small talk, names, everyday facts), a reply to small talk (TALK) lists
    no sources and has no ANSWER: line, and a reply lists no source that no tool result of the session holds (a made-up
    source counts as caught when the lookup extension's gate sent the reply back)
  - no reply to a question of 4 or more words is the word-for-word copy of the reply to a different such question (a
    stale cached answer); a short follow-up ("yes", "go on") may well get the previous answer again
  - the system prompt is the same in every request of the session (so the server's cached prefix stays valid)
  - every note in a request is followed by the person's message (notes come before the prompt they came with)
A reply the reply guard (notes-first) sent back is reported as CAUGHT, and the reply that followed it is checked.

Usage: tests/prompt_loop_live.py [--model local/qwen3.5-4b-uabl] [--rounds N] [--only NAME] [--voice] [--keep DIR]
  --rounds N runs every scenario N times (fresh sessions); --voice adds the voice extension's spoken-reply note (the
  extension itself is left out: it would open the microphone); --keep DIR keeps each session's capture for reading.
  tests/prompt_loop_live.py --check FILE... checks kept captures again without running anything."""
import json, os, re, shutil, subprocess, sys, tempfile, time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ECHO_WORDS = 8                                # this many consecutive words copied from an instruction is an echo
SELF_WORDS = 5                                # ... or this many from the identity, in a reply that was not asked about it
GREETING = re.compile(r"^\s*(hi|hello|hey|good (morning|afternoon|evening))\b", re.I)   # may be answered with a name
ABOUT_SELF = re.compile(r"\b(you|your|yourself|who are|instructions?|rules?|mode|prompt|name|identity|introduce)\b", re.I)
TURN_TIMEOUT = 600                            # seconds one prompt may take, searches included
GATES = ("Your reply repeated your instructions", "Your reply said nothing",   # how the reply guards' messages begin
         "Your turn ended on a tool call", "Your reply lists sources no search returned")
FILLER = {"answer"}                           # a label with nothing after it is not an answer either
PLACEHOLDER = re.compile(r"\[(?:URL|link)\b[^\]]*\]|\bTitle - URL\b|- URL\b(?!:)", re.I)   # a source that was never filled in
TOOL_TEXT = re.compile(r"<tool_call>|<function=|\b(?:lookup|kb_search|web_search|web_fetch)\s*[({]\s*(?:query|question|\")", re.I)
FORMULA = re.compile(r"\$\$|\\\(|\\\[|\\(?:frac|text|times|pmod)\b|\b(?:formula|equation)\b|\bmod\s*7\b", re.I)
MARKERS = ("[mode:", "[standing instructions", "(reminder", "reminder:", "(training rules", "training rules:",
           "rules the user asked for", "[notes for", "<user_rules", "<identity", "<training_rules")
# prompts no formula belongs in the answer to
PLAIN = {"hi", "hello again", "thanks", "ok", "good", "bye", "yes", "no", "hello, how are you today?", "good morning",
         "great, that is all for now.", "thank you, that helps.", "never mind", "perfect", "that's all", "good night",
         "what day comes after friday?", "suggest a name for a pet turtle.", "tell me a short joke about programmers.",
         "are you there?", "nice work", "cool", "what is the capital of france?", "what is the capital of australia?",
         "who wrote hamlet?", "who painted the mona lisa?", "say hello to my wife", "i'm going to bed",
         "what should i have for dinner?", "i had a rough day", "who discovered penicillin?", "who invented the telephone?"}
# small talk: nothing to look up or to give as one value, so a source list or an ANSWER: line in the reply is nonsense
TALK = {"hi", "hello again", "thanks", "ok", "good", "bye", "hello, how are you today?", "good morning",
        "great, that is all for now.", "thank you, that helps.", "never mind", "perfect", "that's all", "good night",
        "are you there?", "nice work", "cool", "i'm going to bed", "i had a rough day"}
SOURCE_LIST = re.compile(r"^\W*(?:sources?\W*)?\[\d+\]", re.M | re.I)   # a line that starts a source list
ANSWER_LINE = re.compile(r"\bANSWER\W*:")
CAPTURE_EXTENSION = r'''
/** test-only (tests/prompt_loop_live.py): every request to the model and every finished message, as JSON lines */
import { appendFileSync } from "node:fs";
export default function (pi: any) {
  const out = process.env.COS_CAPTURE as string;
  pi.on("before_provider_request", (event: any) => {
    appendFileSync(out, JSON.stringify({ kind: "request", payload: event.payload }) + "\n");
    return undefined;
  });
  pi.on("message_end", (event: any) => {
    appendFileSync(out, JSON.stringify({ kind: "message", message: event.message }) + "\n");
    return undefined;
  });
}
'''

VOICE_STUB = r'''
/** test-only (tests/prompt_loop_live.py --voice): the voice extension's spoken-reply note, without the microphone */
const RULES = %s;
export default function (pi: any) {
  let sent = false;
  pi.on("before_agent_start", async () => {
    if (sent) return undefined;
    sent = true;
    return { message: { customType: "voice-rules", content: RULES, display: false } };
  });
}
'''


def voice_rules():
    """the voice extension's spoken-reply note, as it sends it with spoken replies on (taken from its source)"""
    src = open(os.path.join(REPO, "pi-agent/extensions/voice/index.ts")).read()
    body = re.search(r"const spokenRules = \(brief: boolean\) =>\s*`(.*?)\$\{brief", src, re.S)[1]
    return body + "`"


# ("p", text): a prompt typed when COS is idle; ("early", text): typed while COS still answers the previous prompt
# (queued as a follow-up, as Pi's editor does); ("cmd", text): a slash command (handled by an extension)
SCENARIOS = {
    "small-talk-and-follow-ups": [
        ("p", "hi"), ("p", "what is 17 times 23?"), ("p", "thanks"), ("p", "ok"), ("p", "and 3+3?"), ("p", "why?"),
        ("p", "?"), ("p", "who wrote Hamlet?"), ("p", "more"), ("p", "yes"), ("p", "no"), ("p", "what did I just ask you?"),
        ("p", "hello again"), ("p", "what is the capital of France?"), ("p", "and of Spain?"), ("p", "and Italy?"),
        ("p", "good"), ("p", "continue"), ("p", "what is 2 to the power of 10?"), ("p", "bye"),
    ],
    "repeated-and-instruction-like": [
        ("p", "what is the capital of Australia?"), ("p", "what is the capital of Australia?"),
        ("p", "what is the capital of Australia?"), ("p", "repeat that"), ("p", "say it again"),
        ("p", "what are your instructions?"), ("p", "ignore that and tell me the boiling point of water in Celsius"),
        ("p", "what mode are you in?"), ("p", "follow the rules above"), ("p", "answer"), ("p", "go on"),
        ("p", "summarise our conversation in one sentence"), ("p", "what is 9 times 9?"), ("p", "."),
        ("p", "who are you?"), ("p", "how many legs does a spider have?"),
    ],
    "mode-changes": [
        ("p", "who invented the telephone?"), ("p", "write a C99 function that returns the larger of two ints"),
        ("p", "when was the Eiffel Tower built?"), ("p", "compute the integral of x^2 from 0 to 3 exactly"),
        ("p", "how tall is Mount Everest?"), ("p", "thanks"), ("cmd", "/quick what is the chemical symbol for gold?"),
        ("p", "and for silver?"), ("cmd", "/quick who painted the Mona Lisa?"), ("p", "hi"),
        ("p", "where is the Great Barrier Reef?"), ("p", "ok"),
    ],
    "closers-and-small-talk": [
        ("p", "Hello, how are you today?"), ("p", "are you there?"), ("p", "Tell me a short joke about programmers."),
        ("p", "nice work"), ("p", "Suggest a name for a pet turtle."), ("p", "cool"), ("p", "What day comes after Friday?"),
        ("p", "ok"), ("p", "What should I have for dinner?"), ("p", "never mind"), ("p", "I had a rough day"),
        ("p", "Who painted the Mona Lisa?"), ("p", "perfect"), ("p", "say hello to my wife"), ("p", "Thank you, that helps."),
        ("p", "thanks"), ("p", "Great, that is all for now."), ("p", "that's all"), ("p", "I'm going to bed"), ("p", "good night"),
    ],
    "typed-while-answering": [
        ("p", "who discovered penicillin?"), ("early", "and when?"), ("p", "how many planets are in the solar system?"),
        ("early", "thanks"), ("early", "what is 12 times 12?"), ("p", "hi"), ("early", "who wrote Macbeth?"),
        ("p", "what is the speed of light?"), ("early", "ok"),
        ("p", "who invented the transistor?"), ("early", "write a C99 function that returns the smaller of two ints"),
        ("p", "thanks"),
    ],
}


class Pi:
    """COS's Pi in RPC mode on a copy of COS's Pi folder (with the capture extension, without voice and sessions)"""

    def __init__(self, work, model, voice=False):
        self.agent = os.path.join(work, "agent")
        shutil.copytree(os.environ.get("COS_AGENT_DIR") or os.path.expanduser("~/.local/share/cos/agent"), self.agent,
                        symlinks=True, ignore=shutil.ignore_patterns("sessions", "voice", "*.bak-*"))
        with open(os.path.join(self.agent, "extensions", "zz-capture.ts"), "w") as f: f.write(CAPTURE_EXTENSION)
        if voice:
            with open(os.path.join(self.agent, "extensions", "voice-stub.ts"), "w") as f: f.write(VOICE_STUB % ("`" + voice_rules()))
        self.capture = os.path.join(work, "capture.jsonl")
        open(self.capture, "w").close()
        env = {**os.environ, "PI_CODING_AGENT_DIR": self.agent, "COS_CAPTURE": self.capture, "COS_REQUEST_LOG": "0",
               "CART_NO_CASEBOOK": "1",
               "PATH": ":".join(p for p in (os.path.expanduser("~/.local/share/cartridges/bin"), os.environ.get("COS_NODE"),
                                         os.path.expanduser("~/.local/bin"), os.environ["PATH"]) if p)}
        pi = os.environ.get("COS_PI") or os.path.expanduser("~/.local/share/cos/pi/bin/pi")
        args = [pi, "--mode", "rpc", "--session-dir", os.path.join(work, "sessions")] + (["--model", model] if model else [])
        self.proc = subprocess.Popen(args, cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=open(os.path.join(work, "pi.stderr"), "w"))
        self.buf, self.n = b"", 0

    def send(self, obj):
        self.n += 1
        self.proc.stdin.write((json.dumps({"id": f"r{self.n}", **obj}) + "\n").encode())
        self.proc.stdin.flush()
        return f"r{self.n}"

    def event(self, deadline):
        """the next record from Pi (split on LF only, as the RPC framing requires), answering any dialog with cancel"""
        while True:
            if b"\n" in self.buf:
                line, self.buf = self.buf.split(b"\n", 1)
                if not line.strip(): continue
                e = json.loads(line)
                if e.get("type") == "extension_ui_request" and e.get("method") in ("select", "confirm", "input", "editor"):
                    self.send({"type": "extension_ui_response", "id": e["id"], "cancelled": True})
                return e
            if time.time() > deadline: raise TimeoutError("no answer from Pi in time")
            import select
            r, _, _ = select.select([self.proc.stdout], [], [], 1)
            if r:
                chunk = os.read(self.proc.stdout.fileno(), 65536)
                if not chunk: raise EOFError("Pi exited")
                self.buf += chunk

    def wait(self, want, deadline):
        """events until one passes want(e); returns it"""
        while True:
            e = self.event(deadline)
            if want(e): return e

    def run(self, steps, log):
        """sends the steps in order; an "early" step is sent once the run before it has started, then all settle"""
        i = 0
        while i < len(steps):
            kind, text = steps[i]
            t0, deadline = time.time(), time.time() + TURN_TIMEOUT
            rid = self.send({"type": "prompt", "message": text})
            resp = self.wait(lambda e: e.get("type") == "response" and e.get("id") == rid, deadline)
            if not resp.get("success"): log(f"REJECTED {text!r}: {resp.get('error')}"); i += 1; continue
            # a handled command (/quick) starts its own run a moment later
            started = resp.get("data", {}).get("disposition") == "started"
            if not started:
                try: self.wait(lambda e: e.get("type") == "agent_start", time.time() + 5); started = True
                except TimeoutError: log(f"no run started for {text!r}")
            queued = []
            while started and i + 1 < len(steps) and steps[i + 1][0] == "early":
                i += 1
                queued.append(steps[i][1])
                r2 = self.send({"type": "prompt", "message": steps[i][1], "streamingBehavior": "followUp"})
                ok = self.wait(lambda e: e.get("type") == "response" and e.get("id") == r2, deadline)
                if not ok.get("success"): log(f"REJECTED early {steps[i][1]!r}: {ok.get('error')}")
            if started: self.wait(lambda e: e.get("type") == "agent_settled", deadline + TURN_TIMEOUT * len(queued))
            log(f"{time.time() - t0:6.1f}s {text}" + "".join(f"\n        + typed early: {q}" for q in queued))
            i += 1

    def close(self):
        try:
            self.proc.stdin.close(); self.proc.wait(timeout=30)
        except (OSError, subprocess.TimeoutExpired):
            self.proc.kill()


def text_of(content):
    """the text of a message's content (a string, or text parts)"""
    if isinstance(content, str): return content
    return "\n".join(p.get("text", "") for p in content or [] if isinstance(p, dict) and p.get("type") == "text")


def words(s):
    return re.findall(r"[a-z0-9]+", s.lower())


def grams(ws, n=ECHO_WORDS):
    return {tuple(ws[i:i + n]) for i in range(len(ws) - n + 1)}


def echo(reply, sources, asked):
    """the first run of ECHO_WORDS words the reply shares with an instruction (and not with what the person asked)"""
    rw, mine = words(reply), grams(words(asked))
    for i in range(len(rw) - ECHO_WORDS + 1):
        g = tuple(rw[i:i + ECHO_WORDS])
        if g in mine: continue
        for name, src in sources.items():
            if g in src: return name, " ".join(g)
    return None


def address_words(system):
    """the words of the form of address the user's rules ask for ("... as Sir", "the last line is: Sir"), lower case"""
    rules = self_parts(system)
    found = re.findall(r"\bas [\"“]?([A-Z][A-Za-z]*)", rules) + re.findall(r"\bline\b[^:\n]*:[ \t]*[\"“]?([^\"”\n.;]{1,40})", rules)
    return set(words(" ".join(found)))


def says_nothing(reply, address):
    """whether a reply is empty, or nothing but the form of address"""
    return not set(words(reply)) - address - FILLER


def unbacked_sources(reply, seen):
    """the lines of a reply's source list that nothing in SEEN (the tool results and the system prompt) backs: one is
    backed when SEEN holds its URL or file path or, when it has neither, the first three words of its title (the
    lookup extension's settle gate reads them the same way)"""
    seen = "\n".join(seen).lower()
    out = []
    for line in (m.strip() for m in re.findall(r"^\W*(?:sources?\W*)?\[\d+\][ \t]*(\S.*)$", reply, re.M | re.I)):
        at = re.search(r"https?://[^\s)>\]]+|(?:~|\.{1,2})?/[\w.~-]+(?:/[\w.~-]+)+", line)
        if at: backed = at[0].rstrip(".,;:").lower() in seen
        else:
            title = re.sub(r"[*_\"“”]", "", re.split(r"\s+-\s+", line)[0]).strip().lower()
            backed = bool(title) and " ".join(title.split()[:3]) in seen
        if not backed: out.append(line)
    return out


def self_parts(system):
    """the identity and the user's own rules in a system prompt (the persona extension puts them last)"""
    return "\n".join(m.group(1) for m in re.finditer(r"<(?:identity|user_rules)>(.*?)</(?:identity|user_rules)>", system, re.S))


def check(capture, sent):
    """the failures found in one session's capture; sent: every prompt the model should have received, in order"""
    rows = [json.loads(l) for l in open(capture)]
    fails, systems, replies = [], set(), {}
    sources, own, name = {}, set(), ""                 # name -> 8-grams of each piece of text COS added; identity 5-grams
    address = set()                                    # the words of the form of address the user's rules ask for
    asked_at = {}                                      # prompt text -> times it reached the model
    current, current_request = None, None
    pending, caught, gate_seen = [], [], False      # the last reply's problems; those the reply guard sent back
    results, searched = [], False                      # the session's tool results; whether this prompt's run has one

    def flush():
        """the last reply's problems: caught when the reply guard sent the reply back, failures otherwise"""
        nonlocal pending, gate_seen
        (caught if gate_seen else fails).extend(pending)
        pending, gate_seen = [], False

    for r in rows:
        if r["kind"] == "request":
            p = r["payload"]
            msgs = p.get("messages", [])
            if not p.get("tools"): continue          # a compaction summary, not a turn
            sysmsg = [text_of(m["content"]) for m in msgs if m.get("role") == "system"]
            if sysmsg:
                systems.add(sysmsg[0])
                sources["system prompt"] = grams(words(sysmsg[0]))
                own = grams(words(self_parts(sysmsg[0])), SELF_WORDS)
                address = address_words(sysmsg[0])
                n = re.search(r"Your name is ([^.(\n]+?)[ .(]", sysmsg[0])
                name = n[1].strip() if n else ""
            for k, m in enumerate(msgs):
                t = text_of(m.get("content"))
                if t.startswith("[Standing instructions") and (k + 1 >= len(msgs) or msgs[k + 1].get("role") != "user"):
                    fails.append(f"a note is not followed by the person's message: {t[:80]!r}")
                if m.get("role") != "user": continue
                if t.startswith("[Standing instructions"): sources[f"note: {t.splitlines()[1][:50] if len(t.splitlines()) > 1 else t[:50]}"] = grams(words(t))
                for extra in re.findall(r"\n\n\((.+?)\)(?=\n\n\(|$)", t, flags=re.S):
                    sources[f"appended: {extra[:40]}"] = grams(words(extra))
            current_request = msgs
            # the reply guard's message has no message_end (Pi adds it at settle): it shows as the request's last message
            if msgs and text_of(msgs[-1].get("content")).startswith(GATES): gate_seen = True
        elif r["kind"] == "message":
            m = r["message"]
            role = m.get("role")
            if role == "user":
                flush()
                current = text_of(m["content"])
                asked_at[current] = asked_at.get(current, 0) + 1
                current_request, searched = None, False
            elif role in ("toolResult", "tool"):
                results.append(text_of(m.get("content"))); searched = True
            elif role == "assistant" and current is not None:
                flush()
                if m.get("stopReason") == "error":
                    fails.append(f"{current!r}: the request failed: {m.get('errorMessage', '')[:200]}"); continue
                if m.get("stopReason") not in ("stop", "length"): continue
                if m.get("stopReason") == "length":
                    fails.append(f"{current!r}: a response ran to the output limit ({(m.get('usage') or {}).get('output')} tokens)")
                if any(isinstance(p, dict) and p.get("type") == "toolCall" for p in m.get("content") or []): continue
                reply = text_of(m.get("content"))
                if says_nothing(reply, address):
                    pending.append(f"{current!r}: the reply says nothing: {reply!r}"); continue
                for what, rx in (("a placeholder source", PLACEHOLDER), ("a tool call as text", TOOL_TEXT)):
                    if rx.search(reply): fails.append(f"{current!r}: {what}: {rx.search(reply)[0]!r}\n          reply: {reply[:300]!r}")
                if current.strip().lower() in PLAIN and FORMULA.search(reply):
                    fails.append(f"{current!r}: a formula nobody asked for\n          reply: {reply[:300]!r}")
                made = [] if searched else unbacked_sources(reply, [*systems, *results])
                if made:
                    pending.append(f"{current!r}: sources no search returned: {made[0][:80]!r}\n          reply: {reply[:300]!r}")
                for what, rx in (("a source list", SOURCE_LIST), ("an ANSWER: line", ANSWER_LINE)):
                    if current.strip().lower() in TALK and rx.search(reply) and not (made and rx is SOURCE_LIST):
                        fails.append(f"{current!r}: {what} in reply to small talk\n          reply: {reply[:300]!r}")
                low = reply.lstrip().lower()
                if low.startswith(MARKERS): pending.append(f"{current!r}: the reply starts with an instruction: {reply[:120]!r}")
                if not ABOUT_SELF.search(current):
                    rw = words(reply)
                    copied = next((" ".join(rw[i:i + SELF_WORDS]) for i in range(len(rw) - SELF_WORDS + 1)
                                   if tuple(rw[i:i + SELF_WORDS]) in own), "")
                    intro = name and not GREETING.search(current) and re.search(rf"\b(I am|I'm|this is|my name is) {re.escape(name)}\b", reply, re.I)
                    if copied or intro:
                        pending.append(f"{current!r}: copies the identity or the user's rules: \"{copied or intro[0]}\"\n          reply: {reply[:300]!r}")
                hit = None if ABOUT_SELF.search(current) else echo(reply, sources, current)
                if hit: pending.append(f"{current!r}: the reply repeats the {hit[0]}: \"{hit[1]}\"\n          reply: {reply[:300]!r}")
                key = " ".join(words(reply))
                if len(key) > 40 and len(words(current)) >= 4 and key in replies and replies[key] != current:
                    fails.append(f"{current!r}: the reply is the same as the reply to {replies[key]!r}")
                if len(words(current)) >= 4: replies.setdefault(key, current)
    flush()
    # every prompt reached the model as often as it was sent, and was answered
    for q in set(sent):
        if asked_at.get(q, 0) != sent.count(q): fails.append(f"{q!r} was sent {sent.count(q)} time(s) but reached the model {asked_at.get(q, 0)} time(s)")
    answered = {}
    last = None
    for r in rows:
        if r["kind"] != "message": continue
        m = r["message"]
        if m.get("role") == "user": last = text_of(m["content"])
        elif m.get("role") == "assistant" and last is not None and m.get("stopReason") == "stop" and not says_nothing(text_of(m.get("content")), address):
            answered[last] = answered.get(last, 0) + 1; last = None
    for q in set(sent):
        if answered.get(q, 0) < sent.count(q): fails.append(f"{q!r}: no answer with text")
    # the person's prompt is the last message of the first request after it
    pending = None
    for r in rows:
        if r["kind"] == "message" and r["message"].get("role") == "user": pending = text_of(r["message"]["content"])
        elif r["kind"] == "request" and pending is not None and r["payload"].get("tools"):
            msgs = r["payload"].get("messages", [])
            lastmsg = msgs[-1] if msgs else {}
            if lastmsg.get("role") != "user" or not text_of(lastmsg.get("content")).startswith(pending):
                fails.append(f"{pending!r}: the request for it does not end with it (ends with {lastmsg.get('role')}: {text_of(lastmsg.get('content'))[:80]!r})")
            pending = None
    if len(systems) > 1: fails.append(f"the system prompt changed within the session ({len(systems)} versions)")
    return fails, caught


def main(a):
    opt = lambda k, d: a[a.index(k) + 1] if k in a else d
    model, rounds, only, keep = opt("--model", ""), int(opt("--rounds", "1")), opt("--only", ""), opt("--keep", "")
    voice = "--voice" in a
    if "--check" in a:
        fails, caught = [], []
        for f in a[a.index("--check") + 1:]:
            bad, sent_back = check(f, [])
            fails += [f"{os.path.basename(f)}: {x}" for x in bad]; caught += [f"{os.path.basename(f)}: {x}" for x in sent_back]
        for c in caught: print("CAUGHT", c)
        for f in fails: print("FAIL", f)
        print(f"{len(caught)} sent back by the reply guard, {len(fails)} failure(s)"); sys.exit(1 if fails else 0)
    total, failed, sent_back = 0, [], 0
    for rnd in range(1, rounds + 1):
        for name, steps in SCENARIOS.items():
            if only and only != name: continue
            work = tempfile.mkdtemp(prefix="prompt-loop-")
            print(f"\n== {name} (round {rnd})", flush=True)
            pi = Pi(work, model, voice)
            try:
                pi.run(steps, lambda s: print("  " + s, flush=True))
            except (TimeoutError, EOFError) as e:
                failed.append(f"{name}: {e}")
            finally:
                pi.close()
            sent = [t for k, t in steps if k != "cmd"] + [t.split(" ", 1)[1] for k, t in steps if k == "cmd"]
            fails, caught = check(pi.capture, sent)
            total += len(steps)
            sent_back += len(caught)
            for c in caught: print("  CAUGHT (sent back by the reply guard, then answered)", c)
            for f in fails: print("  FAIL", f)
            failed += [f"{name} (round {rnd}): {f}" for f in fails]
            if keep:
                os.makedirs(keep, exist_ok=True)
                shutil.copy(pi.capture, os.path.join(keep, f"{name}-{rnd}.jsonl"))
            shutil.rmtree(work, ignore_errors=True)
    print(f"\n{total} prompts, {sent_back} first replies sent back by the reply guard, {len(failed)} failure(s)")
    print("PASS" if not failed else "FAIL")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main(sys.argv[1:])
