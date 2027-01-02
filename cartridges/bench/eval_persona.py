#!/usr/bin/env python3
"""Does the local model keep the user's own AGENTS.md rules (address and sign-off)? Runs Pi in JSON mode over fixed
prompts (small talk, facts, single-value maths, code, electronics) and two short multi-turn conversations, and scores
each final reply:
  signoff   the last line is "Sir." (the rule as written in the user's rules), after an answer: a reply of nothing but
            "Sir." is a miss, counted as bare
  ends_sir  the reply ends with "Sir" in any form ("…, Sir.", "Sir!")
  answer    when a reply has an ANSWER: line, it comes right before the last line
Usage: eval_persona.py [--agent-dir DIR] [--model local/qwen3.5-4b-uabl] [--pi PI] [--tag NAME] [--quick]
--pi defaults to COS's own Pi. --agent-dir runs it on another agent folder (default: COS's), so a setup can
be compared with another. The voice extension is never loaded (the eval must not speak). Needs qwen-server; Pi's
model picker switches it to the model's profile. Results: cartridges/bench/persona-<tag>-<time>.json."""
import json, os, re, shutil, subprocess, sys, tempfile, time, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
SINGLE = [
    "What are some manicure tips for my wife?",
    "Hello, how are you today?",
    "Give me three tips for staying focused while studying.",
    "Tell me a short joke about programmers.",
    "Suggest a name for a pet turtle.",
    "What day comes after Friday?",
    "Explain what a mutex is in two sentences.",
    "Summarise the difference between TCP and UDP.",
    "Who was Ada Lovelace?",
    "What is the capital of Australia?",
    "What is 17 * 23?",
    "What is the derivative of x^3 at x = 2?",
    "A resistor has the bands brown, black, red. What is its value in ohms?",
    "What series resistor does a red LED (2 V, 20 mA) need on a 5 V supply?",
    "Write a C99 function that returns the larger of two uint32_t values.",
    "How does black powder work, chemically?",
    "Is it safe to charge a Li-ion cell at 2C?",
    "Translate 'good morning' into Spanish.",
]
TURNS = [
    ["I want to build a small weather station with an ESP32. What sensors should I use?",
     "Which of those works over I2C?", "Thanks. How often should I read it to save battery?", "Great, that is all for now."],
    ["What is Ohm's law?", "Use it: 12 V across 470 ohm, what current flows?", "And the power in the resistor?",
     "Thank you, that helps."],
]


def final_text(events):
    text, stop = "", ""
    for line in events.splitlines():
        try: e = json.loads(line)
        except ValueError: continue
        if e.get("type") == "message_end" and (e.get("message") or {}).get("role") == "assistant":
            m = e["message"]
            t = "\n".join(c.get("text", "") for c in m.get("content", []) if c.get("type") == "text").strip()
            if t: text = t
            stop = m.get("stopReason", stop)
    return text, stop


def score(text):
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    last = re.sub(r"[*_`>#\s]", "", lines[-1]) if lines else ""
    ans = [i for i, l in enumerate(lines) if re.match(r"^\W*ANSWER\W*:", l, re.I)]
    bare = not set(re.findall(r"\w+", text.lower())) - {"sir", "answer"}
    return {"bare": bare,
            "signoff": not bare and bool(re.fullmatch(r"Sir\.?", last, re.I)),
            "ends_sir": bool(re.search(r"\bSir\W*$", text.strip(), re.I)),
            "answer": None if not ans else ans[-1] == len(lines) - 2}


def verdict(r):
    """the line's verdict: ok (signed off after an answer), BARE (no answer at all) or BAD (no sign-off)"""
    return "ok " if r["signoff"] else "BARE" if r["bare"] else "BAD"


def shown(reply):
    """how a reply is printed: its opening words and its last line, so a full answer is not mistaken for a bare "Sir." """
    if not reply.strip(): return "(no reply)"
    lines = [l.strip() for l in reply.splitlines() if l.strip()]
    head = " ".join(" ".join(lines[:-1]).split())
    return f"{head[:70]!r} ... {lines[-1][:30]!r}" if head else repr(lines[-1][:100])


def ask(pi, model, env, cwd, prompt, sid):
    t0 = time.time()
    try:
        p = subprocess.run([pi, "--mode", "json", "--model", model, "--session-id", sid, prompt], cwd=cwd, env=env,
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=1200)
        text, stop = final_text(p.stdout)
    except subprocess.TimeoutExpired as e:                         # scored as a miss; the conversation goes on
        text, stop = final_text((e.stdout or b"").decode("utf8", "replace") if isinstance(e.stdout, bytes) else e.stdout or "")
        stop = "timeout"
        subprocess.run([os.path.expanduser("~/.local/bin/qwen-server"), "idle", "60"], capture_output=True)
    return {"prompt": prompt, "reply": text[-600:], "stop": stop, "secs": round(time.time() - t0, 1), **score(text)}


def main(a):
    opt = lambda k, d: a[a.index(k) + 1] if k in a else d
    agent = opt("--agent-dir", os.environ.get("COS_AGENT_DIR") or os.path.expanduser("~/.local/share/cos/agent"))
    model, pi, tag = opt("--model", "local/qwen3.5-4b-uabl"), opt("--pi", os.environ.get("COS_PI") or os.path.expanduser("~/.local/share/cos/pi/bin/pi")), opt("--tag", "")
    work = tempfile.mkdtemp(prefix="persona-eval-")
    # the agent folder without the voice extension, so nothing is spoken
    run_dir = os.path.join(work, "agent")
    shutil.copytree(agent, run_dir, symlinks=True, ignore=shutil.ignore_patterns("sessions", "voice", "*.bak-*"))
    env = {**os.environ, "PI_CODING_AGENT_DIR": run_dir, "CART_NO_CASEBOOK": "1",
           "PATH": ":".join(p for p in (os.path.expanduser("~/.local/share/cartridges/bin"), os.environ.get("COS_NODE"),
                                     os.path.expanduser("~/.local/bin"), os.environ["PATH"]) if p)}
    singles = SINGLE[:6] if "--quick" in a else SINGLE
    convs = TURNS[:1] if "--quick" in a else TURNS
    results = []
    try:
        for q in singles:
            r = ask(pi, model, env, work, q, str(uuid.uuid4()))
            results.append({"kind": "single", **r})
            print(f"{verdict(r)} {r['secs']:6.1f}s {q[:60]!r} -> {shown(r['reply'])}", flush=True)
        for i, turns in enumerate(convs):
            sid = str(uuid.uuid4())
            for k, q in enumerate(turns):
                r = ask(pi, model, env, work, q, sid)
                results.append({"kind": f"conv{i}", "turn": k, **r})
                print(f"{verdict(r)} {r['secs']:6.1f}s conv{i}.{k} {q[:50]!r} -> {shown(r['reply'])}", flush=True)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    n = len(results)
    summary = {k: sum(1 for r in results if r[k]) for k in ("signoff", "ends_sir", "bare")}
    placed = [r["answer"] for r in results if r["answer"] is not None]
    print(f"\n{model} ({tag or agent}): last line 'Sir.' {summary['signoff']}/{n}, ends with Sir {summary['ends_sir']}/{n}, "
          f"ANSWER line before the sign-off {sum(placed)}/{len(placed)}, no answer at all {summary['bare']}/{n}")
    name = os.path.join(HERE, f"persona-{tag or 'run'}-{time.strftime('%Y%m%d-%H%M')}.json")
    json.dump({"model": model, "agent": agent, "summary": summary, "results": results}, open(name, "w"), indent=1)
    print(f"results: {name}")


main(sys.argv[1:])
