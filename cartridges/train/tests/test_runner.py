"""runner/train_lora.py: the training runner's SFT and DPO paths, sequence fallback, adapter export and failure
recording, exercised with fake torch, Unsloth, datasets and TRL modules so no GPU or real model is needed."""
import contextlib, importlib.util, json, os, sys, tempfile, types, unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
RUNNER_PATH = os.path.join(REPO, "cartridges", "train", "runner", "train_lora.py")


class DeviceMapInfeasible(Exception):
    """The fake Unsloth error that makes the runner halve the sequence length."""


def load_runner():
    """Import runner/train_lora.py without making runner a package."""
    spec = importlib.util.spec_from_file_location("cos_train_lora", RUNNER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeDataset:
    def __init__(self, rows, calls):
        self.rows, self.calls = rows, calls
        self.column_names = list(rows[0].keys()) if rows else []

    def map(self, fn, remove_columns=None):
        self.calls.append(("map", remove_columns))
        return FakeDataset([fn(r) for r in self.rows], self.calls)


class FakeModel:
    def __init__(self, calls, fail=False):
        self.calls, self.fail = calls, fail

    def save_pretrained_gguf(self, directory, tokenizer, **kw):
        self.calls.append(("save_pretrained_gguf", directory, tokenizer, kw))
        os.makedirs(directory, exist_ok=True)
        if self.fail: return
        with open(os.path.join(directory, "adapter.gguf"), "wb") as f:
            f.write(b"GGUF" + b"0" * 20)


@contextlib.contextmanager
def fake_modules(fail_at_seq=0, train_error=False, export_fails=False):
    """Install fake torch/unsloth/datasets/trl modules and return the call log used by the assertions."""
    calls = []
    saved = {k: sys.modules.get(k) for k in ("torch", "unsloth", "datasets", "trl", "transformers")}
    torch = types.ModuleType("torch")
    torch.cuda = types.SimpleNamespace(is_available=lambda: True, reset_peak_memory_stats=lambda: None,
                                       max_memory_allocated=lambda: 128 * 2**20)
    unsloth = types.ModuleType("unsloth")

    class FastLanguageModel:
        @staticmethod
        def from_pretrained(**kw):
            calls.append(("from_pretrained", kw))
            if fail_at_seq and kw["max_seq_length"] >= fail_at_seq:
                raise DeviceMapInfeasible(f"{kw['max_seq_length']} does not fit")
            return FakeModel(calls, export_fails), types.SimpleNamespace(apply_chat_template=lambda msgs, **k: (
                calls.append(("apply_chat_template", msgs, k)) or "".join(f"<{m['role']}>{m['content']}" for m in msgs)
                + ("<assistant>" if k.get("add_generation_prompt") else "")))

        @staticmethod
        def get_peft_model(model, **kw):
            calls.append(("get_peft_model", kw))
            return model

    unsloth.FastLanguageModel = FastLanguageModel
    datasets = types.ModuleType("datasets")

    def load_dataset(kind, data_files, split):
        calls.append(("load_dataset", kind, data_files, split))
        with open(data_files, encoding="utf8") as f:
            return FakeDataset([json.loads(l) for l in f if l.strip()], calls)

    datasets.load_dataset = load_dataset
    trl = types.ModuleType("trl")

    class Trainer:
        def __init__(self, kind, **kw):
            calls.append((kind + "Trainer", kw))
            self.kind, self.kw = kind, kw
            self.state = types.SimpleNamespace(global_step=len(kw.get("train_dataset").rows), log_history=[
                {"step": 1, "loss": 2.5, "learning_rate": 1e-4}, {"step": 2, "eval_loss": 1.0}, {"step": 3, "loss": 1.5}])

        def train(self):
            calls.append((self.kind + ".train",))
            if train_error: raise RuntimeError("training exploded")
            for e in self.state.log_history:                     # the callbacks see each logged step, as TRL's do
                state = types.SimpleNamespace(global_step=e["step"], max_steps=3)
                for cb in self.kw.get("callbacks") or []: cb.on_log(None, state, None, logs=e)
            return types.SimpleNamespace(training_loss=1.25)

    def config(kind):
        def build(**kw):
            calls.append((kind + "Config", kw))
            return types.SimpleNamespace(**kw)
        return build

    trl.SFTConfig, trl.SFTTrainer = config("SFT"), lambda **kw: Trainer("SFT", **kw)
    trl.DPOConfig, trl.DPOTrainer = config("DPO"), lambda **kw: Trainer("DPO", **kw)
    transformers = types.ModuleType("transformers")
    transformers.TrainerCallback = type("TrainerCallback", (), {})
    sys.modules.update({"torch": torch, "unsloth": unsloth, "datasets": datasets, "trl": trl, "transformers": transformers})
    try:
        yield calls
    finally:
        for name, old in saved.items():
            if old is None: sys.modules.pop(name, None)
            else: sys.modules[name] = old


class Runner(unittest.TestCase):
    def setUp(self):
        """Make a job folder with a tiny base file and an SFT or DPO dataset file."""
        self.tmp = tempfile.mkdtemp(prefix="cos-runner-test-")
        self.job_dir = os.path.join(self.tmp, "job")
        self.data_dir = os.path.join(self.job_dir, "data")
        os.makedirs(self.data_dir)
        self.base = os.path.join(self.tmp, "base.gguf")
        with open(self.base, "wb") as f: f.write(b"GGUF" + b"0" * 20)
        self.recipe = {"rank": 8, "alpha": 8, "learning_rate": 1e-4, "epochs": 2, "max_steps": 0, "grad_accum": 4,
                       "max_seq_length": 1024, "target_modules": ["q_proj", "k_proj"], "direction": "", "beta": 0.1}

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_job(self, method):
        with open(os.path.join(self.job_dir, "job.json"), "w") as f:
            json.dump({"id": "job-1", "method": method, "recipe": self.recipe,
                       "base_identity": {"model": self.base}, "dataset_dir": self.data_dir}, f)
        name = "dpo.jsonl" if method == "dpo" else "sft.jsonl"
        rows = ([{"prompt": [{"role": "user", "content": "q"}], "chosen": [{"role": "assistant", "content": "good"}],
                  "rejected": [{"role": "assistant", "content": "bad"}]}] if method == "dpo" else
                [{"messages": [{"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}]},
                 {"messages": [{"role": "user", "content": "q0"}, {"role": "assistant", "content": "rated bad"},
                               {"role": "user", "content": "again"}, {"role": "assistant", "content": "a2"}]}])
        with open(os.path.join(self.data_dir, name), "w") as f:
            for row in rows: f.write(json.dumps(row) + "\n")

    def result(self):
        with open(os.path.join(self.job_dir, "result.json"), encoding="utf8") as f:
            return json.load(f)

    def test_sft_halves_the_sequence_length_to_fit_and_exports_a_quantized_lora(self):
        self.write_job("sft")
        runner = load_runner()
        with fake_modules(fail_at_seq=700) as calls:
            code = runner.main(self.job_dir)
        self.assertEqual(code, 0)
        result = self.result()
        self.assertTrue(result["ok"])
        self.assertEqual(result["max_seq_length"], 512)
        from_calls = [kw["max_seq_length"] for _, kw in ((c[0], c[1]) for c in calls if c[0] == "from_pretrained")]
        self.assertEqual(from_calls, [1024, 512])
        fp = next(c[1] for c in calls if c[0] == "from_pretrained")
        self.assertTrue(fp["gguf_packed"]); self.assertEqual(fp["offload_layers"], "auto")
        peft = next(c[1] for c in calls if c[0] == "get_peft_model")
        self.assertEqual((peft["r"], peft["lora_alpha"], peft["lora_dropout"]), (8, 8, 0))
        sft_config = next(c[1] for c in calls if c[0] == "SFTConfig")
        self.assertEqual(sft_config["max_seq_length"], 512)
        self.assertEqual((sft_config["learning_rate"], sft_config["gradient_accumulation_steps"], sft_config["per_device_train_batch_size"]),
                         (1e-4, 4, 1))
        template = next(c for c in calls if c[0] == "apply_chat_template")
        self.assertFalse(template[2]["enable_thinking"])
        # the loss falls on the last reply only: an earlier turn kept for context is never learned
        self.assertTrue(sft_config["completion_only_loss"])
        rows = next(c[1] for c in calls if c[0] == "SFTTrainer")["train_dataset"].rows
        self.assertEqual(rows, [{"prompt": "<user>q<assistant>", "completion": "a"},
                                {"prompt": "<user>q0<assistant>rated bad<user>again<assistant>", "completion": "a2"}])
        save = next(c for c in calls if c[0] == "save_pretrained_gguf")
        self.assertEqual(save[3], {"save_method": "lora", "quantization_method": "q8_0"})
        self.assertEqual(result["steps"], 2)
        self.assertEqual(result["loss"], 1.25)
        self.assertEqual(result["peak_vram_mib"], 128)
        self.assertEqual([e["step"] for e in result["log"]], [1, 3])           # only entries carrying loss fields
        self.assertTrue(os.path.exists(result["adapter"]))

    def test_progress_json_follows_each_logged_step(self):
        self.write_job("sft")
        runner = load_runner()
        with fake_modules():
            self.assertEqual(runner.main(self.job_dir), 0)
        with open(os.path.join(self.job_dir, runner.PROGRESS_FILE), encoding="utf8") as f:
            progress = json.load(f)
        self.assertEqual((progress["step"], progress["max_steps"], progress["loss"]), (3, 3, 1.5))
        self.assertGreaterEqual(progress["elapsed"], 0)

    def test_dpo_uses_the_preference_pairs_beta_and_sequence_limit(self):
        self.recipe.update(beta=0.2, learning_rate=5e-6, max_seq_length=256)
        self.write_job("dpo")
        runner = load_runner()
        with fake_modules() as calls:
            code = runner.main(self.job_dir)
        self.assertEqual(code, 0)
        result = self.result()
        self.assertTrue(result["ok"])
        cfg = next(c[1] for c in calls if c[0] == "DPOConfig")
        self.assertEqual((cfg["beta"], cfg["max_length"], cfg["learning_rate"]), (0.2, 256, 5e-6))
        trainer = next(c[1] for c in calls if c[0] == "DPOTrainer")
        self.assertIsNone(trainer["ref_model"])
        self.assertEqual(trainer["train_dataset"].rows[0]["chosen"][0]["content"], "good")
        self.assertEqual(trainer["train_dataset"].rows[0]["rejected"][0]["content"], "bad")

    def test_a_portable_job_resolves_its_model_relative_to_the_job_folder(self):
        self.write_job("sft")
        portable_model = os.path.join(self.job_dir, "model.gguf")
        with open(portable_model, "wb") as f: f.write(b"GGUF" + b"1" * 20)
        with open(os.path.join(self.job_dir, "job.json"), "w") as f:
            json.dump({"id": "job-1", "method": "sft", "recipe": self.recipe, "model_file": "model.gguf",
                       "base_identity": {"model": "/nonexistent/other/model.gguf"}, "dataset_dir": self.data_dir}, f)
        runner = load_runner()
        old = os.getcwd()
        os.chdir(self.tmp)                                             # not the job folder (as when run from Colab's /content parent)
        try:
            with fake_modules() as calls:
                self.assertEqual(runner.main(self.job_dir), 0)
        finally:
            os.chdir(old)
        fp = next(c[1] for c in calls if c[0] == "from_pretrained")
        self.assertEqual((fp["model_name"], fp["gguf_file"]), (self.job_dir, "model.gguf"))

    def test_a_model_that_never_fits_stops_at_the_minimum_and_records_the_error(self):
        self.write_job("sft")
        runner = load_runner()
        with fake_modules(fail_at_seq=1) as calls:
            code = runner.main(self.job_dir)
        self.assertEqual(code, 1)
        result = self.result()
        self.assertFalse(result["ok"])
        self.assertIn("DeviceMapInfeasible", result["error"])
        self.assertNotIn("max_seq_length", result)
        seqs = [c[1]["max_seq_length"] for c in calls if c[0] == "from_pretrained"]
        self.assertEqual(seqs, [1024, 512, 256])

    def test_a_training_error_and_an_export_without_gguf_are_recorded(self):
        self.write_job("sft")
        runner = load_runner()
        with fake_modules(train_error=True):
            self.assertEqual(runner.main(self.job_dir), 1)
        result = self.result()
        self.assertFalse(result["ok"]); self.assertIn("RuntimeError: training exploded", result["error"])
        self.assertIn("traceback", result)
        with fake_modules(export_fails=True):
            self.assertEqual(runner.main(self.job_dir), 1)
        result = self.result()
        self.assertIn("wrote no .gguf file", result["error"])


if __name__ == "__main__":
    unittest.main()
