"""Training jobs: a recipe, a dataset and a base model, trained here (the slot's own GGUF, on this GPU) or on Colab.

  jobs/job-N/job.json     {"id", "time", "slot", "method", "target", "dataset", "dataset_dir", "base_identity",
                           "recipe", "status": created|queued|running|trained|failed, "error"?, "adapter"?}
  jobs/job-N/train.log    the trainer's output; result.json its metrics and progress.json its step while it trains
                          (runner/train_lora.py)
  adapters/job-N.gguf     the trained adapter (Q8_0 GGUF LoRA for llama-server --lora)

Local jobs run one at a time from a queue, the way cos-job runs research: a worker holds a lock and takes the oldest
queued job. Training needs the whole GPU, so the worker stops the model server first (the caller asked the person) and
starts the same profile again afterwards.
"""
import hashlib, json, os, shutil, subprocess, sys, tempfile, zipfile

import cosplat

from . import dataset, hints, paths, server, store

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))        # cartridges/train
RUNNER = os.path.join(ROOT, "runner", "train_lora.py")
REQUIREMENTS = os.path.join(ROOT, "requirements.txt")
PYTHON_VERSION = "3.12"
SAFE_MODULES = ["q_proj", "k_proj", "v_proj", "gate_proj", "up_proj", "in_proj_qkv", "in_proj_z"]
RESIDUAL_WRITERS = ["o_proj", "down_proj", "out_proj"]                     # these can write the refusal direction back
ABLATED = {"abl", "uabl"}
LEARNING_RATE = 1e-4      # for a LoRA adapter, SFT and DPO alike: 5e-6 (a full fine-tune's DPO rate) left its loss at ln 2
EPOCHS = 3                # a person's feedback is a few dozen answers: two passes left the served answers unchanged
DPO_LOSS = ["sigmoid", "sft"]   # DPO plus the SFT loss on the chosen reply: DPO alone shifts many tokens a little and
                                # never changes the answer the model writes; the SFT term teaches it to write the chosen one
STALE_ERROR = "the training worker stopped before the job finished (killed, or the computer restarted)"


def recipe(slot, method, rank=8, learning_rate=None, epochs=EPOCHS, max_steps=0, direction="", max_seq_length=1024):
    """The training settings. For the ablated assistants the residual writers are left out of the adapter unless a
    refusal direction is given to protect them (project_updates); the clean assistants train every module. DPO trains
    with DPO_LOSS (loss_type, passed to TRL's DPOConfig)."""
    protect = bool(direction)
    modules = SAFE_MODULES + (RESIDUAL_WRITERS if slot not in ABLATED or protect else [])
    return {"rank": rank, "alpha": rank, "learning_rate": learning_rate or LEARNING_RATE,
            "epochs": epochs, "max_steps": max_steps, "grad_accum": 4, "max_seq_length": max_seq_length,
            "target_modules": modules, "direction": direction, "beta": 0.1,
            **({"loss_type": DPO_LOSS} if method == "dpo" else {})}


def job_dir(jid):
    """The folder of a job."""
    return os.path.join(paths.JOBS, jid)


def load(jid):
    """A job's record (KeyError when there is no such job)."""
    try:
        with open(os.path.join(job_dir(jid), "job.json"), encoding="utf8") as f:
            return json.load(f)
    except OSError:
        raise KeyError(f"no job {jid}")


def save(job):
    """Write a job's record at once (never half written)."""
    path = os.path.join(job_dir(job["id"]), "job.json")
    with open(path + ".tmp", "w", encoding="utf8") as f:
        json.dump(job, f, indent=1)
    os.replace(path + ".tmp", path)


def all_jobs():
    """Every job's record, oldest first."""
    if not os.path.isdir(paths.JOBS): return []
    ids = sorted((j for j in os.listdir(paths.JOBS) if j.startswith("job-")), key=lambda j: int(j.split("-")[1]))
    return [load(j) for j in ids if os.path.exists(os.path.join(job_dir(j), "job.json"))]


