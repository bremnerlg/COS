"""Evaluations.

  route   every line of eval/route.tsv against the apps installed here: false positives (an utterance that must not
          route, routed) and recall. A wrong reflex action is the worst failure, so the bar is zero false positives.
  live    the tasks in eval/live.jsonl on the real desktop, through the same path as the reflex (route, then run), N
          trials each. It puts things back: volume and brightness are restored, windows it opened are closed, and its
          reminder is cleared. Media tasks run only with no player open, the reminder only when none is pending.
          Browser searches leave their tab open. Results are saved under ~/.local/state/cos-desktop/evals/.
"""
import json, os, statistics, time

from . import actions, apps, conf, route, sh, verify

EVAL = os.path.join(conf.ROOT, "eval")
OUT = os.path.join(conf.HOME, ".local", "state", "cos-desktop", "evals")


def route_cases():
    with open(os.path.join(EVAL, "route.tsv"), encoding="utf8") as f: lines = f.read().splitlines()
    for line in lines:
        if line.startswith("#") or not line.strip(): continue
        text, verb, slots = (line.split("\t") + [""] * 3)[:3]
        yield text, verb, dict(kv.split("=", 1) for kv in slots.split(";") if kv)


def eval_route():
    fp, fn, wrong, ok, negatives, positives = [], [], [], 0, 0, 0
    for text, verb, slots in route_cases():
        got = route.route(text)
        if verb == "-":
            negatives += 1
            if got: fp.append((text, got))
            else: ok += 1
            continue
        positives += 1
        if not got: fn.append(text)
        elif got["verb"] != verb or any(str(got.get(k)) != v for k, v in slots.items()): wrong.append((text, got))
        else: ok += 1
    hit = positives - len(fn) - len(wrong)
    report = {"cases": negatives + positives, "negatives": negatives, "false_positives": len(fp), "positives": positives,
              "recall": round(hit / max(1, positives), 3), "wrong_command": len(wrong), "missed": len(fn),
              "fp": fp, "wrong": wrong, "missed_cases": fn}
    passed = not fp and not wrong and report["recall"] >= 0.9
    print(json.dumps(report, ensure_ascii=False, indent=1))
    return 0 if passed else 1


def close_windows(addresses):
    for a in addresses:
        sh.run([conf.HYPRCTL, "dispatch", f'hl.dsp.window.close({{ window = "address:{a}" }})'])


def restore(kind, saved):
    if kind == "volume" and saved.get("volume"):
        level, muted = saved["volume"]
        actions.run({"verb": "volume", "value": str(level)})
        actions.run({"verb": "volume", "value": "mute" if muted else "unmute"})
    elif kind == "brightness" and saved.get("brightness") is not None:
        actions.run({"verb": "brightness", "value": str(saved["brightness"])})
    elif kind == "reminders":
        sh.run([conf.OMARCHY, "reminder", "clear"])


def live_task(task):
    """One trial: {"id", "ok", "verified", "wall_s", "error", "note"}; skipped trials have "skipped"."""
    if task.get("when") == "no_player" and verify.media().get("hasPlayer"):
        return {"id": task["id"], "skipped": "a media player is open"}
    if task.get("when") == "no_reminders" and verify.reminders():
        return {"id": task["id"], "skipped": "reminders are pending (clearing them would remove yours)"}
    opened = []
    if task.get("needs_window_of"):
        app, _ = apps.resolve(task["needs_window_of"])
        if app and not actions.window_of(app):
            before = {c.get("address") for c in verify.clients()}
            actions.run({"verb": "open", "target": task["needs_window_of"]})
            opened = [c["address"] for c in verify.clients() if c.get("address") not in before]
    saved = {"volume": verify.volume(), "brightness": verify.brightness()}
    before = {c.get("address") for c in verify.clients()}
    t = time.monotonic()
    cmd = route.route(task["do"])
    if task.get("expect_route") is False:
        r = {"ok": cmd is None, "verified": cmd is None, "error": "" if cmd is None else f"routed to {cmd}"}
    elif cmd is None:
        r = {"ok": False, "verified": False, "error": "did not route"}
    else:
        r = actions.run(cmd)
    wall = time.monotonic() - t
    if "expect_error" in task:
        passed = not r["ok"] and task["expect_error"] in r["error"]
        r = {**r, "ok": passed, "verified": passed}
    if task.get("close_new_windows"): opened += [c["address"] for c in verify.clients() if c.get("address") not in before]
    restore(task.get("restore", ""), saved)
    close_windows(opened)
    unrestored = [k for k, now in (("volume", verify.volume()), ("brightness", verify.brightness())) if now != saved[k]]
    if unrestored: r = {**r, "ok": False, "error": f"not restored: {', '.join(unrestored)}"}
    return {"id": task["id"], "ok": bool(r["ok"]), "verified": bool(r["verified"]), "wall_s": round(wall, 2),
            "error": r.get("error", ""), "note": "left a browser tab open" if task.get("browser") else ""}


def eval_live(trials):
    why = sh.missing_desktop()
    if why:
        print(json.dumps({"ok": False, "error": f"live eval needs the desktop: {why}"})); return 1
    with open(os.path.join(EVAL, "live.jsonl"), encoding="utf8") as f: tasks = [json.loads(l) for l in f if l.strip()]
    rows = [live_task(task) for _ in range(trials) for task in tasks]
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, f"live-{time.strftime('%Y%m%d-%H%M%S')}.jsonl")
    with open(path, "w") as f:
        for r in rows: f.write(json.dumps(r, ensure_ascii=False) + "\n")
    summary = {}
    for r in rows:
        s = summary.setdefault(r["id"], {"passed": 0, "trials": 0, "skipped": 0, "wall_s": [], "errors": []})
        if "skipped" in r: s["skipped"] += 1; s["errors"].append(r["skipped"]); continue
        s["trials"] += 1; s["passed"] += r["ok"]; s["wall_s"].append(r["wall_s"])
        if r["error"]: s["errors"].append(r["error"])
    for s in summary.values():
        w = s.pop("wall_s")
        s["p50_s"] = round(statistics.median(w), 2) if w else None
        s["errors"] = sorted(set(s["errors"]))
    ran = [r for r in rows if "skipped" not in r]
    out = {"trials_each": trials, "passed": sum(r["ok"] for r in ran), "ran": len(ran), "skipped": len(rows) - len(ran),
           "p50_s": round(statistics.median([r["wall_s"] for r in ran]), 2) if ran else None, "tasks": summary, "saved": path}
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0 if ran and all(r["ok"] for r in ran) else 1


def main(a):
    if a[:1] == ["route"]: return eval_route()
    if a[:1] == ["live"]:
        trials = int(a[a.index("--trials") + 1]) if "--trials" in a and a.index("--trials") + 1 < len(a) else 1
        return eval_live(max(1, trials))
    print(json.dumps({"ok": False, "error": "eval route | eval live [--trials N]"})); return 2
