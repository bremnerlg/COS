"""/train run's background run: one detached process trains an adapter on the feedback and the examples the person
approved in /train synthesize (synth.py). Rules are not part of it: /pref tests and turns them on (rules.py).

  dataset   a dataset for the assistant from the feedback and the approved examples; the run stops here when it has
            fewer than MIN_EXAMPLES training rows, nothing held back for the evaluation, or a warning (dataset.warnings)
  train     a local job (DPO with enough pairs, else SFT), trained on this GPU; the model server stops meanwhile
  eval      the evaluation a job must pass before it can be deployed (evalgate.run)

runs/run-N/run.json holds the run's state: {"id", "slot", "time", "stage": starting|dataset|train|eval|done|
stopped|failed|cancelled, "detail" (what it is doing now), "outcome", "passed", "counts", "done": [finished stages],
"artifacts": {"dataset", "job"}, "profile_before", "deployed"?, "finished"?}. runs/run-N/pid
holds the worker's process id (its process group: it starts a new session) and run.log its output.

Cancelling sends SIGTERM to the worker's process group. The worker turns it into Cancelled, which is no Exception, so
the finally blocks of jobs.run_one and evalgate.run start the model server's profile again, and then removes what the
run made: its dataset, job, adapter and evaluation are deleted (a SIGTERM while the dataset or the job is made waits
until run.json names it, cancel_deferred, and a worker that finds its run cancelled before it began exits). The approved
examples and proposals stay, so the next run does not ask again. A worker that does not stop in time, or is gone, is
killed and cancel cleans up after it from run.json. The model server is never in the worker's process group
(server.qwen starts it in a session of its own), so killing the worker leaves a server it restarted running. Windows
has no signal to send another process: there cancel ends the worker and its trainer at once and cleans up after them
from run.json.
"""
import contextlib, json, os, shutil, signal, subprocess, sys, time

import cosplat

from . import dataset, deploy, evalgate, feedback, hints, jobs, options, paths, server, store, synth

STAGES = ("dataset", "train", "eval")
STARTING, DONE, STOPPED, FAILED, CANCELLED = "starting", "done", "stopped", "failed", "cancelled"
ACTIVE = (STARTING,) + STAGES
MIN_EXAMPLES = 20             # training rows an adapter needs (the evaluation cannot tell an adapter from noise below)
CANCEL_WAIT_S = 60            # how long cancel waits for the worker to clean up after itself before killing it
POLL_S = 0.5                  # how often cancel looks whether the worker has stopped
EVAL_MINUTES = 30             # the evaluation's measured time for a 4B adapter (docs/TRAINING.md)
WORKER_MODULE = "ct.cli"      # what a run's worker runs, found in its /proc command line
RUN_FILE, PID_FILE, LOG_FILE = "run.json", "pid", "run.log"
PROGRESS_FILE = "progress.json"   # runner/train_lora.py writes it in the job folder while it trains


class Cancelled(BaseException):
    """Raised in the worker when the run is cancelled. Not an Exception: handlers for a failed step let it pass."""


def run_dir(rid):
    """The folder of a run."""
    return os.path.join(paths.RUNS, rid)


def load(rid):
    """A run's state (KeyError when there is no such run)."""
    try:
        with open(os.path.join(run_dir(rid), RUN_FILE), encoding="utf8") as f:
            return json.load(f)
    except OSError:
        raise KeyError(f"no run {rid}")


def save(run):
    """Write a run's state at once (never half written)."""
    deploy.save_json(os.path.join(run_dir(run["id"]), RUN_FILE), run)


def all_runs():
    """Every run's state, oldest first."""
    if not os.path.isdir(paths.RUNS): return []
    ids = sorted((r for r in os.listdir(paths.RUNS) if r.startswith("run-") and r.split("-")[1].isdigit()),
                 key=lambda r: int(r.split("-")[1]))
    return [load(r) for r in ids if os.path.exists(os.path.join(run_dir(r), RUN_FILE))]


def latest():
    """The newest run, or None."""
    runs = all_runs()
    return runs[-1] if runs else None


def worker_pid(run):
    """The process id of a run's worker (0 when it was not started)."""
    try:
        with open(os.path.join(run_dir(run["id"]), PID_FILE), encoding="utf8") as f:
            return int(f.read().strip() or 0)
    except (OSError, ValueError):
        return 0


