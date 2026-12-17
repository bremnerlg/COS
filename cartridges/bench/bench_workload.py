#!/usr/bin/env python3
"""Benchmark a model-server layout on a realistic COS workload: a long conversation turn, lookups in between, and the
next conversation turn. The server runs on the lookup cartridge's model port (9931) with the profile's flags, so stop
qwen-server first (qwen-server stop); the lookups start their own reranker and query embedder as in real use.

For each layout BACKEND:CTX:SLOTS (e.g. vulkan:57344:2 or cuda13:49152:3) it records:
  turn1_s, turn2_s         wall time of the two conversation turns
  turn2_reread             share of turn 2's prompt processed again instead of taken from the cache (0 = all reused)
  tg_tok_s                 single-stream generation speed in turn 2
  lookups                  seconds and result for each lookup; lookup_s is their total
  vram_min_free            the least free VRAM (MiB) seen during the workload; reranker_gpu: the reranker stayed on it
  rss_mib                  the model server's resident memory at the end
Usage: bench_workload.py [--profile uabl] [--conv TOKENS] [--tag NAME] LAYOUT...
Results go to cartridges/bench/workload-<tag>-<time>.json and are printed as a table."""
import json, os, subprocess, sys, threading, time

import bench_ctx as bc

HERE = os.path.dirname(os.path.abspath(__file__))
LOOKUP = os.path.join(bc.REPO, "cartridges", "lookup")
sys.path.insert(0, LOOKUP)
# lk reads LLAMA_DIR when imported: main() starts each layout's process with that layout's build in its environment
from lk import conf as lkconf  # noqa: E402

DEVICE_PREFIX = {"vulkan": "Vulkan", "cuda13": "CUDA"}   # how each build names its devices (Vulkan1, CUDA0)
DISCRETE_GPU = ("NVIDIA", "GeForce", "RTX", "Radeon", "Arc")
CONV_TOKENS = 30000
REPLY_TOKENS = 256
THINKING_TOKENS = 128
GPU_SAMPLE_S = 1.0
PROFILE_KEPT = {"ubatch-size", "cache-type-k", "cache-type-v"}
LAYOUT_FLAGS = {"--parallel", "--kv-unified", "--device"}
QUESTIONS = 2                                          # taken from each of wiki30 and traps


def profile_args(conf):
    """the profile's flags without the ones a layout sets (bench_ctx already drops the context and port flags)"""
    args, out = bc.profile_args(conf), []
    for line in open(conf):                                      # bench_ctx drops these too; a layout keeps the profile's values
        key, _, val = line.strip().partition(" ")
        if key in PROFILE_KEPT: out += [f"--{key}", val]
    for i, x in enumerate(args):
        if x in LAYOUT_FLAGS or (i and args[i - 1] in LAYOUT_FLAGS and not x.startswith("--")): continue
        out.append(x)
    return out


def llama_build(backend):
    """the installed llama.cpp build for a backend: the installer's LLAMA_DIR with its backend folder swapped"""
    current = bc.env_file()["LLAMA_DIR"]                       # .../llama.cpp-TAG/BACKEND/llama-TAG
    return os.path.join(os.path.dirname(os.path.dirname(current)), backend, os.path.basename(current))


def device_for(llama, backend):
    """the installer's device if this build names it, else the first discrete GPU the build lists, else its first device"""
    chosen, prefix = bc.env_file().get("LLAMA_DEVICE", ""), DEVICE_PREFIX[backend]
    if chosen.startswith(prefix): return chosen
    out = subprocess.run([f"{llama}/llama-server", "--list-devices"], capture_output=True, text=True,
                         env={**os.environ, "LD_LIBRARY_PATH": llama}).stdout
    listed = [l.strip() for l in out.splitlines() if l.strip().startswith(prefix)]      # "Vulkan1: NVIDIA GeForce ..."
    name = lambda l: l.split(":")[0]
    return next((name(l) for l in listed if any(g in l for g in DISCRETE_GPU)), name(listed[0]) if listed else "")


def layout_argv(layout, conf):
    backend, ctx, slots = layout.split(":")
    llama = llama_build(backend)
    device = device_for(llama, backend)
    argv = [f"{llama}/llama-server", *profile_args(conf), "--ctx-size", ctx, "--parallel", slots, "--fit", "off",
            "--host", "127.0.0.1", "--port", str(lkconf.LLM), "--slot-save-path", lkconf.SLOT_DIR]
    if int(slots) > 1: argv.append("--kv-unified")
    if device and "--device" not in argv: argv += ["--device", device]
    return argv, llama, device


def questions():
    out = []
    for f in ("wiki30.tsv", "traps.tsv"):
        rows = [l.split("\t")[0].strip() for l in open(os.path.join(LOOKUP, "eval", f), encoding="utf8") if l.strip()]
        out += rows[:QUESTIONS]
    return out


def turn(messages, slots):
    body = {"messages": messages, "max_tokens": REPLY_TOKENS, "temperature": 0, "cache_prompt": True,
            "thinking_budget_tokens": THINKING_TOKENS}
    if slots > 1: body["id_slot"] = lkconf.CONVERSATION_SLOT
    t = time.time()
    d = bc.post("/v1/chat/completions", body)
    tm = d.get("timings", {})
    reply = d["choices"][0]["message"].get("content") or ""
    reused, done = tm.get("cache_n", 0), tm.get("prompt_n", 0)
    return {"s": round(time.time() - t, 2), "reread": round(done / max(1, done + reused), 3), "prompt_n": done,
            "tg": round(tm.get("predicted_per_second", 0), 1)}, reply