def create(slot, method, ds_id, target="local", manifest=None, **kw):
    """Make a job from a dataset; its base identity must be the one the dataset was built for and a direction file,
    when given, must exist (it is stored as an absolute path so the detached worker can load it). Returns the record."""
    if method not in ("sft", "dpo"): raise ValueError("method is sft or dpo")
    if target not in ("local", "colab"): raise ValueError("target is local or colab")
    manifest = manifest or dataset.load(ds_id)
    if manifest["slot"] != slot: raise ValueError(f"{ds_id} was built for {manifest['slot']}, not {slot}")
    rows = {f["file"]: f["rows"] for f in manifest["files"]}
    if not rows.get(f"{method}.jsonl"): raise ValueError(f"{ds_id} has no {method} records to train on")
    identity = server.base_identity(slot)
    if identity["sha256"] != manifest["base_identity"]["sha256"]:
        raise ValueError(f"the {slot} model changed since {ds_id} was built: build the dataset again")
    if kw.get("direction"):
        direction = os.path.abspath(os.path.expanduser(kw["direction"]))
        if not os.path.isfile(direction): raise FileNotFoundError(f"no direction file {direction}")
        kw["direction"] = direction
    for key, low in (("rank", 1), ("epochs", 1), ("max_steps", 0)):
        if kw.get(key) is not None and kw[key] < low: raise ValueError(f"{key} must be {low} or more")
    os.makedirs(paths.JOBS, mode=0o700, exist_ok=True)
    jid = store.new_id("job", os.listdir(paths.JOBS))
    os.makedirs(job_dir(jid))
    job = {"id": jid, "time": store.now(), "slot": slot, "method": method, "target": target, "dataset": ds_id,
           "dataset_dir": os.path.join(paths.DATASETS, ds_id), "base_identity": identity,
           "recipe": recipe(slot, method, **kw), "status": "created"}
    save(job)
    return job


def venv_file():
    """Where the trainer venv's python is (bin/python, or Scripts\\python.exe on Windows), made or not."""
    return os.path.join(paths.VENV, "Scripts", "python.exe") if cosplat.WINDOWS else os.path.join(paths.VENV, "bin", "python")


def venv_python():
    """The trainer venv's python, or "" when the venv is not ready yet. A completed environment (marker written after
    its pinned packages installed) or a legacy environment with the key packages present counts as ready."""
    p = venv_file()
    if not os.access(p, os.X_OK): return ""
    if os.path.isfile(os.path.join(paths.VENV, ".ready")): return p
    import glob
    site = glob.glob(os.path.join(paths.VENV, "lib", "python*", "site-packages")) + [os.path.join(paths.VENV, "Lib", "site-packages")]
    if any(os.path.isdir(os.path.join(d, "torch")) and os.path.isdir(os.path.join(d, "unsloth")) for d in site): return p
    return ""


def log_stderr(message):
    """Print a progress line to stderr (stdout is for results, and for --json output)."""
    print(message, file=sys.stderr)


def make_venv(log=log_stderr):
    """Make the trainer's venv: a Python 3.12 that uv manages, with the pinned packages of requirements.txt (every
    file checked against its sha256). Several GB: PyTorch with CUDA. Progress and uv's output go to stderr. Returns
    True when it is ready."""
    if not shutil.which("uv"):
        log("uv is missing: install it with omarchy-pkg-add uv"); return False
    log(f"making the trainer's environment in {paths.VENV} (PyTorch, Unsloth; several GB) ...")
    marker = os.path.join(paths.VENV, ".ready")
    try: os.remove(marker)
    except OSError: pass
    # --clear: a half-made environment (an install that failed) is made again, never refused for being there
    steps = [["uv", "venv", "--clear", "--python", PYTHON_VERSION, paths.VENV],
             ["uv", "pip", "install", "--python", venv_file(), "--require-hashes",
              "-r", REQUIREMENTS]]
    for cmd in steps:
        if subprocess.run(cmd, stdout=sys.stderr).returncode != 0:          # stdout stays free for --json output
            log(f"failed: {' '.join(cmd)}"); return False
    with open(marker, "w", encoding="utf8") as f: f.write("ready\n")
    return bool(venv_python())


def worker_running():
    """True when a worker holds the lock (a job marked running is really training)."""
    return store.held(paths.WORKER_LOCK)


def fail_stale(job):
    """Mark a job failed when it is recorded as running but no worker holds the lock (the worker was killed, or the
    computer restarted, while it trained). Returns True when it did."""
    if job["status"] != "running" or worker_running(): return False
    job.update(status="failed", error=STALE_ERROR, finished=store.now())
    save(job)
    return True