def alive(run):
    """True when the run's worker is still running: its process exists and, where /proc shows it, runs this run (a
    process id reused by another program, or a finished worker left as a zombie, is not the worker)."""
    pid = worker_pid(run)
    if not cosplat.pid_alive(pid): return False
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            cmdline = f.read().decode("utf8", "replace").split("\0")
    except OSError:
        return True                                                  # no /proc: the process exists, trust it
    return WORKER_MODULE in cmdline and run["id"] in cmdline


def active():
    """The run that is going now (its stage is not final and its worker runs), or None."""
    run = latest()
    return run if run and run["stage"] in ACTIVE and alive(run) else None


def choose(counts):
    """(method, why not) for a dataset's counts {"sft", "dpo", "holdout", "warnings"}: "dpo" with MIN_EXAMPLES pairs,
    else "sft" with MIN_EXAMPLES examples; None with the reason when the adapter would not be worth training or could
    not be evaluated."""
    if counts["dpo"] < MIN_EXAMPLES and counts["sft"] < MIN_EXAMPLES:
        return None, (f"an adapter needs at least {MIN_EXAMPLES} examples and there are {counts['sft']}: rate more "
                      "answers, and approve the examples the review shows")
    if counts["warnings"]: return None, "the training data has a warning: " + "; ".join(counts["warnings"])
    if not counts["holdout"]:
        return None, "nothing is held back for the evaluation: rate answers in at least two conversations"
    return ("dpo" if counts["dpo"] >= MIN_EXAMPLES else "sft"), ""


def plan(slot):
    """What a run for slot would do, without starting one: {"slot", "examples", "pairs",
    "holdout", "warnings", "will_train", "method", "why_not", "venv", "waiting" (feedback still to review),
    "running" (the run going now, or "")}."""
    paths.check_slot(slot)
    counts = dataset.preview(slot)
    method, why = choose(counts)
    going = active()
    return {"slot": slot, "examples": counts["sft"], "pairs": counts["dpo"], "holdout": counts["holdout"],
            "warnings": counts["warnings"], "will_train": bool(method), "method": method or "", "why_not": why,
            "venv": bool(jobs.venv_python()), "waiting": synth.waiting(), "running": going["id"] if going else ""}


def plan_text(p):
    """What a run will do, in a sentence or two, for the confirmation before it starts."""
    if not p["will_train"]: return f"No adapter can be trained: {p['why_not']}."
    text = (f"The run will train an adapter for {paths.SLOTS[p['slot']]} on this GPU from {p['examples']} examples and "
            f"{p['pairs']} pairs ({p['method']}; the model server stops while it trains) and evaluate it (about "
            f"{EVAL_MINUTES} minutes)")
    if not p["venv"]: text += ", after installing the trainer (PyTorch and Unsloth, several GB)"
    return text + "."


def start(slot, worker=None):
    """Start a run for slot in a new session that outlives the caller (the caller asked the person). Returns its
    state. ValueError when a run is going already, RuntimeError when its worker cannot be started (the run is then
    failed, never left starting). worker(rid) replaces the detached process (tests)."""
    paths.check_slot(slot)
    going = active()
    if going: raise ValueError(f"{going['id']} is still going: {hints.cmd('status')}, or {hints.cmd('cancel')}")
    os.makedirs(paths.RUNS, mode=0o700, exist_ok=True)
    rid = store.new_id("run", os.listdir(paths.RUNS))
    os.makedirs(run_dir(rid))
    run = {"id": rid, "slot": slot, "time": store.now(), "stage": STARTING, "detail": "", "outcome": "", "passed": None,
           "counts": {}, "done": [], "artifacts": {"dataset": "", "job": ""},
           "profile_before": server.running_profile() if server.healthy() else ""}
    save(run)
    if worker:
        worker(rid)
        return load(rid)
    try:
        with open(os.path.join(run_dir(rid), LOG_FILE), "a") as log:
            p = cosplat.spawn_detached([sys.executable, "-B", "-m", WORKER_MODULE, "run", "worker", rid], cwd=jobs.ROOT,
                                       stdout=log, stderr=subprocess.STDOUT)
    except OSError as e:                                             # no worker: the run must not look as if it were starting
        run.update(stage=FAILED, outcome=f"Failed to start: {e}", finished=store.now())
        save(run)
        raise RuntimeError(f"the run's worker did not start: {e}") from e
    with open(os.path.join(run_dir(rid), PID_FILE), "w", encoding="utf8") as f:
        f.write(f"{p.pid}\n")
    return run


