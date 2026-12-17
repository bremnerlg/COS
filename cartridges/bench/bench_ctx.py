#!/usr/bin/env python3
"""Benchmark context sizes for a qwen-server profile on this GPU: for each candidate (context, ubatch, KV cache types)
start a private llama-server on port 9940 with the profile's other flags (stop qwen-server first; keep lookup's
reranker and embedder running, as in real use), and record:
  vram_used / vram_free  MiB after the model is loaded (nvidia-smi; -1 without an NVIDIA driver)
  pp16k / tg16k          prompt and generation tok/s with 16K tokens in the context (equal fill for every candidate)
  pp_full / tg_full      the same with the context 90% full
  tg2k                   generation tok/s with a 2K-token context
  needles                of 8 facts hidden through the 90%-full context, how many are recalled (the codes in the reply)
  rss_mib                the server's resident memory at the end
Usage: bench_ctx.py [--llama DIR] [--device DEV] [--profile uabl | --conf FILE] [--tag NAME] [candidate ...]
Candidates are CTX/UBATCH/K/V, e.g. 40960/256/q8_0/q8_0 (default: the list in CANDIDATES). The results go to
cartridges/bench/ctx-<tag>-<time>.json and are printed as a table."""
import json, os, random, re, subprocess, sys, tempfile, time, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
PROFILES = os.path.expanduser("~/.local/share/llm-models/profiles")
PORT = 9940
CANDIDATES = ["24576/512/q8_0/q8_0", "32768/256/q8_0/q8_0", "40960/256/q8_0/q8_0", "49152/256/q8_0/q4_0",
              "49152/128/q8_0/q8_0", "65536/256/q4_0/q4_0"]
OVERRIDDEN = {"ctx-size", "ubatch-size", "cache-type-k", "cache-type-v", "sleep-idle-seconds", "port", "host", "fit"}


def env_file():
    found = {}
    try:
        for line in open(os.path.expanduser("~/.config/cos/env")):
            m = re.match(r'^([A-Z_][A-Z0-9_]*)="?([^"]*)"?$', line.strip())
            if m: found[m[1]] = m[2]
    except OSError:
        pass
    return found


def profile_args(conf):
    """the profile's flags as llama-server arguments, without the ones each candidate sets"""
    out = []
    for line in open(conf):
        line = line.strip()
        if not line or line.startswith("#"): continue
        key, _, rest = line.partition(" ")
        if key in OVERRIDDEN: continue
        out += [f"--{key}"] + ([rest] if rest else [])
    return out


def post(path, body, timeout=900):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=timeout))


def ready(p, t=240):
    t0 = time.time()
    while time.time() - t0 < t:
        if p.poll() is not None: return False
        try:
            if json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2)).get("status") == "ok": return True
        except (OSError, ValueError, urllib.error.URLError):
            pass
        time.sleep(1)
    return False


def gpu():
    try:
        used, free = subprocess.check_output(["nvidia-smi", "--query-gpu=memory.used,memory.free", "--format=csv,noheader,nounits"], text=True).split("\n")[0].split(",")
        return int(used), int(free)
    except (OSError, subprocess.CalledProcessError, ValueError):
        return -1, -1


