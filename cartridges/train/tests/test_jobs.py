"""jobs: creating a job from a dataset, the queue, a run with a fake trainer around a stopped model server, the Colab
bundle and importing its result."""
import hashlib, json, os, zipfile
from unittest import mock

from ct import dataset, jobs, paths, server
from tests.base import TrainCase


class Jobs(TrainCase):
    def make_dataset(self):
        self.feedback(*[{"session": f"s{i}", "prompt": f"q{i}", "rating": "better", "correction": f"better {i}"} for i in range(12)])
        return dataset.build("abl")["id"]

    def test_the_recipe_leaves_the_residual_writers_out_of_an_ablated_slot_unless_protected(self):
        self.assertFalse(set(jobs.RESIDUAL_WRITERS) & set(jobs.recipe("abl", "sft")["target_modules"]))
        self.assertTrue(set(jobs.RESIDUAL_WRITERS) <= set(jobs.recipe("abl", "sft", direction="r.pt")["target_modules"]))
        self.assertTrue(set(jobs.RESIDUAL_WRITERS) <= set(jobs.recipe("core", "sft")["target_modules"]))
        r = jobs.recipe("abl", "dpo", rank=16)
        self.assertEqual((r["rank"], r["alpha"], r["learning_rate"], r["epochs"]), (16, 16, jobs.LEARNING_RATE, jobs.EPOCHS))
        self.assertEqual(r["loss_type"], ["sigmoid", "sft"])                 # DPO also learns to write the chosen reply
        self.assertNotIn("loss_type", jobs.recipe("abl", "sft"))

    def test_a_job_needs_its_datasets_slot_records_and_base_model(self):
        ds = self.make_dataset()
        with self.assertRaises(ValueError): jobs.create("core", "sft", ds)       # built for abl
        j = jobs.create("abl", "dpo", ds)
        self.assertEqual((j["id"], j["status"], j["base_identity"]["model"]), ("job-1", "created", self.model))
        with open(self.model, "ab") as f: f.write(b"changed")                    # the slot's model was replaced
        with self.assertRaises(ValueError): jobs.create("abl", "sft", ds)

    def test_a_direction_file_is_made_absolute_and_must_exist(self):
        ds = self.make_dataset()
        with self.assertRaises(FileNotFoundError):
            jobs.create("abl", "sft", ds, direction=os.path.join(self.tmp, "missing.pt"))
        self.assertFalse(os.path.exists(os.path.join(paths.JOBS, "job-1")))
        direction = os.path.join(self.tmp, "direction.pt")
        with open(direction, "wb") as f: f.write(b"direction")
        cwd = os.getcwd()
        os.chdir(self.tmp)                                                   # a relative path (on the temp folder's drive)
        try:
            j = jobs.create("abl", "sft", ds, direction="direction.pt")
        finally:
            os.chdir(cwd)
        self.assertTrue(os.path.samefile(j["recipe"]["direction"], direction))
        self.assertTrue(os.path.isabs(j["recipe"]["direction"]))

    def test_create_rejects_invalid_methods_targets_rows_and_recipe_values(self):
        ds = self.make_dataset()
        for kwargs in ({"method": "rl"}, {"target": "cloud"}, {"rank": 0}, {"epochs": 0}, {"max_steps": -1}):
            kw = {"slot": "abl", "method": "dpo", "ds_id": ds}; kw.update(kwargs)
            with self.assertRaises(ValueError):
                jobs.create(kw.pop("slot"), kw.pop("method"), kw.pop("ds_id"), **kw)
        self.assertFalse(os.path.exists(paths.JOBS))
        self.feedback({"profile": "core", "rating": "good", "prompt": "q", "reply": "a", "session": "s"})
        ds_good = dataset.build("core")["id"]
        with self.assertRaises(ValueError): jobs.create("core", "dpo", ds_good)  # no preference pairs
        self.assertTrue(jobs.create("abl", "sft", ds)["id"] == "job-1")
        self.assertTrue(jobs.create("abl", "sft", ds)["id"] == "job-2")

    def test_a_crashed_trainer_fails_the_job_restarts_the_server_and_ignores_a_stale_result(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "sft", ds); jobs.queue(j["id"])
        stale = os.path.join(paths.JOBS, j["id"], "result.json")
        with open(stale, "w") as f:
            json.dump({"ok": True, "adapter": self.model, "steps": 99, "loss": 0.0}, f)
        def crash(d, log): raise RuntimeError("GPU fell out")
        done = jobs.run_one(j["id"], trainer=crash)
        self.assertEqual(done["status"], "failed")
        self.assertIn("RuntimeError: GPU fell out", done["error"])
        self.assertEqual(self.qwen_calls(), ["stop", "start abl"])
        self.assertFalse(os.path.exists(os.path.join(paths.ADAPTERS, f"{j['id']}.gguf")))
        self.assertFalse(os.path.exists(stale))

    def test_a_run_without_a_healthy_server_does_not_touch_it_and_keeps_max_seq_length(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "sft", ds); jobs.queue(j["id"])
        saved = server.healthy
        try:
            server.healthy = lambda: False
            def trainer(d, log):
                os.makedirs(f"{d}/adapter")
                with open(f"{d}/adapter/a.gguf", "wb") as f: f.write(b"GGUF")
                with open(f"{d}/result.json", "w") as f:
                    json.dump({"ok": True, "adapter": f"{d}/adapter/a.gguf", "steps": 2, "seconds_per_step": 1.0,
                               "peak_vram_mib": 100, "loss": 0.5, "max_seq_length": 256}, f)
                return 0
            done = jobs.run_one(j["id"], trainer=trainer)
        finally:
            server.healthy = saved
        self.assertEqual(done["status"], "trained")
        self.assertEqual(done["metrics"]["max_seq_length"], 256)
        self.assertEqual(self.qwen_calls(), [])

    def test_the_queue_runs_jobs_in_order_and_records_each_outcome(self):
        ds = self.make_dataset()
        a = jobs.create("abl", "sft", ds); b = jobs.create("abl", "dpo", ds)
        jobs.queue(b["id"]); jobs.queue(a["id"])
        order = []
        def trainer(d, log):
            order.append(os.path.basename(d))
            os.makedirs(f"{d}/adapter")
            with open(f"{d}/adapter/a.gguf", "wb") as f: f.write(b"GGUF")
            with open(f"{d}/result.json", "w") as f:
                json.dump({"ok": os.path.basename(d) != "job-2", "adapter": f"{d}/adapter/a.gguf", "error": "bad data",
                           "steps": 1, "loss": 0.1}, f)
            return 0
        saved = jobs.run_one
        try:
            jobs.run_one = lambda jid: saved(jid, trainer=trainer)
            jobs.run_queue()
        finally:
            jobs.run_one = saved
        self.assertEqual(order, ["job-1", "job-2"])
        self.assertEqual((jobs.load("job-1")["status"], jobs.load("job-2")["status"]), ("trained", "failed"))

    def test_a_run_stops_the_server_trains_keeps_the_adapter_and_starts_the_same_profile(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "sft", ds)
        jobs.queue(j["id"])
        def trainer(d, log):
            self.assertEqual(self.qwen_calls(), ["stop"])                         # the GPU is free while it trains
            os.makedirs(f"{d}/adapter"); open(f"{d}/adapter/a.gguf", "wb").write(b"lora")
            json.dump({"ok": True, "adapter": f"{d}/adapter/a.gguf", "steps": 6, "seconds_per_step": 3.1,
                       "peak_vram_mib": 3500, "loss": 1.2}, open(f"{d}/result.json", "w"))
            return 0
        done = jobs.run_one(j["id"], trainer=trainer)
        self.assertEqual(done["status"], "trained")
        self.assertEqual(open(done["adapter"], "rb").read(), b"lora")
        self.assertEqual(done["metrics"]["peak_vram_mib"], 3500)
        self.assertEqual(self.qwen_calls(), ["stop", "start abl"])

    def test_a_failed_run_records_why_and_still_starts_the_server(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "sft", ds); jobs.queue(j["id"])
        done = jobs.run_one(j["id"], trainer=lambda d, log: 1)
        self.assertEqual(done["status"], "failed")
        self.assertIn("without a result", done["error"])
        self.assertEqual(self.qwen_calls()[-1], "start abl")
        jobs.queue(j["id"])                                                       # a failed job can be queued again
        with self.assertRaises(ValueError): jobs.queue(j["id"])                   # but not twice

    def test_the_colab_bundle_holds_the_dataset_runner_and_ablation_code_and_its_result_imports(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "dpo", ds, target="colab")
        with self.assertRaises(ValueError): jobs.queue(j["id"])                   # Colab jobs run in their notebook
        b = jobs.colab_bundle(j["id"])
        names = set(zipfile.ZipFile(b["zip"]).namelist())
        self.assertTrue({"job.json", "dataset/dpo.jsonl", "dataset/manifest.json", "runner/train_lora.py", "ablation/hooks.py"} <= names)
        portable = json.loads(zipfile.ZipFile(b["zip"]).read("job.json"))
        self.assertEqual((portable["dataset_dir"], portable["model_file"]), ("dataset", "model.gguf"))
        self.assertEqual(portable["base_identity"]["model"], "model.gguf")
        manifest = json.loads(zipfile.ZipFile(b["zip"]).read("dataset/manifest.json"))
        self.assertEqual(manifest["base_identity"]["model"], "model.gguf")
        nb = json.load(open(b["notebook"]))
        self.assertIn(j["base_identity"]["sha256"], "".join(c["source"] for c in nb["cells"]))

        res = os.path.join(self.tmp, "result.zip")
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", json.dumps({"ok": True, "job": "job-1", "base_identity": {"sha256": "other"}}))
            z.writestr("adapter.gguf", b"lora")
        with self.assertRaises(ValueError): jobs.import_result("job-1", res)       # trained on another model
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", json.dumps({"ok": True, "job": "job-1", "base_identity": j["base_identity"],
                                                  "steps": 9, "max_seq_length": 512}))
            z.writestr("adapter.gguf", b"lora")
        done = jobs.import_result("job-1", res)
        self.assertEqual((done["status"], done["metrics"]["steps"], done["metrics"]["max_seq_length"]), ("trained", 9, 512))
        self.assertEqual(len(done["adapter_sha256"]), 64)

    def test_import_rejects_corrupt_incomplete_and_failed_colab_results(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "dpo", ds, target="colab")
        res = os.path.join(self.tmp, "result.zip")
        with open(res, "wb") as f: f.write(b"not a zip")
        with self.assertRaises(ValueError): jobs.import_result("job-1", res)
        with zipfile.ZipFile(res, "w") as z: z.writestr("result.json", "{}")
        with self.assertRaises(ValueError): jobs.import_result("job-1", res)
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", "{broken")
            z.writestr("adapter.gguf", b"lora")
        with self.assertRaises(ValueError): jobs.import_result("job-1", res)
        common = {"job": "job-1", "base_identity": j["base_identity"]}
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", json.dumps({**common, "ok": False, "error": "CUDA OOM"}))
            z.writestr("adapter.gguf", b"lora")
        with self.assertRaises(ValueError) as c: jobs.import_result("job-1", res)
        self.assertIn("CUDA OOM", str(c.exception))
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", json.dumps({**common, "ok": True, "job": "job-2"}))
            z.writestr("adapter.gguf", b"lora")
        with self.assertRaises(ValueError): jobs.import_result("job-1", res)
        self.assertEqual(jobs.load("job-1")["status"], "created")
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", json.dumps([1, 2]))
            z.writestr("adapter.gguf", b"lora")
        with self.assertRaises(ValueError): jobs.import_result("job-1", res)

    def test_the_colab_bundle_includes_a_protection_direction(self):
        ds = self.make_dataset()
        direction = os.path.join(self.tmp, "dir.pt")
        with open(direction, "wb") as f: f.write(b"tensor")
        j = jobs.create("abl", "sft", ds, target="colab", direction=direction)
        b = jobs.colab_bundle(j["id"])
        with zipfile.ZipFile(b["zip"]) as z:
            self.assertIn("direction.pt", z.namelist())
            portable = json.loads(z.read("job.json"))
        self.assertEqual(portable["recipe"]["direction"], "direction.pt")
        self.assertTrue(j["recipe"]["target_modules"].count("o_proj") == 1)

    def test_colab_bundle_hashes_old_session_paths_and_removes_absolute_model_paths(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "dpo", ds, target="colab")
        d = j["dataset_dir"]
        session = f"{paths.HOME}/pi/sessions/private.jsonl"
        with open(f"{d}/dpo.jsonl", encoding="utf8") as f:
            rows = [json.loads(l) for l in f]
        rows[0]["session"] = session
        with open(f"{d}/dpo.jsonl", "w", encoding="utf8") as f:
            for r in rows: f.write(json.dumps(r) + "\n")
        b = jobs.colab_bundle(j["id"])
        with zipfile.ZipFile(b["zip"]) as z:
            data = {n: z.read(n) for n in z.namelist()}
        self.assertFalse(any(session.encode() in v or paths.HOME.encode() in v for v in data.values()))
        self.assertFalse(any(self.model.encode() in v for v in data.values()))
        portable = json.loads(data["job.json"])
        manifest = json.loads(data["dataset/manifest.json"])
        first = json.loads(data["dataset/dpo.jsonl"].splitlines()[0])
        self.assertEqual((portable["base_identity"]["model"], manifest["base_identity"]["model"]), ("model.gguf", "model.gguf"))
        self.assertEqual(first["session"], dataset.session_key(session))
        entry = next(f for f in manifest["files"] if f["file"] == "dpo.jsonl")
        self.assertEqual((entry["bytes"], entry["sha256"]), (len(data["dataset/dpo.jsonl"]), hashlib.sha256(data["dataset/dpo.jsonl"]).hexdigest()))

    def test_venv_python_requires_a_ready_marker_or_legacy_packages_and_make_venv_marks_it(self):
        py = jobs.venv_file()
        os.makedirs(os.path.dirname(py)); open(py, "w").close(); os.chmod(py, 0o755)
        self.assertEqual(jobs.venv_python(), "")                            # python exists but packages are unfinished
        site = os.path.join(paths.VENV, "lib", "python3.12", "site-packages")
        for pkg in ("torch", "unsloth"): os.makedirs(os.path.join(site, pkg))
        self.assertEqual(jobs.venv_python(), py)                             # legacy environment with both packages
        marker = os.path.join(paths.VENV, ".ready")
        with open(marker, "w") as f: f.write("ready\n")
        os.rmdir(os.path.join(site, "unsloth"))
        self.assertEqual(jobs.venv_python(), py)                             # marker counts even if packages moved
        failed = type("Result", (), {"returncode": 1})()
        with mock.patch.object(jobs.shutil, "which", return_value="/usr/bin/uv"), \
             mock.patch.object(jobs.subprocess, "run", return_value=failed):
            self.assertFalse(jobs.make_venv(log=lambda *_: None))
        self.assertFalse(os.path.exists(marker))                             # a stale marker is cleared before installing
        succeeded = type("Result", (), {"returncode": 0})()
        with mock.patch.object(jobs.shutil, "which", return_value="/usr/bin/uv"), \
             mock.patch.object(jobs.subprocess, "run", return_value=succeeded):
            self.assertTrue(jobs.make_venv(log=lambda *_: None))
        self.assertTrue(os.path.exists(marker))

    def test_a_second_worker_leaves_the_queue_to_the_first(self):
        import cosplat
        os.makedirs(paths.JOBS, exist_ok=True)
        lock = open(paths.WORKER_LOCK, "w")
        cosplat.lock_file(lock, blocking=False)
        ds = self.make_dataset()
        j = jobs.create("abl", "sft", ds); jobs.queue(j["id"])
        self.assertEqual(jobs.run_queue(), 0)
        self.assertEqual(jobs.load(j["id"])["status"], "queued")                 # untouched: the lock holder runs it
        lock.close()

    def test_a_job_left_running_by_a_dead_worker_runs_again_but_not_while_a_worker_trains(self):
        import cosplat
        ds = self.make_dataset()
        j = jobs.create("abl", "sft", ds); j["status"] = "running"; jobs.save(j)
        lock = open(paths.WORKER_LOCK, "w")
        cosplat.lock_file(lock, blocking=False)
        with self.assertRaises(ValueError): jobs.queue(j["id"])                  # a live worker: it is training
        self.assertEqual(jobs.load(j["id"])["status"], "running")
        lock.close()
        self.assertEqual(jobs.queue(j["id"])["status"], "queued")                 # the worker died: it can run again

    def test_make_venv_clears_a_half_made_environment_and_keeps_stdout_free(self):
        import sys
        os.makedirs(paths.VENV)
        runs = []
        def run(cmd, **kw): runs.append((cmd, kw)); return type("Result", (), {"returncode": 0})()
        with mock.patch.object(jobs.shutil, "which", return_value="/usr/bin/uv"), mock.patch.object(jobs.subprocess, "run", run):
            jobs.make_venv(log=lambda *_: None)
        self.assertEqual(runs[0][0][:3], ["uv", "venv", "--clear"])
        self.assertTrue(all(kw.get("stdout") is sys.stderr for _, kw in runs))

    def test_an_import_never_replaces_the_adapter_of_a_deployed_job(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "sft", ds, target="colab"); j["status"] = "deployed"; jobs.save(j)
        with self.assertRaises(ValueError) as c: jobs.import_result(j["id"], "/no/such.zip")
        self.assertIn("is deployed", str(c.exception))

    def test_an_imported_adapter_needs_its_own_evaluation(self):
        ds = self.make_dataset()
        j = jobs.create("abl", "dpo", ds, target="colab"); j.update(status="evaluated", gate="passed"); jobs.save(j)
        res = os.path.join(self.tmp, "result.zip")
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", json.dumps({"ok": True, "job": j["id"], "base_identity": j["base_identity"]}))
            z.writestr("adapter.gguf", b"another lora")
        self.assertEqual(jobs.import_result(j["id"], res)["gate"], "")          # the earlier pass was for another adapter