@contextlib.contextmanager
def training_lock():
    """Hold the training queue's lock while the run trains, so a job started from a terminal waits its turn and a job
    left running is known to be stale (jobs.fail_stale). RuntimeError when another worker trains now."""
    lock = store.try_lock(paths.WORKER_LOCK)
    if lock is None: raise RuntimeError("another training job is running (cos-train job list)")
    with lock:
        yield


@contextlib.contextmanager
def cancel_deferred():
    """Hold back a SIGTERM while a step makes a dataset or a job and the run records it: a cancel then arrives after
    run.json names what the step made, so cleanup removes it. Windows has no signal mask: there cancel ends the worker at
    once (stop_worker) and cleans up from run.json itself."""
    if cosplat.WINDOWS:
        yield
        return
    signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})


def on_sigterm(_signum, _frame):
    """Turn the first SIGTERM into Cancelled. A later one is ignored by a handler, not by SIG_IGN, so a model server
    started while cleaning up does not inherit an ignored SIGTERM."""
    signal.signal(signal.SIGTERM, lambda *_: None)
    raise Cancelled()


def worker(rid, trainer=None, evaluate=None):
    """Work through a run's stages (see the module's docstring), writing run.json as it goes, and announce the
    outcome. trainer(job_dir, log_file) and evaluate(job_id, log) replace the venv trainer and evalgate.run (tests). Returns the exit code: 0 when it finished or stopped before training."""
    run = load(rid)
    if run["stage"] != STARTING: return 0                          # cancelled before the worker began
    signal.signal(signal.SIGTERM, on_sigterm)

    def update(**kw):
        """Change the run's state and write it."""
        run.update(kw)
        save(run)
    try:
        update(stage="dataset", detail="building the training data")
        with cancel_deferred():
            manifest = dataset.build(run["slot"])
            run["artifacts"]["dataset"] = manifest["id"]
            save(run)
        rows = {f["file"]: f["rows"] for f in manifest["files"]}
        counts = {"sft": rows.get("sft.jsonl", 0), "dpo": rows.get("dpo.jsonl", 0), "warnings": manifest["warnings"],
                  "holdout": rows.get("sft-holdout.jsonl", 0) + rows.get("dpo-holdout.jsonl", 0)}
        update(counts=counts, done=run["done"] + ["dataset"])
        method, why = choose(counts)
        if not method:
            shutil.rmtree(os.path.join(paths.DATASETS, manifest["id"]), ignore_errors=True)
            run["artifacts"]["dataset"] = ""
            return finish(run, STOPPED, f"No adapter was trained: {why}.")

        update(stage="train", detail="")
        if not jobs.venv_python() and not trainer:
            update(detail="installing the trainer (PyTorch and Unsloth, several GB)")
            if not jobs.make_venv(): raise RuntimeError(f"the trainer's environment could not be made (see {LOG_FILE})")
        with cancel_deferred():
            job = jobs.create(run["slot"], method, manifest["id"], "local")
            run["artifacts"]["job"] = job["id"]
            save(run)
        update(detail=f"{job['id']}, {method} on {counts[method]} {'pairs' if method == 'dpo' else 'examples'}")
        with training_lock():
            job = jobs.run_one(job["id"], trainer=trainer)
        if job["status"] != "trained": raise RuntimeError(f"training {job['id']} failed: {job.get('error', 'unknown')}")
        update(done=run["done"] + ["train"])

        if not options.evaluate_after():                               # Options › Training & evaluation
            return finish(run, DONE, f"{job['id']} trained; it was not evaluated (Evaluate after training is off): "
                                     f"{hints.cmd('deploy')} asks before deploying it.")
        update(stage="eval", detail="starting")
        report = (evaluate or evalgate.run)(job["id"], log=lambda m: update(detail=" ".join(str(m).split()).rstrip(" .")))
        run.update(passed=bool(report["passed"]), done=run["done"] + ["eval"])
        if run["passed"]:
            return finish(run, DONE, f"{job['id']} passed its evaluation: {hints.cmd('deploy')} "
                                     "makes it your assistant.")
        return finish(run, DONE, f"{job['id']} did not pass its evaluation: "
                                 + "; ".join(report.get("reasons") or ["no reason given"]) + ".")
    except Cancelled:
        cleanup(run)
        return finish(run, CANCELLED, "Cancelled: what this run made was removed. Your approved examples are kept.")
    except Exception as e:                                           # a failed step ends the run; its files stay to look at
        return finish(run, FAILED, f"Failed in the {run['stage']} stage: {e}")


