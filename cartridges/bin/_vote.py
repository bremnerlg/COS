"""vote: solve a problem N times independently with the local model and report the majority answer.

  vote [--kind math|number|choice] [--n 4] [--server URL] "full problem statement"

math   : half of the samples reason step by step (chain of thought), half write a SymPy program that prints
         the answer (program of thought, executed in the sandbox); answers are grouped by symbolic equality.
number : chain of thought only; answers grouped by relative tolerance 1e-6.
choice : chain of thought; answers grouped by exact (case-insensitive) text.
Prints every candidate, the majority answer and the agreement (e.g. 3/4). Runs samples one at a time with
a per-sample timeout and an overall time budget (VOTE_SAMPLE_TIMEOUT, VOTE_BUDGET seconds).
"""
import json, os, re, subprocess, sys, tempfile, time, urllib.request

BIN = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(BIN), "lib"))
import cosplat  # noqa: E402

SERVER = os.environ.get("VOTE_SERVER", "http://127.0.0.1:9931")
MODEL = os.environ.get("VOTE_MODEL", "qwen3.5-4b")
SAMPLE_TIMEOUT = float(os.environ.get("VOTE_SAMPLE_TIMEOUT", "180"))
TOTAL_BUDGET = float(os.environ.get("VOTE_BUDGET", "300"))
KEY_FILE = os.path.join(os.path.expanduser("~"), ".config/cos/server.key")   # the model server's key (qwen-server)


def auth():
    """The model server's Authorization header, or none before qwen-server has made its key."""
    try:
        return {"Authorization": "Bearer " + open(KEY_FILE).read().strip()}
    except OSError:
        return {}

COT_SYS = ("You are a careful mathematician. Solve the problem step by step, double-check the arithmetic, "
           "and finish with a single final line exactly of the form: ANSWER: <final answer>. Give exact values "
           "(fractions, sqrt, pi, e) unless the problem asks for a decimal.")
POT_SYS = ("Solve the problem by writing ONE short Python 3 program that uses sympy (exact arithmetic) and prints "
           "only the final answer on the last line. Reply with the program in a single ```python code block and "
           "nothing else.")

def ask(system, user, temperature, max_tokens=2048, think=True, budget=1024, timeout=SAMPLE_TIMEOUT):
    body = {"model": MODEL, "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "temperature": temperature, "top_p": 0.95, "top_k": 20, "max_tokens": max_tokens,
            "chat_template_kwargs": {"enable_thinking": think}, "thinking_budget_tokens": budget,
            "cache_prompt": False}       # one-off samples: keep the server's prompt cache for the Pi conversation
    req = urllib.request.Request(f"{SERVER}/v1/chat/completions", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", **auth()})
    r = json.load(urllib.request.urlopen(req, timeout=timeout))
    return r["choices"][0]["message"].get("content") or ""

def answer_line(text):
    hits = re.findall(r"(?im)^\W*ANSWER\W*:\s*(.+?)\s*$", text)
    return re.sub(r"[*`$]|\\boxed\{|\}$", "", hits[-1]).strip() if hits else None

def run_program(text):
    m = re.search(r"```(?:python)?\s*\n(.*?)```", text, re.S)
    if not m: return None
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf8") as f:
        f.write(m.group(1)); path = f.name
    try:
        p = subprocess.run([*cosplat.script_argv(os.path.join(BIN, "pyrun")), path], capture_output=True, encoding="utf8", timeout=90)
    finally:
        os.unlink(path)
    lines = [l for l in p.stdout.strip().splitlines() if l.strip() and not l.startswith(("FAIL", "..."))]
    return lines[-1].strip() if p.returncode == 0 and lines else None

def same(kind, a, b):
    if kind == "choice": return a.strip().lower() == b.strip().lower()
    if kind == "number":
        try:
            x, y = float(re.findall(r"[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?", a)[0]), float(re.findall(r"[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?", b)[0])
            return abs(x - y) <= 1e-6 * max(1.0, abs(y))
        except Exception:
            return False
    try:
        # symbolic comparison can be slow on pathological expressions: run it with a time limit
        p = subprocess.run([sys.executable, "-I", "-X", "utf8", os.path.join(BIN, "_mcheck.py"), a, b], capture_output=True, encoding="utf8", timeout=15)
        out = p.stdout.strip()
        if out.startswith("EQUAL"): return True
        if out.startswith("NOT EQUAL"): return False
        if "could not parse" in out: return a.replace(" ", "") == b.replace(" ", "")
        return False
    except (OSError, subprocess.TimeoutExpired):
        return a.replace(" ", "") == b.replace(" ", "")

def main(argv):
    if not argv or argv[0] in ("-h", "--help"): print(__doc__); return 2
    opt = lambda k, d: argv[argv.index(k) + 1] if k in argv else d
    kind, n = opt("--kind", "math"), max(2, min(8, int(opt("--n", 4))))
    global SERVER; SERVER = opt("--server", SERVER)
    skip = {"--kind", "--n", "--server"}
    q = " ".join(x for i, x in enumerate(argv) if x not in skip and (i == 0 or argv[i - 1] not in skip))
    t0 = time.time()
    deadline = t0 + TOTAL_BUDGET
    cands = []
    print(f"vote ({kind}, {n} samples):", flush=True)
    for i in range(n):
        pot = kind == "math" and i % 2 == 1
        style = "program" if pot else "reasoning"
        remaining = deadline - time.time()
        if remaining < 5:
            print(f"  ... sample {i + 1}/{n} ({style}) skipped: time budget spent", flush=True)
            cands.append((style, None)); continue
        print(f"  ... sample {i + 1}/{n} ({style})", flush=True)
        try:
            # program-of-thought samples need little thinking: the program does the work
            text = ask(POT_SYS if pot else COT_SYS, q, 0.8 if i else 0.6, 2048, True, 512 if pot else 1024,
                       timeout=min(SAMPLE_TIMEOUT, remaining))
            a = run_program(text) if style == "program" else answer_line(text)
        except Exception as e:
            a = None
            print(f"      failed: {type(e).__name__}: {e}", flush=True)
        cands.append((style, a))
    groups = []                                     # [representative, [indices]]
    for i, (_, a) in enumerate(cands):
        if a is None: continue
        for g in groups:
            if same(kind, a, g[0]): g[1].append(i); break
        else:
            groups.append([a, [i]])
    print(f"vote ({kind}, {n} samples, {time.time() - t0:.0f} s):")
    for i, (style, a) in enumerate(cands):
        print(f"  #{i + 1} {style:9s}: {a if a is not None else '(no answer)'}")
    if not groups:
        print("RESULT: no usable answers; solve it yourself with pyrun and say the result is unverified."); return 1
    groups.sort(key=lambda g: -len(g[1]))
    best, idx = groups[0]; k = len(idx)
    verdict = "STRONG" if k * 4 >= 3 * n else ("WEAK" if k * 2 > n else "SPLIT")
    print(f"RESULT: majority answer {best!r} with {k}/{n} agreement ({verdict}).")
    if verdict != "STRONG":
        alts = "; ".join(f"{g[0]!r} x{len(g[1])}" for g in groups[1:3])
        print(f"Other answers: {alts}. Find the error before answering (check each step with pyrun).")
    return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
