"""/train: retrain an assistant's weights from the person's feedback, in one step that runs in the background.

The feedback the person saves as they go (/good, /better, /bad WHY) is compiled and trained into a LoRA adapter:

  1. compile    the model server runs the slot's profile; each /bad reason not fixed yet is answered again by that
                model, fixing the reason (fixes.py)
  2. dataset    the feedback becomes a dataset (dataset.py), with the model's own everyday answers replayed beside
                it (and, for the ablated assistants training on pairs, ablation-preserving pairs), so the adapter
                learns the preferences without forgetting how it answers everything else
  3. train      a local job: DPO when the pairs are enough, else SFT on the replies the person wants (jobs.py); the
                model server is stopped while it trains
  4. evaluate   the evaluation gate (evalgate.py): preferred on held-back conversations, no new refusals, no drift,
                no lost capability
  5. deploy     only when the evaluation passed: the adapter becomes the default assistant, named after its job
                ("COS (tuned: job-3)"); /training rollback undoes it. A failed evaluation leaves the assistant as it
                was and says why.

Each /train trains from the slot's own model on all of its feedback so far, so the newest adapter holds every
preference, and an earlier adapter is never trained further. Rules (/pref) are separate: they are added to the prompt,
not trained into the weights.

retrain.json records the newest /train: {"slot", "stage", "started", "pid" (the process running it), "finished"?,
"job"?, "dataset"?, "method"?, "deployed"?, "error"?, "reasons"?, "warnings"?}; summary() words it for the person. A
stage that is not done or failed whose process is gone was interrupted. One /train runs at a time (paths.RETRAIN_LOCK),
and it trains only while no other job does (paths.WORKER_LOCK).
"""
import json, os, sys

from . import dataset, deploy, evalgate, fixes, hints, jobs, paths, server, store

MIN_EXAMPLES = 8          # training rows needed before an adapter can learn anything but the few answers it saw
MIN_PAIRS = 6             # preference pairs needed before DPO is used instead of SFT
REPLAY_MAX = 20           # most everyday answers replayed beside the feedback
REPLAY_SHARE = 4          # one replayed answer for every 4 of the person's: as many (20 to 26) drowned their preference
ABLATED = ("abl", "uabl") # the assistants whose training also gets ablation-preserving pairs (with DPO)


def choose_method(examples, pairs):
    """DPO when there are MIN_PAIRS pairs and they are at least half the examples (the preference is mostly "this, not
    that"), else SFT on the replies the person wants."""
    return "dpo" if pairs >= MIN_PAIRS and 2 * pairs >= examples else "sft"


def counts(slot):
    """What SLOT's feedback trains on, by the dataset's own rules: {"examples", "pairs", "notes"}. examples and pairs
    are the rows dataset.records_from_feedback builds now, plus one of each for every /bad reason still to be fixed
    (notes, fixes.pending)."""
    sft, dpo, _ = dataset.records_from_feedback(slot)
    notes = len(fixes.pending(slot))
    return {"examples": len(sft) + notes, "pairs": len(dpo) + notes, "notes": notes}


def plan(slot=None):
    """What /train would do, before it starts: the slot (the one with the most feedback unless given; a tie goes to the
    profile the model server runs), the counts, the method and whether there is enough to train on.

    Returns:
        {"slot", "assistant", "examples", "pairs", "notes", "method", "enough", "need"}.
    """
    if slot is not None and slot not in paths.SLOTS:
        raise ValueError(f"unknown assistant {slot!r}: one of {', '.join(paths.SLOTS)}")
    by_slot = {s: counts(s) for s in ([slot] if slot else paths.SLOTS)}
    if slot is None:
        most = max(c["examples"] for c in by_slot.values())
        tied = [s for s, c in by_slot.items() if c["examples"] == most]
        live = server.running_profile() if len(tied) > 1 and server.healthy() else ""
        slot = live if live in tied else tied[0]
    c = by_slot[slot]
    return {"slot": slot, "assistant": paths.SLOTS[slot], **c, "method": choose_method(c["examples"], c["pairs"]),
            "enough": c["examples"] >= MIN_EXAMPLES, "need": MIN_EXAMPLES}


def state():
    """The newest /train's record (retrain.json), or {} before the first."""
    d = deploy.load_json(paths.RETRAIN, {})
    return d if isinstance(d, dict) else {}


def begin(slot, pid, stage):
    """Start a new retrain.json for SLOT's /train, run by process PID, at STAGE (not the last one's leftovers)."""
    os.makedirs(paths.STATE, mode=0o700, exist_ok=True)
    deploy.save_json(paths.RETRAIN, {"slot": slot, "stage": stage, "started": store.now(), "pid": int(pid)})


def record(**changes):
    """Update retrain.json with changes (never half written) and return the record."""
    d = {**state(), **changes}
    deploy.save_json(paths.RETRAIN, d)
    return d


def alive(d):
    """True while the process that runs the /train recorded in D is still running."""
    pid = d.get("pid")
    if not isinstance(pid, int) or pid <= 0: return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True                                                  # running (PermissionError: running as another user)