def finish(run, stage, outcome):
    """End a run: write its final stage and outcome, notify the desktop, and return the worker's exit code."""
    run.update(stage=stage, outcome=outcome, detail="", finished=store.now())
    save(run)
    jobs.notify("COS training " + {DONE: "finished", STOPPED: "finished", FAILED: "failed", CANCELLED: "cancelled"}[stage],
                outcome[:300])
    return 0 if stage in (DONE, STOPPED, CANCELLED) else 1


def restore_server(run):
    """Put the model server back the way the run found it: the profile it ran, started again if it is down, or a
    candidate left by an evaluation stopped when the server was not running before."""
    before = run.get("profile_before") or ""
    now = server.running_profile() if server.healthy() else ""
    if not before:
        if now.startswith("cand-"): server.qwen("stop")
        return
    if not now: server.qwen("start", before)
    elif now != before: server.qwen("switch", before)


def cleanup(run):
    """Remove what a run made: delete its job, adapter, evaluation, candidate profile and dataset, and put the model
    server back (restore_server). Proposals and approved examples are kept."""
    a = run["artifacts"]
    jid = a.get("job") or ""
    if jid:
        shutil.rmtree(jobs.job_dir(jid), ignore_errors=True)
        for path in (os.path.join(paths.ADAPTERS, f"{jid}.gguf"), os.path.join(paths.EVALS, f"{jid}.json"),
                     os.path.join(paths.EVALS, f"{jid}.md"), server.profile_path(f"cand-{jid}")):
            with contextlib.suppress(OSError): os.remove(path)
    if a.get("dataset"): shutil.rmtree(os.path.join(paths.DATASETS, a["dataset"]), ignore_errors=True)
    restore_server(run)


def stop_worker(pid, force=False):
    """Ask the run's worker to stop (SIGTERM to its process group, so the trainer it runs stops too), or kill the group
    (force). Windows: the worker and the processes it started (the trainer) are ended at once either way (taskkill /T),
    and cancel cleans up; without taskkill, the worker alone (cosplat.terminate)."""
    if cosplat.WINDOWS:
        try:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], capture_output=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired):
            cosplat.terminate(pid, force=True)
        return
    with contextlib.suppress(ProcessLookupError): os.killpg(pid, signal.SIGKILL if force else signal.SIGTERM)


def cancel(wait_s=CANCEL_WAIT_S):
    """Stop the run that is going and undo what it made (see the module's docstring). Returns its final state.
    ValueError when no run is going."""
    run = latest()
    if not run or run["stage"] not in ACTIVE: raise ValueError(f"no run is going ({hints.cmd('train')} starts one)")
    pid = worker_pid(run)
    if alive(run):
        stop_worker(pid)
        deadline = time.time() + wait_s
        while time.time() < deadline and alive(run) and load(run["id"])["stage"] != CANCELLED:
            time.sleep(POLL_S)
        if alive(run) and load(run["id"])["stage"] != CANCELLED:
            stop_worker(pid, force=True)
    run = load(run["id"])
    if run["stage"] != CANCELLED:                                    # the worker was gone or did not stop: clean up for it
        cleanup(run)
        run.update(stage=CANCELLED, detail="", finished=store.now(),
                   outcome="Cancelled: what this run made was removed. Your approved examples are kept.")
        save(run)
    return run


def progress(run):
    """The training's progress while a run trains: {"step", "max_steps", "loss", "elapsed", "left_s"} from the job's
    progress.json, or None (another stage, or no step logged yet). left_s is the time left at the pace so far."""
    jid = (run or {}).get("artifacts", {}).get("job")
    if not run or run["stage"] != "train" or not jid: return None
    p = deploy.load_json(os.path.join(jobs.job_dir(jid), PROGRESS_FILE), None)
    if not isinstance(p, dict): return None
    step, total = int(p.get("step") or 0), int(p.get("max_steps") or 0)
    left = round(p["elapsed"] / step * (total - step)) if step and total >= step and p.get("elapsed") else None
    return {**p, "left_s": left}


def status():
    """The newest run with its progress, and the state of the feedback around it: {"run" (with "alive"),
    "progress", "feedback", "waiting", "examples", "deployed"}."""
    run = latest()
    if run: run = {**run, "alive": alive(run)}
    return {"run": run, "progress": progress(run), "feedback": len(feedback.records()), "waiting": synth.waiting(),
            "examples": synth.approved_examples(),
            "deployed": [d["name"] for d in deploy.check()]}