def one(layout, conf, conv_tokens):
    """The workload against one layout; runs in its own process so the lookup helpers use this layout's backend."""
    argv, llama, device = layout_argv(layout, conf)
    slots = int(layout.split(":")[2])
    from lk import engine, svc
    svc.stop_all()                                             # helpers restart on this layout's backend
    bc.PORT = lkconf.LLM
    os.makedirs(lkconf.SLOT_DIR, mode=0o700, exist_ok=True)
    log = open(os.path.join(HERE, f".workload-{os.getpid()}.log"), "w")
    p = subprocess.Popen(argv, stdout=log, stderr=subprocess.STDOUT, env={**os.environ, "LD_LIBRARY_PATH": llama})
    r = {"layout": layout}
    free_samples, stop = [], threading.Event()

    def watch():
        while not stop.is_set():
            free = bc.gpu()[1]
            if free >= 0: free_samples.append(free)
            stop.wait(GPU_SAMPLE_S)
    try:
        if not bc.ready(p):
            r["error"] = "did not start (out of memory?)"; return r
        threading.Thread(target=watch, daemon=True).start()
        text = bc.detok(bc.tokens(bc.corpus())[:conv_tokens])
        msgs = [{"role": "system", "content": "You are a careful assistant. Earlier material from this session follows."},
                {"role": "user", "content": text + "\n\nSummarise the first file in two sentences."}]
        t1, reply = turn(msgs, slots)
        r["turn1_s"] = t1["s"]
        r["lookups"] = []
        for q in questions():
            t = time.time()
            with svc.conversation_parked(): a = engine.ask(q)        # as "lookup ask" runs it
            r["lookups"].append({"q": q, "tier": a["tier"], "s": round(time.time() - t, 1),
                                 "spent": a["trace"].get("spent"), "stages": a["trace"].get("stages")})
        r["lookup_s"] = round(sum(x["s"] for x in r["lookups"]), 1)
        r["reranker_gpu"] = bool(svc.RR.get("gpu"))
        msgs += [{"role": "assistant", "content": reply}, {"role": "user", "content": "Now name the second file and what it does."}]
        t2, _ = turn(msgs, slots)
        r.update(turn2_s=t2["s"], turn2_reread=t2["reread"], tg_tok_s=t2["tg"], rss_mib=bc.rss(p.pid))
        r["vram_min_free"] = min(free_samples, default=-1)
    except Exception as e:                                     # noqa: BLE001 - recorded with the layout
        r["error"] = repr(e)[:300]
    finally:
        stop.set()
        svc.stop_all()
        p.terminate()
        try: p.wait(30)
        except subprocess.TimeoutExpired: p.kill()
        log.close(); os.remove(log.name)
        time.sleep(3)
    return r


def main(a):
    opt = lambda k, d: a[a.index(k) + 1] if k in a else d
    if "--one" in a:
        print(json.dumps(one(opt("--one", ""), opt("--conf", ""), int(opt("--conv", CONV_TOKENS))))); return
    prof, tag = opt("--profile", "uabl"), opt("--tag", "")
    conf = f"{bc.PROFILES}/{prof}.conf"
    layouts = [x for x in a if x.count(":") == 2]
    if not layouts: sys.exit(__doc__)
    if bc.gpu()[0] >= 0 and subprocess.run(["pgrep", "-f", f"--port {lkconf.LLM}"], capture_output=True).returncode == 0:
        sys.exit(f"something already listens on port {lkconf.LLM}: run qwen-server stop first")
    results = []
    print(f"{'layout':20s} {'turn1':>6s} {'lookups':>8s} {'turn2':>6s} {'reread':>6s} {'tg':>5s} {'vram':>5s} {'rr-gpu':>6s} {'rss':>6s}")
    for lay in layouts:
        _, llama, device = layout_argv(lay, conf)
        env = {**os.environ, "LLAMA_DIR": llama, **({"LLAMA_DEVICE": device} if device else {})}
        out = subprocess.run([sys.executable, __file__, "--one", lay, "--conf", conf, "--conv", opt("--conv", str(CONV_TOKENS))],
                             capture_output=True, text=True, cwd=HERE, env=env)
        try: r = json.loads(out.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError): r = {"layout": lay, "error": (out.stderr or out.stdout)[-300:]}
        results.append(r)
        if "error" in r: print(f"{lay:20s} {r['error']}", flush=True); continue
        print(f"{lay:20s} {r['turn1_s']:6.1f} {r['lookup_s']:8.1f} {r['turn2_s']:6.1f} {r['turn2_reread']:6.2f} {r['tg_tok_s']:5.1f} "
              f"{r['vram_min_free']:5d} {str(r['reranker_gpu']):>6s} {r['rss_mib']:6d}", flush=True)
    name = os.path.join(HERE, f"workload-{tag or prof}-{time.strftime('%Y%m%d-%H%M')}.json")
    json.dump(results, open(name, "w"), indent=1)
    print(f"results: {name}")


if __name__ == "__main__":
    main(sys.argv[1:])