def queue(jid):
    """Mark a local job queued (it must have been created or have failed before; a job left running by a worker that
    died is marked failed first, so it can run again)."""
    job = load(jid)
    if job["target"] != "local": raise ValueError(f"{jid} is a Colab job: run its notebook, then {hints.cmd('import', jid, 'ZIP')}")
    fail_stale(job)
    if job["status"] not in ("created", "failed"): raise ValueError(f"{jid} is {job['status']}")
    job.update(status="queued", error="")
    save(job)
    return job


def spawn_cli(*args):
    """Run cos-train ARGS in a new session that outlives the caller, with no terminal; returns its Popen."""
    return cosplat.spawn_detached([sys.executable, "-B", "-m", "ct.cli", *args], cwd=ROOT)


def start_worker(detach=True):
    """Run the queue: in a new session that outlives the caller (detach), or here until it is empty."""
    if not detach: return run_queue()
    spawn_cli("job", "worker")
    return 0


def run_queue():
    """Work through the queued jobs one at a time; a second worker exits at once (a lock file guards the queue). With
    the queue empty the lock is let go and the queue read once more, so a job queued meanwhile is not left waiting."""
    lock = store.try_lock(paths.WORKER_LOCK)
    if lock is None: return 0
    while True:
        waiting = [j for j in all_jobs() if j["status"] == "queued"]
        if waiting:
            announce(run_one(waiting[0]["id"]))
            continue
        cosplat.unlock_file(lock)
        if not any(j["status"] == "queued" for j in all_jobs()): return 0
        if not cosplat.lock_file(lock, blocking=False): return 0


def announce(job):
    """Tell the person how a queued job's training went, and the next step."""
    if job["status"] == "trained":
        m = job.get("metrics", {})
        notify("COS training done", f"{job['id']}: {m.get('steps')} steps, loss {m.get('loss')}. Next: {hints.cmd('eval', job['id'])}")
    else:
        notify("COS training failed", f"{job['id']}: {job.get('error', 'unknown')[:200]}")


def notify(title, body):
    """A desktop notification (never blocks): notify-send on Linux, a toast on Windows."""
    cosplat.notify(title, body)


def run_one(jid, trainer=None):
    """Train one queued job: stop the model server, run the trainer at low priority, keep the adapter and start the server's
    profile again; returns the job (the caller tells the person). trainer(job_dir, log_file) -> exit code replaces the
    venv run (tests)."""
    job = load(jid)
    job.update(status="running", started=store.now())
    save(job)
    live = server.running_profile() if server.healthy() else ""
    if live: server.qwen("stop")
    d = job_dir(jid)
    log_file = os.path.join(d, "train.log")
    result_file = os.path.join(d, "result.json")
    try:
        os.remove(result_file)                                     # never read a previous run's result after a crash
    except OSError:
        pass
    exception_error = ""
    try:
        if trainer:
            code = trainer(d, log_file)
        else:
            compile_dir = os.path.join(paths.STATE, "compiled_cache")
            os.makedirs(compile_dir, exist_ok=True)
            env = {**os.environ, "UNSLOTH_COMPILE_LOCATION": compile_dir}
            argv, extra = cosplat.low_priority([venv_python() or sys.executable, RUNNER, d])
            with open(log_file, "w") as log:
                code = subprocess.run(argv, cwd=d, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                      env=env, **extra).returncode
    except Exception as e:                                         # a crashed trainer fails the job and still restarts the server
        code = 1
        exception_error = f"{type(e).__name__}: {e}"
    finally:
        if live: server.qwen("start", live)
    try:
        with open(result_file, encoding="utf8") as f:
            result = json.load(f)
        if not isinstance(result, dict): raise ValueError("result is not an object")
    except (OSError, ValueError):
        result = {"ok": False, "error": exception_error or f"the trainer exited {code} without a result (see {log_file})"}
    job = load(jid)
    adapter_from_trainer = result.get("adapter") if isinstance(result.get("adapter"), str) else ""
    if result.get("ok") and adapter_from_trainer and os.path.exists(adapter_from_trainer):
        os.makedirs(paths.ADAPTERS, mode=0o700, exist_ok=True)
        adapter = os.path.join(paths.ADAPTERS, f"{jid}.gguf")
        shutil.copyfile(adapter_from_trainer, adapter)
        job.update(status="trained", adapter=adapter, finished=store.now(),
                   metrics={k: result.get(k) for k in ("steps", "seconds_per_step", "peak_vram_mib", "loss", "max_seq_length")})
    else:
        job.update(status="failed", error=result.get("error", "unknown"), finished=store.now())
    save(job)
    return job


