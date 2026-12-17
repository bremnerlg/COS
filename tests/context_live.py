#!/usr/bin/env python3
"""Live end-to-end check of the context budget on the real stack (Pi, the extensions, qwen-server, lookup): one long
session that mixes lookups with large file reads until Pi has compacted. Not part of tests/run.sh
(it needs the model and takes several minutes). COS's Pi runs on a copy of COS's Pi folder without the voice extension.
Checks, on the session file and the server:
  - no reply stops on the output limit with fewer than 1024 output tokens (the old "cut-off reply" failure)
  - no compaction follows the previous one without an answered turn in between (compaction thrash)
  - after a lookup, the next request reuses at least 80% of the conversation from the server's cache
  - the server's own memory stays under its cache-ram + 1 GiB, and at least 100 MiB of VRAM stay free (the
    server grows by ~230 MiB of buffers after loading)
Usage: tests/context_live.py [--model local/qwen3.5-4b-uabl] [--pi PI] [--keep DIR]   (DIR: where the session file is kept)"""
import glob, json, os, re, shutil, subprocess, sys, tempfile, time, uuid

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROMPTS = [
    "Who was Ada Lovelace?",
    f"Read lines 1-400 of {REPO}/cartridges/lookup/src/lookupd.cpp and summarise what that part does.",
    "When was the transistor invented, and by whom?",
    f"Read lines 400-800 of {REPO}/cartridges/lookup/src/lookupd.cpp and list the functions it defines.",
    "What is the capital of Australia?",
    f"Read lines 1-300 of {REPO}/lib/steps.sh and explain what step_files does.",
    "How tall is Mount Kilimanjaro?",
    f"Read lines 300-600 of {REPO}/lib/steps.sh and explain what pi_models writes.",
    "Who invented the telephone?",
    f"Read lines 1-400 of {REPO}/cartridges/lookup/src/text.h and summarise it.",
    "What is the boiling point of ethanol?",
    f"Read lines 1-300 of {REPO}/install.sh and explain the wizard's first questions.",
    "When did the Apollo 11 landing happen?",
    f"Read lines 1-300 of {REPO}/pi-agent/extensions/loop-guard.ts and explain the search guard.",
    "Who painted the Mona Lisa?",
    f"Read lines 300-600 of {REPO}/install.sh and explain how the answers are saved.",
    f"Read lines 600-900 of {REPO}/lib/steps.sh and list the steps it defines.",
    "What is the speed of sound in air?",
    f"Read lines 1-300 of {REPO}/pi-agent/extensions/voice/index.ts and explain the wake word.",
    f"Read lines 300-600 of {REPO}/pi-agent/extensions/voice/index.ts and explain the /voice menu.",
    "Who discovered penicillin?",
    f"Read lines 400-641 of {REPO}/cartridges/lookup/src/text.h and summarise it.",
    f"Read lines 1-250 of {REPO}/docs/VOICE.md and summarise it.",
    "What is the largest moon of Saturn?",
]


def server_pid():
    try: return int(open(os.path.expanduser("~/.local/state/qwen-server/pid")).read())
    except (OSError, ValueError): return 0


def rss_mib(pid):
    """the server's own memory (anonymous: caches and buffers), not the model file the kernel keeps mapped"""
    try: return next(int(l.split()[1]) // 1024 for l in open(f"/proc/{pid}/status") if l.startswith("RssAnon"))
    except (OSError, StopIteration): return -1


def cache_ram(profile):
    try:
        for line in open(os.path.expanduser(f"~/.local/share/llm-models/profiles/{profile}.conf")):
            if line.startswith("cache-ram "): return int(line.split()[1])
    except OSError:
        pass
    return 8192


def vram_free():
    try: return int(subprocess.check_output(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], text=True).split()[0])
    except (OSError, subprocess.CalledProcessError, ValueError, IndexError): return -1