def running():
    """True while a /train holds its lock."""
    return store.held(paths.RETRAIN_LOCK)


def summary(d=None):
    """The newest /train in one or two sentences, as the person reads it."""
    d = state() if d is None else d
    who = paths.SLOTS.get(d.get("slot", ""), d.get("slot", "?"))
    stage = d.get("stage", "")
    if not stage: return "No /train has run yet."
    if stage == "done" and d.get("deployed"):
        return (f"/train retrained {who}: {d.get('job')} passed its evaluation and is now your default assistant "
                f"({d['deployed']}). {hints.cmd('rollback')} undoes it.")
    if stage == "done":
        return (f"/train trained {who} ({d.get('job')}), but it did not pass its evaluation, so your assistant is "
                f"unchanged: {'; '.join(d.get('reasons') or ['no reason given'])}.")
    if stage == "failed": return f"/train for {who} failed: {d.get('error', 'unknown error')}"
    if not alive(d): return f"/train for {who} stopped while {stage} and did not finish (interrupted): start it again."
    return f"/train for {who} is {stage} (started {d.get('started', '?')})."


def run(slot, log=lambda m: print(m, file=sys.stderr), chat=None, trainer=None, evaluate=None, deployer=None):
    """Run /train for SLOT to the end: compile, dataset, train, evaluate, deploy when it passed. The caller asked the
    person (the model server is switched and stopped for most of an hour) and checked there is enough feedback.

    Args:
        slot: the assistant to retrain.
        log: called with each line of progress.
        chat, trainer, evaluate, deployer: replace the model server, the trainer, evalgate.run and deploy.deploy
            (tests).

    Returns:
        The final retrain.json record (stage done or failed).

    Raises:
        RuntimeError: another /train is running.
    """
    evaluate = evaluate or evalgate.run
    deployer = deployer or deploy.deploy
    lock = store.try_lock(paths.RETRAIN_LOCK)
    if lock is None: raise RuntimeError("a /train is already running: wait for its notification (/train status)")
    begin(slot, os.getpid(), "compiling")
    live = server.running_profile() if server.healthy() else ""
    deployed = False
    try:
        if chat is None:                                              # fixes and replay come from the slot's own model
            if live != slot:
                code, last = server.qwen("switch", slot)
                if code != 0: raise RuntimeError(f"the {slot} profile did not start: {last}")
            chat = server.chat
        log(f"compiling {len(fixes.pending(slot))} /bad reasons into fixed answers ...")
        record(stage="dataset", fixes=fixes.compile_bad(slot, chat=chat, log=log))
        mine, pairs, dropped = dataset.records_from_feedback(slot)     # the person's rows, before any replayed answer
        if len(mine) < MIN_EXAMPLES:
            raise RuntimeError(f"only {len(mine)} of your answers were usable after the dataset's checks ({len(dropped)} "
                               f"dropped), {MIN_EXAMPLES} needed: rate more answers with /good, /better REPLY or /bad WHY")
        replay = min(REPLAY_MAX, max(1, len(mine) // REPLAY_SHARE))
        method = choose_method(len(mine), len(pairs))
        preserve = replay if slot in ABLATED and method == "dpo" else 0
        log(f"building the dataset ({method}, {replay} replayed answers) ...")
        m = dataset.build(slot, replay=replay, preserve=preserve, chat=chat)
        n = {f["file"]: f["rows"] for f in m["files"]}
        if method == "dpo" and not n.get("dpo.jsonl"): method = "sft"  # every pair went to the holdout
        record(stage="training", dataset=m["id"], method=method, warnings=m["warnings"])
        if not jobs.venv_python():
            log("making the trainer's environment (several GB, first time only) ...")
            if not jobs.make_venv(log=log): raise RuntimeError("the trainer's environment could not be made")
        job = jobs.create(slot, method, m["id"])
        record(job=job["id"])
        worker = store.try_lock(paths.WORKER_LOCK)                    # the GPU trains one job at a time
        if worker is None: raise RuntimeError(f"another training job is running: {job['id']} was made but not trained")
        with worker:
            jobs.queue(job["id"])
            log(f"training {job['id']} ...")
            job = jobs.run_one(job["id"], trainer=trainer)
        if job["status"] != "trained": raise RuntimeError(f"training {job['id']} failed: {job.get('error', 'unknown')}")
        record(stage="evaluating")
        log(f"evaluating {job['id']} (about half an hour) ...")
        report = evaluate(job["id"], log=log)
        if not report["passed"]:
            return record(stage="done", finished=store.now(), reasons=report["reasons"])
        record(stage="deploying")
        entry = deployer(job["id"], job["id"])
        deployed = True
        return record(stage="done", finished=store.now(), deployed=entry["name"])
    except Exception as e:                                            # every failure is reported, and the server restored
        return record(stage="failed", finished=store.now(), error=f"{e.args[0] if e.args else type(e).__name__}")
    finally:
        if not deployed and live and server.running_profile() != live: server.qwen("switch", live)
        jobs.notify("COS /train", summary())
        lock.close()