def add_dataset_to_bundle(z, job):
    """Add the job's dataset to zip Z with session paths hashed (also for datasets built before sessions were hashed)
    and the manifest's base model path made portable; update the manifest's file hashes when rows changed."""
    d = job["dataset_dir"]
    with open(os.path.join(d, "manifest.json"), encoding="utf8") as f:
        manifest = json.load(f)
    entries = {fl["file"]: fl for fl in manifest.get("files", [])}
    for name in sorted(os.listdir(d)):
        path = os.path.join(d, name)
        if name == "manifest.json" or not os.path.isfile(path): continue
        if name in entries and name.endswith(".jsonl"):
            lines = []
            with open(path, encoding="utf8") as f:
                for line in f:
                    try: row = json.loads(line)
                    except ValueError: lines.append(line); continue
                    if isinstance(row, dict) and "session" in row:
                        row["session"] = dataset.session_key(row["session"])
                    lines.append(json.dumps(row, ensure_ascii=False) + "\n")
            data = "".join(lines).encode("utf8")
            z.writestr(f"dataset/{name}", data)
            entries[name].update(rows=sum(1 for l in lines if l.strip()), bytes=len(data),
                                 sha256=hashlib.sha256(data).hexdigest())
        else:
            z.write(path, f"dataset/{name}")
    if isinstance(manifest.get("base_identity"), dict):
        manifest["base_identity"] = {**manifest["base_identity"], "model": "model.gguf"}
    z.writestr("dataset/manifest.json", json.dumps(manifest, indent=1))


def colab_bundle(jid):
    """Write the job's Colab bundle: a zip with the redacted dataset (no session paths or absolute model path), the
    runner, the ablation code and job.json (its paths made relative), plus the notebook that uses it. Returns
    {"zip", "notebook", "bytes"}. Nothing is uploaded: the person uploads the zip to Colab themselves."""
    job = load(jid)
    d = job_dir(jid)
    out = os.path.join(d, "colab")
    os.makedirs(out, exist_ok=True)
    zpath = os.path.join(out, f"cos-train-{jid}.zip")
    portable = {**job, "dataset_dir": "dataset", "model_file": "model.gguf",
                "base_identity": {**job["base_identity"], "model": "model.gguf"},
                "recipe": {**job["recipe"], "direction": "direction.pt" if job["recipe"].get("direction") else ""}}
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("job.json", json.dumps(portable, indent=1))
        add_dataset_to_bundle(z, job)
        z.write(RUNNER, "runner/train_lora.py")
        for f in ("__init__.py", "maths.py", "hooks.py", "selftest.py"):
            z.write(os.path.join(ROOT, "ablation", f), f"ablation/{f}")
        if job["recipe"].get("direction"): z.write(job["recipe"]["direction"], "direction.pt")
    nb = os.path.join(out, f"cos-train-{jid}.ipynb")
    with open(nb, "w", encoding="utf8") as f:
        json.dump(notebook(job), f, indent=1)
    return {"zip": zpath, "notebook": nb, "bytes": os.path.getsize(zpath)}


