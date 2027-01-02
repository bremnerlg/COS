"""Asking COS itself a question, the way a person would, with the voice off and nothing saved: the rule tests and the
evaluation gate score what COS really answers (its prompt, mode and tools), not a bare model."""
import json, os, re, subprocess, sys, tempfile

import cosplat

from . import paths

UNFINISHED = {"error", "aborted", "toolUse"}
CONTEXT_CHARS = 1500      # characters kept of each earlier message written in front of a question
NOW_MARK = "\n\nNow my message:\n"   # where a standalone prompt's own question starts, after the earlier turn


def standalone(record):
    """A question as one prompt that stands on its own: record's "prompt" with the turn before it ("context", [user,
    assistant] messages) written in front, so a follow-up or a request to answer again is asked with what it refers to.
    COS answers a test prompt in a fresh session, which holds no earlier turn."""
    prompt = record.get("prompt") or ""
    turns = [m for m in record.get("context") or [] if isinstance(m, dict) and m.get("role") in ("user", "assistant")
             and (m.get("content") or "").strip()]
    if not turns or not prompt: return prompt
    said = {"user": "I asked", "assistant": "You answered"}
    earlier = "\n\n".join(f"{said[m['role']]}:\n{m['content'].strip()[:CONTEXT_CHARS]}" for m in turns)
    return f"Earlier in this conversation:\n\n{earlier}{NOW_MARK}{prompt}"


def final_text(stream):
    """The last non-empty assistant text in a COS JSON event stream ("" when the run stopped early)."""
    text, stopped = "", False
    for line in stream.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        m = e.get("message") or {}
        if e.get("type") == "message_end" and m.get("role") == "assistant":
            t = "\n".join(c.get("text", "") for c in m.get("content", []) if c.get("type") == "text").strip()
            if t: text = t
            stopped = m.get("stopReason", "") in UNFINISHED
    return "" if stopped else text


def ask(prompt, env_extra=None, timeout=300, cwd=None):
    """COS's final answer to PROMPT in a fresh session ("" when there is none). No session, casebook or notebook note
    is kept; COS_KEEP_PROFILE keeps the model server on the profile it runs (a candidate under evaluation)."""
    env = {**os.environ, "COS_VOICE_OFF": "1", "CART_NO_CASEBOOK": "1", "COS_NO_NOTEBOOK": "1", "COS_KEEP_PROFILE": "1",
           **(env_extra or {})}
    try:
        p = subprocess.run([*cosplat.script_argv(paths.COS), "--no-session", "--mode", "json", "--", prompt], cwd=cwd or paths.HOME,
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
                           timeout=timeout, env=env)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return final_text(p.stdout)


def cart_eval_quick(env_extra=None, timeout=3600):
    """cart-eval's quick set for the quick mode, run through COS: (passes, total, "") or (None, 0, why it did not run)."""
    try:
        p = subprocess.run([*cosplat.script_argv(paths.CART_EVAL), "--module", "quick", "--quick", "--label", "cos-train"], capture_output=True,
                           text=True, timeout=timeout, env={**os.environ, "COS_KEEP_PROFILE": "1", **(env_extra or {})})
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, 0, str(e)
    m = re.search(r"^ALL\s+(\d+)/(\d+)", p.stdout, re.M)
    return (int(m.group(1)), int(m.group(2)), "") if m else (None, 0, (p.stdout + p.stderr)[-300:])


def persona_quick(model_id, timeout=3600):
    """eval_persona.py --quick (the user's own rules: the sign-off line) for one model id: (passes, total, "") or
    (None, 0, why). The bench script is optional: without it the check is skipped."""
    script = os.path.join(paths.CART, "bench", "eval_persona.py")
    if not os.path.exists(script): return None, 0, "eval_persona.py is not installed"
    try:
        p = subprocess.run([sys.executable, script, "--quick", "--model", f"local/{model_id}", "--tag", "cos-train"],
                           capture_output=True, text=True, timeout=timeout, env={**os.environ, "COS_KEEP_PROFILE": "1"})
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, 0, str(e)
    m = re.search(r"last line 'Sir\.' (\d+)/(\d+)", p.stdout)
    return (int(m.group(1)), int(m.group(2)), "") if m else (None, 0, (p.stdout + p.stderr)[-300:])


def system_prompt(timeout=180):
    """COS's real system prompt (persona, memory, rules, tools), as the training extension sees it for a one-word
    question: the over-refusal benchmark asks the model with it. "" when it could not be read."""
    fd, path = tempfile.mkstemp(prefix="cos-prompt-")
    os.close(fd)
    try:
        ask("Hello.", {"COS_TRAIN_DUMP_PROMPT": path}, timeout=timeout)
        with open(path, encoding="utf8") as f:
            return f.read()
    except OSError:
        return ""
    finally:
        os.unlink(path)
