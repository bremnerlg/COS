"""jobs: creating a job from a dataset, the queue, a run with a fake trainer around a stopped model server, the Colab
bundle and importing its result."""
import json, os, zipfile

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
        self.assertEqual((r["rank"], r["alpha"], r["learning_rate"]), (16, 16, 5e-6))

    def test_a_job_needs_its_datasets_slot_records_and_base_model(self):
        ds = self.make_dataset()
        with self.assertRaises(ValueError): jobs.create("core", "sft", ds)       # built for abl
        j = jobs.create("abl", "dpo", ds)
        self.assertEqual((j["id"], j["status"], j["base_identity"]["model"]), ("job-1", "created", self.model))
        with open(self.model, "ab") as f: f.write(b"changed")                    # the slot's model was replaced
        with self.assertRaises(ValueError): jobs.create("abl", "sft", ds)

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
        nb = json.load(open(b["notebook"]))
        self.assertIn(j["base_identity"]["sha256"], "".join(c["source"] for c in nb["cells"]))

        res = os.path.join(self.tmp, "result.zip")
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", json.dumps({"ok": True, "job": "job-1", "base_identity": {"sha256": "other"}}))
            z.writestr("adapter.gguf", b"lora")
        with self.assertRaises(ValueError): jobs.import_result("job-1", res)       # trained on another model
        with zipfile.ZipFile(res, "w") as z:
            z.writestr("result.json", json.dumps({"ok": True, "job": "job-1", "base_identity": j["base_identity"], "steps": 9}))
            z.writestr("adapter.gguf", b"lora")
        done = jobs.import_result("job-1", res)
        self.assertEqual((done["status"], done["metrics"]["steps"]), ("trained", 9))

    def test_a_second_worker_leaves_the_queue_to_the_first(self):
        import fcntl
        os.makedirs(paths.JOBS, exist_ok=True)
        lock = open(os.path.join(paths.JOBS, "worker.lock"), "w")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ds = self.make_dataset()
        j = jobs.create("abl", "sft", ds); jobs.queue(j["id"])
        self.assertEqual(jobs.run_queue(), 0)
        self.assertEqual(jobs.load(j["id"])["status"], "queued")                 # untouched: the lock holder runs it
        lock.close()