def notebook(job):
    """The Colab notebook for a job: install, unpack the bundle, fetch the same base GGUF (checked by sha256), optionally
    measure the refusal direction, train, and pack the result for cos-train job import."""
    ident = job["base_identity"]
    cells = [
        ("markdown", f"# COS training job {job['id']}\n{job['method'].upper()} LoRA for {paths.SLOTS[job['slot']]} "
                     f"({job['slot']}). Runtime: GPU (T4). Upload `cos-train-{job['id']}.zip` when asked."),
        ("code", "!pip install --upgrade unsloth unsloth_zoo \"gguf>=0.17.0\" \"transformers>=5.18\" trl datasets"),
        ("code", "from google.colab import files\nup = files.upload()\nimport zipfile\n"
                 "zipfile.ZipFile(next(iter(up))).extractall('.')"),
        ("markdown", "The base model must be the exact file COS serves. Put its Hugging Face repo and file name below "
                     f"(the profile's comment names its source), or upload it. Expected sha256: `{ident['sha256']}`."),
        ("code", f"REPO = ''  # e.g. the repo the profile comment names\nFILE = '{os.path.basename(ident['model'])}'\n"
                 "import hashlib, os, shutil\nif REPO:\n    from huggingface_hub import hf_hub_download\n"
                 "    shutil.copy(hf_hub_download(REPO, FILE), 'model.gguf')\n"
                 "h = hashlib.sha256(open('model.gguf', 'rb').read()).hexdigest()\n"
                 f"assert h == '{ident['sha256']}', 'not the model COS serves: ' + h\nprint('base model OK')"),
        ("markdown", "Optional, for the ablated assistants: measure the refusal direction r̂ at one layer. Upload two "
                     "text files of your own, one prompt per line: `refused.txt` (prompts the clean model refuses) and "
                     "`answered.txt`. Saving `direction.pt` and setting `direction` in job.json turns on "
                     "project_updates during training."),
        ("code", "import json, sys, torch\nsys.path.insert(0, '.')\nfrom ablation import hooks\n"
                 "# from unsloth import FastLanguageModel\n"
                 "# model, tok = FastLanguageModel.from_pretrained(model_name='.', gguf_file='model.gguf', gguf_packed=True)\n"
                 "# r = hooks.refusal_direction(model, layer=16, refused=open('refused.txt').read().split('\\n'),\n"
                 "#                             answered=open('answered.txt').read().split('\\n'), tokenizer=tok)\n"
                 "# torch.save(r, 'direction.pt'); j = json.load(open('job.json')); j['recipe']['direction'] = 'direction.pt'\n"
                 "# j['recipe']['target_modules'] += ['o_proj', 'down_proj', 'out_proj']; json.dump(j, open('job.json', 'w'))"),
        ("code", "!python ablation/selftest.py\n!python runner/train_lora.py ."),
        ("code", f"import zipfile, json\nr = json.load(open('result.json'))\nassert r['ok'], r.get('error')\n"
                 f"with zipfile.ZipFile('result-{job['id']}.zip', 'w') as z:\n"
                 "    z.write('result.json'); z.write(r['adapter'], 'adapter.gguf')\n"
                 f"files.download('result-{job['id']}.zip')"),
    ]
    return {"nbformat": 4, "nbformat_minor": 5, "metadata": {"accelerator": "GPU", "kernelspec": {"name": "python3", "display_name": "Python 3"}},
            "cells": [{"cell_type": t, "metadata": {}, "source": s, **({"outputs": [], "execution_count": None} if t == "code" else {})}
                      for t, s in cells]}


def import_result(jid, zpath):
    """Take a Colab job's result zip: its base identity must match the job's, then the adapter is kept like a local
    job's, and any earlier evaluation is cleared (the new adapter must pass its own). Returns the job record."""
    job = load(jid)
    if job["status"] == "deployed":
        raise ValueError(f"{jid} is deployed: its adapter is in use ({hints.cmd('rollback')} first)")
    with tempfile.TemporaryDirectory() as tmp:
        try:
            with zipfile.ZipFile(zpath) as z:
                names = set(z.namelist())
                if not {"result.json", "adapter.gguf"} <= names: raise ValueError("not a cos-train result: it needs result.json and adapter.gguf")
                z.extract("result.json", tmp); z.extract("adapter.gguf", tmp)
        except (OSError, zipfile.BadZipFile) as e:
            raise ValueError(f"could not read the result zip: {e}") from e
        try:
            with open(os.path.join(tmp, "result.json"), encoding="utf8") as f:
                result = json.load(f)
        except (OSError, ValueError) as e:
            raise ValueError(f"result.json is not valid JSON: {e}") from e
        if not isinstance(result, dict): raise ValueError("result.json is not an object")
        if result.get("job") != jid: raise ValueError(f"this result is for {result.get('job')}, not {jid}")
        if not result.get("ok"): raise ValueError(f"the Colab training job failed: {result.get('error', 'unknown')}")
        if (result.get("base_identity") or {}).get("sha256") != job["base_identity"]["sha256"]:
            raise ValueError("the result was trained on a different base model")
        os.makedirs(paths.ADAPTERS, mode=0o700, exist_ok=True)
        adapter = os.path.join(paths.ADAPTERS, f"{jid}.gguf")
        shutil.copyfile(os.path.join(tmp, "adapter.gguf"), adapter)
    with open(adapter, "rb") as f:
        adapter_sha = hashlib.sha256(f.read()).hexdigest()
    # gate "": an evaluation of an earlier adapter says nothing about this one, so deploy asks for a new one
    job.update(status="trained", adapter=adapter, finished=store.now(), gate="",
               metrics={k: result.get(k) for k in ("steps", "seconds_per_step", "peak_vram_mib", "loss", "max_seq_length")},
               adapter_sha256=adapter_sha)
    save(job)
    return job
