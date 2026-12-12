#!/usr/bin/env python3
"""Benchmark speculative-decoding configs for Qwen3.5-4B on this GPU. Starts a private llama-server per
config on port 9940 (stop qwen-server first), sends 3 fixed prompts with ignore_eos so every run generates
exactly N tokens, and records tok/s and draft acceptance. Usage: bench_spec.py [config-name ...]"""
import json, os, re, subprocess, sys, time, urllib.request


def _env(key):
    """a value from the installer's env file (~/.config/cos/env)"""
    try:
        for line in open(os.path.expanduser("~/.config/cos/env")):
            m = re.match(rf'^{key}="?([^"]*)"?$', line.strip())
            if m: return m[1]
    except OSError:
        pass
    return ""


L = os.environ.get("LLAMA_DIR") or _env("LLAMA_DIR")
DEVICE = os.environ.get("LLAMA_DEVICE") or _env("LLAMA_DEVICE")
M = os.path.expanduser("~/.local/share/llm-models")
BASE = f"{M}/Qwen3.5-4B-UD-Q4_K_XL.gguf"
MTP = f"{M}/qwen3.5-4b-mtp/Qwen3.5-4B-UD-Q4_K_XL.gguf"
COMMON = ["-ngl", "999", "-c", "24576", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0", "--no-mmproj", "--jinja",
          "--chat-template-kwargs", '{"preserve_thinking":true}', "-np", "1", "--host", "127.0.0.1", "--port", "9940"]