def minutes(seconds):
    """A duration as the person reads it: "about N min", or "under a minute"."""
    return "under a minute" if seconds < 60 else f"about {round(seconds / 60)} min"


def status_text(s):
    """The status as a few lines: one per stage of the newest run (✓ done, → now, · not reached), then the feedback."""
    lines = []
    run = s["run"]
    if run:
        going = run["stage"] in ACTIVE
        head = f"{run['id']} for {paths.SLOTS.get(run['slot'], run['slot'])}: "
        if not going: head += run["stage"]
        elif not run["alive"]: head += f"its process is gone ({hints.cmd('cancel')} cleans up)"
        else: head += f"{run['stage']} now"
        lines.append(head)
        for stage in STAGES:
            now = going and stage == run["stage"]
            mark = "✓" if stage in run.get("done", []) else "→" if now else "·"
            lines.append(f"  {mark} {stage:8s} {stage_detail(run, stage, s['progress'] if now else None, now)}".rstrip())
        if run.get("outcome"): lines.append(run["outcome"])
    else:
        lines.append(f"No run yet: {hints.cmd('train')} trains on your feedback and the examples you approved.")
    lines.append(f"{s['feedback']} feedback records ({s['waiting']} without examples yet: {hints.cmd('synthesize')}), "
                 f"{s['examples']} approved examples; deployed: "
                 + (", ".join(s["deployed"]) or "none"))
    return "\n".join(lines)


def stage_detail(run, stage, prog, now):
    """What one stage of a run did, or is doing now (prog: the training's progress while it trains)."""
    if stage == "dataset" and run.get("counts"):
        c = run["counts"]
        return f"{c['sft']} examples, {c['dpo']} pairs, {c['holdout']} held back"
    if stage == "train" and prog:
        loss = f", loss {prog['loss']}" if prog.get("loss") is not None else ""
        left = f", {minutes(prog['left_s'])} left" if prog.get("left_s") is not None else ""
        return f"step {prog['step']} of {prog['max_steps']}{loss}{left}"
    if stage == "eval" and run.get("passed") is not None: return "passed" if run["passed"] else "did not pass"
    return run.get("detail", "") if now else ""


def verdict(run):
    """What a run's evaluation said: "passed", "failed" or "not evaluated" (it stopped or failed before the verdict)."""
    return {True: "passed", False: "failed"}.get(run.get("passed"), "not evaluated")


def deployable():
    """The runs whose adapter can be deployed: trained, and not deployed now (one rolled back counts again), newest
    first, each {"id", "job", "verdict"} (see verdict). Their jobs' gates are checked by deploy.deploy."""
    live = {e.get("job") for e in deploy.read()["entries"]}
    return [{"id": r["id"], "job": r["artifacts"]["job"], "verdict": verdict(r)} for r in reversed(all_runs())
            if "train" in r.get("done", []) and r["artifacts"].get("job") and r["artifacts"]["job"] not in live]


def deploy_run(name="", rid="", force=False):
    """Deploy a run's adapter as a tuned assistant (the caller asked the person), named name or the run's id: run rid,
    else the newest that passed its evaluation. force deploys one that failed or was not evaluated (the entry says
    "forced"); Options' policy for such an adapter decides first (deploy.refusal: ask needs force, allow does
    not, block refuses even with force). Returns the deployment entry. ValueError when there is no such run, rid is not
    deployable (see deployable), the policy refuses it, or deploy.deploy refuses it."""
    runs = deployable()
    run = next((r for r in runs if r["id"] == rid), None) if rid else next((r for r in runs if r["verdict"] == "passed"), None)
    if not run:
        if rid: raise ValueError(f"{rid} has no trained adapter that is not deployed now ({hints.cmd('status')})")
        raise ValueError(f"no run has an adapter that passed its evaluation ({hints.cmd('status')})")
    refused = deploy.refusal(run["verdict"] if run["verdict"] in ("passed", "failed") else "", force)
    why = "failed its evaluation" if run["verdict"] == "failed" else "was not evaluated"
    if refused == "block":                                   # said of the run; deploy.deploy decides the same of its job
        raise ValueError(f"{run['id']}'s adapter {why}, and Options blocks deploying one that did not pass "
                         "(Training & evaluation › Deploying an adapter that did not pass)")
    if refused == "ask": raise ValueError(f"{run['id']}'s adapter {why}: deploy it with --force to use it anyway")
    name = name or run["id"]
    entry = deploy.deploy(run["job"], name, force=force)
    record = load(run["id"])
    record["deployed"] = name
    save(record)
    return entry