def main(a):
    opt = lambda k, d: a[a.index(k) + 1] if k in a else d
    model, pi = opt("--model", "local/qwen3.5-4b-uabl"), opt("--pi", os.environ.get("COS_PI") or os.path.expanduser("~/.local/share/cos/pi/bin/pi"))
    work = tempfile.mkdtemp(prefix="context-live-")
    agent = os.path.join(work, "agent")
    shutil.copytree(os.environ.get("COS_AGENT_DIR") or os.path.expanduser("~/.local/share/cos/agent"), agent, symlinks=True, ignore=shutil.ignore_patterns("sessions", "voice", "*.bak-*"))
    env = {**os.environ, "PI_CODING_AGENT_DIR": agent, "CART_NO_CASEBOOK": "1",
           "PATH": ":".join(p for p in (os.path.expanduser("~/.local/share/cartridges/bin"), os.environ.get("COS_NODE"),
                                     os.path.expanduser("~/.local/lib/cos/bin"), os.environ.get("COS_BIN_DIR"),
                                     os.path.expanduser("~/.local/bin"), os.environ["PATH"]) if p)}
    sid, fails, peak_rss, min_free = str(uuid.uuid4()), [], 0, 1 << 30
    try:
        for i, q in enumerate(PROMPTS, 1):
            t0 = time.time()
            subprocess.run([pi, "--mode", "json", "--model", model, "--session-id", sid, q], cwd=work, env=env,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=900)
            peak_rss = max(peak_rss, rss_mib(server_pid())); f = vram_free(); min_free = min(min_free, f if f >= 0 else min_free)
            print(f"[{i}/{len(PROMPTS)}] {time.time() - t0:6.1f}s {q[:70]}", flush=True)
        files = glob.glob(os.path.join(agent, "sessions", "*", f"*{sid}*.jsonl"))
        if not files: sys.exit("no session file was written")
        entries = [json.loads(l) for l in open(files[0])]
        if "--keep" in a: os.makedirs(opt("--keep", "."), exist_ok=True); shutil.copy(files[0], opt("--keep", "."))
    finally:
        shutil.rmtree(work, ignore_errors=True)
    msgs = [e for e in entries if e.get("type") in ("message", "compaction")]
    compactions, since, after_lookup, answered = 0, 1, False, 0
    for e in msgs:
        if e["type"] == "compaction":
            compactions += 1
            if since == 0: fails.append(f"compaction at {e['timestamp']} right after another one")
            since = 0
            continue
        m = e["message"]
        if m.get("role") == "toolResult":
            after_lookup = m.get("toolName") == "lookup"
        if m.get("role") != "assistant": continue
        u = m.get("usage") or {}
        if m.get("stopReason") in ("stop", "toolUse"): since += 1
        if m.get("stopReason") == "stop": answered += 1
        if m.get("stopReason") == "length" and (u.get("output") or 0) < 1024:
            fails.append(f"cut-off reply ({u.get('output')} output tokens) at {e['timestamp']}")
        prompt = (u.get("input") or 0) + (u.get("cacheRead") or 0)
        if after_lookup and prompt and (u.get("cacheRead") or 0) < 0.8 * prompt:
            fails.append(f"after a lookup only {u.get('cacheRead')}/{prompt} prompt tokens came from the cache")
        after_lookup = False
    limit = cache_ram("uabl") + 1024
    if peak_rss > limit: fails.append(f"server memory {peak_rss} MiB > cache-ram + 1 GiB ({limit} MiB)")
    if 0 <= min_free < 100: fails.append(f"only {min_free} MiB VRAM free")
    if compactions < 1: fails.append("no compaction: the session never filled the window")
    print(f"\ncompactions {compactions}, answered turns {answered}, peak server memory {peak_rss} MiB, min free VRAM {min_free} MiB")
    for f in fails: print("FAIL", f)
    print("PASS" if not fails else f"{len(fails)} failure(s)")
    sys.exit(1 if fails else 0)


main(sys.argv[1:])