MTP_IQ4 = f"{M}/qwen3.5-4b-mtp/Qwen3.5-4B-IQ4_XS.gguf"
MTP_Q4KM = f"{M}/qwen3.5-4b-mtp/Qwen3.5-4B-Q4_K_M.gguf"
CONFIGS = {
    "baseline":      (BASE, []),
    "mtp-gguf-nospec": (MTP, []),
    "mtp-n2":        (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "2"]),
    "mtp-n3":        (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "3"]),
    "mtp-n4":        (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "4"]),
    "mtp-n6":        (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "6"]),
    "ngram-mod":     (BASE, ["--spec-type", "ngram-mod"]),
    "mtp-n3+ngram":  (MTP, ["--spec-type", "draft-mtp,ngram-mod", "--spec-draft-n-max", "3"]),
    "mtp-n3-q8draft": (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "--spec-draft-n-ubatch", "128"]),
    "mtp-n2-q8draft": (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "2", "-ctkd", "q8_0", "-ctvd", "q8_0", "--spec-draft-n-ubatch", "128"]),
    "mtp-n3-16k":    (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "-c", "16384"]),
    "mtp-n3-20k":    (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "-c", "20480"]),
    "mtp-n3-24k-ub256": (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "-ub", "256", "--spec-draft-n-ubatch", "64"]),
    "mtp-n3-20k-ub256": (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "-c", "20480", "-ub", "256", "--spec-draft-n-ubatch", "64"]),
    "mtp-n3-18k":    (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "-c", "18432"]),
    "mtp-n4-16k":    (MTP, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "4", "-ctkd", "q8_0", "-ctvd", "q8_0", "-c", "16384"]),
    "mtp-n3+ngram-16k": (MTP, ["--spec-type", "draft-mtp,ngram-mod", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "-c", "16384"]),
    "iq4xs-mtp-24k+ngram": (MTP_IQ4, ["--spec-type", "draft-mtp,ngram-mod", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0"]),
    "q4km-mtp-24k+ngram":  (MTP_Q4KM, ["--spec-type", "draft-mtp,ngram-mod", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0"]),
    "iq4xs-mtp-20k+ngram": (MTP_IQ4, ["--spec-type", "draft-mtp,ngram-mod", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "-c", "20480"]),
    "mtp-n3+ngram-q8draft": (MTP, ["--spec-type", "draft-mtp,ngram-mod", "--spec-draft-n-max", "3", "-ctkd", "q8_0", "-ctvd", "q8_0", "--spec-draft-n-ubatch", "128"]),
}
SRC = open(os.path.expanduser("~/.local/share/cartridges/bin/_mcheck.py")).read()[:2400]
PROMPTS = {
    "code": ("Write a C99 function `bool parse_u32(const char *s, uint32_t *out)` that parses an unsigned decimal "
             "integer with overflow checking, plus a small test main(). Code only.", 640, False),
    "edit": ("Rewrite this Python file exactly as it is, but rename the function `eq_expr` to `exprs_equal` "
             "everywhere. Output the whole file.\n\n```python\n" + SRC + "\n```", 640, False),
    "math": ("Find all real x with x^4 - 5x^2 + 4 = 0 and prove there are no others.", 640, True),
}

def post(path, body, timeout=600):
    req = urllib.request.Request(f"http://127.0.0.1:9940{path}", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=timeout))

def wait_ready(p, t=120):
    t0 = time.time()
    while time.time() - t0 < t:
        if p.poll() is not None: return False
        try:
            if json.load(urllib.request.urlopen("http://127.0.0.1:9940/health", timeout=2)).get("status") == "ok": return True
        except Exception: pass
        time.sleep(1)
    return False

def vram():
    try: return int(subprocess.check_output(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"]).split()[0])
    except Exception: return -1

M9 = f"{M}/qwen3.5-9b-mtp/Qwen3.5-9B-IQ4_XS.gguf"
COMMON9 = ["-c", "8192", "-t", "4", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0", "--no-mmproj", "--jinja",
           "--chat-template-kwargs", '{"preserve_thinking":true}', "-np", "1", "--host", "127.0.0.1", "--port", "9940"]
for ngl in (14, 18, 22, 26):
    CONFIGS[f"9b-ngl{ngl}"] = (M9, ["-ngl", str(ngl)], COMMON9)
    CONFIGS[f"9b-ngl{ngl}-mtp"] = (M9, ["-ngl", str(ngl), "--spec-type", "draft-mtp", "--spec-draft-n-max", "3",
                                        "-ctkd", "q8_0", "-ctvd", "q8_0"], COMMON9)

def run(name):
    cfg = CONFIGS[name]
    model, extra = cfg[0], cfg[1]
    common = cfg[2] if len(cfg) > 2 else COMMON
    log = open(f"/tmp/bench-{os.getpid()}-{name}.log", "w")
    p = subprocess.Popen([f"{L}/llama-server", "-m", model, *common, *extra, *(["--device", DEVICE] if DEVICE else [])], stdout=log, stderr=subprocess.STDOUT,
                         env={**os.environ, "LD_LIBRARY_PATH": L})
    res = {"config": name}
    try:
        if not wait_ready(p):
            res["error"] = "server failed to start (see " + log.name + ")"; return res
        res["vram_mib"] = vram()
        post("/v1/chat/completions", {"messages": [{"role": "user", "content": "hi"}], "max_tokens": 8})  # warm-up
        only = set(filter(None, os.environ.get("BENCH_PROMPTS", "").split(",")))
        for pname, (prompt, n, think) in PROMPTS.items():
          if only and pname not in only: continue
          n = int(os.environ.get("BENCH_TOKENS", n))
          try:
            r = post("/v1/chat/completions", {"messages": [{"role": "user", "content": prompt}], "max_tokens": n,
                     "ignore_eos": True, "temperature": 0.6, "top_p": 0.95, "top_k": 20, "seed": 7,
                     "chat_template_kwargs": {"enable_thinking": think}})
            t = r.get("timings", {})
            acc = (t.get("draft_n_accepted", 0) / t["draft_n"]) if t.get("draft_n") else None
            res[pname] = {"tok_s": round(t.get("predicted_per_second", 0), 1), "n": t.get("predicted_n"),
                          "accept": None if acc is None else round(acc, 2)}
          except Exception as e:
            res[pname] = {"error": f"{type(e).__name__} (server crashed? see {log.name})"}; break
    finally:
        p.terminate()
        try: p.wait(15)
        except Exception: p.kill()
    return res

if __name__ == "__main__":
    names = sys.argv[1:] or list(CONFIGS)
    out = []
    for n in names:
        r = run(n); out.append(r); print(json.dumps(r), flush=True)
    json.dump(out, open(os.path.expanduser(f"~/.local/share/cartridges/bench/spec-{time.strftime('%Y%m%d-%H%M')}.json"), "w"), indent=1)