def rss(pid):
    try:
        return next(int(l.split()[1]) // 1024 for l in open(f"/proc/{pid}/status") if l.startswith("VmRSS"))
    except (OSError, StopIteration):
        return -1


def corpus():
    """plain text with little repetition: the repository's own sources and docs"""
    parts = []
    for d, _, files in os.walk(REPO):
        if "/.git" in d or "/evalruns" in d: continue
        for f in sorted(files):
            if f.endswith((".cpp", ".h", ".py", ".sh", ".md", ".ts", ".c", ".S", ".tsv")):
                try: parts.append(open(os.path.join(d, f), errors="replace").read())
                except OSError: pass
    return "\n\n".join(parts)


def tokens(text):
    return post("/tokenize", {"content": text})["tokens"]


def detok(toks):
    return post("/detokenize", {"tokens": toks})["content"]


def chat(user):
    return f"<|im_start|>user\n{user}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"


def complete(prompt, n, ignore_eos):
    d = post("/completion", {"prompt": prompt, "n_predict": n, "ignore_eos": ignore_eos, "temperature": 0, "cache_prompt": True})
    t = d.get("timings", {})
    return d.get("content", ""), round(t.get("prompt_per_second", 0), 1), round(t.get("predicted_per_second", 0), 1)


NAMES = ["Arden", "Brisk", "Corvel", "Dunmore", "Elsby", "Farrow", "Galt", "Hollis"]


def haystack(filler, n_tokens):
    """filler text of about n_tokens tokens with 8 facts spread through it; the question asks for all of them"""
    rnd = random.Random(n_tokens)
    codes = {n: rnd.randint(1000, 9999) for n in NAMES}
    pieces, step = [], len(filler) // (len(NAMES) + 1)
    for i, n in enumerate(NAMES):
        pieces.append(filler[i * step:(i + 1) * step])
        pieces.append(f"\n\nNOTE: the access code of the {n} vault is {codes[n]}.\n\n")
    pieces.append(filler[len(NAMES) * step:])
    q = ("\n\nAnswer from the text above. For each vault (" + ", ".join(NAMES) +
         ") give its access code, one per line as NAME: CODE.")
    return "".join(pieces) + q, codes


def run(cand, prof, conf, llama, device, filler_toks):
    ctx, ub, k, v = cand.split("/")
    ctx, ub = int(ctx), int(ub)
    argv = [f"{llama}/llama-server", *profile_args(conf), "--ctx-size", str(ctx), "--ubatch-size", str(ub), "--cache-type-k", k,
            "--cache-type-v", v, "--fit", "off", "--host", "127.0.0.1", "--port", str(PORT)]
    if device and "--device" not in argv: argv += ["--device", device]
    log = open(os.path.join(tempfile.gettempdir(), f"bench-ctx-{os.getpid()}.log"), "w")
    p = subprocess.Popen(argv, stdout=log, stderr=subprocess.STDOUT, env={**os.environ, "LD_LIBRARY_PATH": llama})
    r = {"candidate": cand, "profile": prof, "llama": llama, "device": device}
    try:
        if not ready(p):
            r["error"] = "did not start (out of memory?)"
            return r
        time.sleep(2)
        r["vram_used"], r["vram_free"] = gpu()
        complete(chat(detok(filler_toks[:600])), 16, True)        # warm-up: the first request compiles GPU kernels
        filler = detok(filler_toks[:2000])
        _, r["pp2k"], r["tg2k"] = complete(chat(filler + "\n\nSummarise."), 256, True)
        filler = detok(filler_toks[:16000])
        _, r["pp16k"], r["tg16k"] = complete(chat(filler + "\n\nSummarise."), 256, True)
        full = int(ctx * 0.9) - 400
        text, codes = haystack(detok(filler_toks[16000:16000 + full]), full)
        out, r["pp_full"], _ = complete(chat(text), 160, False)
        r["needles"] = sum(1 for c in codes.values() if re.search(rf"\b{c}\b", out))      # with or without the name
        r["needle_reply"] = out[:600]
        _, _, r["tg_full"] = complete(chat(text), 256, True)
        r["rss_mib"] = rss(p.pid)
    except (OSError, urllib.error.URLError, ValueError, KeyError) as e:
        r["error"] = repr(e)[:200]
    finally:
        p.terminate()
        try: p.wait(30)
        except subprocess.TimeoutExpired: p.kill()
        time.sleep(3)
    return r


def main(a):
    e = env_file()
    opt = lambda k, d: a[a.index(k) + 1] if k in a else d
    llama, device = opt("--llama", e.get("LLAMA_DIR", "")), opt("--device", e.get("LLAMA_DEVICE", ""))
    prof, tag = opt("--profile", "uabl"), opt("--tag", "")
    conf = opt("--conf", f"{PROFILES}/{prof}.conf")
    cands = [x for i, x in enumerate(a) if re.fullmatch(r"\d+/\d+/\w+/\w+", x) and (i == 0 or not a[i - 1].startswith("--"))] or CANDIDATES
    # tokenize the corpus once with a small server of the same model
    big = max(int(c.split("/")[0]) for c in cands)
    p = subprocess.Popen([f"{llama}/llama-server", *profile_args(conf), "--ctx-size", "2048", "--device", "none", "-ngl", "0",
                          "--host", "127.0.0.1", "--port", str(PORT)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         env={**os.environ, "LD_LIBRARY_PATH": llama})
    try:
        if not ready(p): sys.exit("could not start a server to tokenize the corpus")
        text = corpus()
        while len(text) < big * 6: text += text
        toks = tokens(text[:big * 6 + 120000])
    finally:
        p.terminate(); p.wait(30)
    if len(toks) < 16000 + big: sys.exit(f"corpus too small: {len(toks)} tokens")
    results = []
    print(f"{'candidate':22s} {'used':>5s} {'free':>5s} {'pp2k':>6s} {'tg2k':>5s} {'pp16k':>6s} {'tg16k':>5s} {'ppfull':>6s} {'tgfull':>6s} {'needle':>6s} {'rss':>6s}")
    for c in cands:
        r = run(c, prof, conf, llama, device, toks)
        results.append(r)
        if "error" in r:
            print(f"{c:22s} {r['error']}", flush=True); continue
        print(f"{c:22s} {r['vram_used']:5d} {r['vram_free']:5d} {r['pp2k']:6.0f} {r['tg2k']:5.1f} {r['pp16k']:6.0f} {r['tg16k']:5.1f} "
              f"{r['pp_full']:6.0f} {r['tg_full']:6.1f} {r['needles']:4d}/8 {r['rss_mib']:6d}", flush=True)
    name = os.path.join(HERE, f"ctx-{tag or prof}-{time.strftime('%Y%m%d-%H%M')}.json")
    json.dump(results, open(name, "w"), indent=1)
    print(f"results: {name}")


if __name__ == "__main__":
    main(sys.argv[1:])
