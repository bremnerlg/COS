#!/usr/bin/env python3
"""Report how much of each request the model server read again instead of taking from its cache.

Reads the llama-server log (default ~/.local/state/qwen-server/server.log) and, when present, the request log the
cartridges extension writes (~/.local/state/cos/requests.jsonl). For every task it takes:
  read      prompt tokens processed by this request ("prompt eval time ... / N tokens")
  reused    prompt tokens taken from the cache (the context after the reply, minus the reply, minus read)
  gen       generated tokens; draft acceptance when speculative decoding ran
A re-read is a request that processed at least --min tokens (default 2000) although an earlier request had left at
least that much context in the slot. Totals are also priced at CPU speeds (--cpu-pp, --cpu-tg; defaults measured
with llama-bench on an i5-10300H, 4 threads, Qwen3.5-4B Q4_K_M), so a run on a GPU shows what it costs on a CPU.
From the request log: requests per purpose and per mode, and how often the head (tools + system message) changed
within a session, which forces the model to read everything again.
Usage: cache_report.py [--log FILE] [--requests FILE] [--min N] [--cpu-pp TOK_S] [--cpu-tg TOK_S] [--json]"""
import json, os, re, sys
from collections import Counter

TASK = re.compile(r"\| task (\d+) \|")
PROMPT = re.compile(r"prompt eval time =\s*([\d.]+) ms /\s*(\d+) tokens")
EVAL = re.compile(r"^\S+ I slot print_timing:.*\|\s+eval time =\s*([\d.]+) ms /\s*(\d+) tokens")
RELEASE = re.compile(r"stop processing: n_tokens = (\d+)")
DRAFT = re.compile(r"draft acceptance = [\d.]+ \(\s*(\d+) accepted /\s*(\d+) generated\)")
CKPT_SAVE = re.compile(r"save_slot_ch:.*appended (\d+) context checkpoint")
CKPT_ERASE = "erasing old context checkpoint"


def parse_log(path):
    """tasks in log order: dict(task, read, read_ms, gen, gen_ms, ctx, acc, drafted, before)"""
    tasks, cur, last_ctx, erased = [], {}, 0, 0
    for line in open(path, errors="replace"):
        if CKPT_ERASE in line:
            erased += 1
        m = TASK.search(line)
        if not m:
            continue
        tid = int(m.group(1))
        if "launch_slot_" in line:
            cur[tid] = {"task": tid, "read": 0, "read_ms": 0.0, "gen": 0, "gen_ms": 0.0, "ctx": 0, "acc": 0,
                        "drafted": 0, "before": last_ctx}
            continue
        t = cur.get(tid)
        if t is None:
            continue
        if (p := PROMPT.search(line)):
            t["read_ms"], t["read"] = float(p.group(1)), int(p.group(2))
        elif (e := EVAL.search(line)):
            t["gen_ms"], t["gen"] = float(e.group(1)), int(e.group(2))
        elif (d := DRAFT.search(line)):
            t["acc"], t["drafted"] = int(d.group(1)), int(d.group(2))
        elif (r := RELEASE.search(line)):
            t["ctx"] = int(r.group(1))
            last_ctx = t["ctx"]
            tasks.append(cur.pop(tid))
    return tasks, erased


def summarize(tasks, min_reread, cpu_pp, cpu_tg):
    read = sum(t["read"] for t in tasks)
    reused = sum(max(0, t["ctx"] - t["gen"] - t["read"]) for t in tasks)
    gen = sum(t["gen"] for t in tasks)
    rereads = [t for t in tasks if t["read"] >= min_reread and t["before"] >= min_reread]
    rr_tokens = sum(t["read"] for t in rereads)
    acc, drafted = sum(t["acc"] for t in tasks), sum(t["drafted"] for t in tasks)
    return {
        "requests": len(tasks), "read_tokens": read, "reused_tokens": reused, "generated_tokens": gen,
        "read_s": round(sum(t["read_ms"] for t in tasks) / 1000, 1),
        "gen_s": round(sum(t["gen_ms"] for t in tasks) / 1000, 1),
        "reuse_share": round(reused / max(read + reused, 1), 3),
        "rereads": len(rereads), "reread_tokens": rr_tokens,
        "reread_s": round(sum(t["read_ms"] for t in rereads) / 1000, 1),
        "draft_acceptance": round(acc / drafted, 3) if drafted else None,
        "cpu_read_min": round(read / cpu_pp / 60, 1), "cpu_reread_min": round(rr_tokens / cpu_pp / 60, 1),
        "cpu_gen_min": round(gen / cpu_tg / 60, 1),
        "worst": sorted(rereads, key=lambda t: -t["read"])[:5],
    }


def requests_summary(path):
    """purposes, modes and head changes within a session from the extension's request log"""
    if not path or not os.path.exists(path):
        return None
    purposes, modes, head_changes, last = Counter(), Counter(), 0, {}
    for line in open(path, errors="replace"):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        purposes[r.get("purpose", "?")] += 1
        modes[r.get("mode", "?")] += 1
        sid, head = r.get("session", ""), r.get("head", "")
        if sid in last and last[sid] != head:
            head_changes += 1
        last[sid] = head
    return {"purposes": dict(purposes), "modes": dict(modes), "head_changes": head_changes}


def main(argv):
    def opt(name, default):
        return argv[argv.index(name) + 1] if name in argv else default
    log = opt("--log", os.path.expanduser("~/.local/state/qwen-server/server.log"))
    req = opt("--requests", os.path.expanduser("~/.local/state/cos/requests.jsonl"))
    tasks, erased = parse_log(log)
    s = summarize(tasks, int(opt("--min", 2000)), float(opt("--cpu-pp", 48.5)), float(opt("--cpu-tg", 9.2)))
    s["checkpoints_erased"] = erased
    s["request_log"] = requests_summary(req)
    if "--json" in argv:
        print(json.dumps(s, indent=1))
        return 0
    print(f"requests {s['requests']}: read {s['read_tokens']} tokens in {s['read_s']} s, reused {s['reused_tokens']} "
          f"({s['reuse_share']:.0%} of prompt tokens), generated {s['generated_tokens']} in {s['gen_s']} s")
    print(f"re-reads (>= {opt('--min', 2000)} tokens with a warm slot): {s['rereads']}, {s['reread_tokens']} tokens, "
          f"{s['reread_s']} s; checkpoints erased {erased}")
    if s["draft_acceptance"] is not None:
        print(f"draft acceptance {s['draft_acceptance']:.1%}")
    print(f"same work on the CPU: read {s['cpu_read_min']} min (re-reads {s['cpu_reread_min']} min), "
          f"generate {s['cpu_gen_min']} min")
    for t in s["worst"]:
        print(f"  task {t['task']}: read {t['read']} of {t['ctx'] - t['gen']} tokens, slot held {t['before']}, "
              f"{t['read_ms'] / 1000:.1f} s")
    if s["request_log"]:
        r = s["request_log"]
        print(f"request log: purposes {r['purposes']}, modes {r['modes']}, head changes within a session "
              f"{r['head_changes']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
