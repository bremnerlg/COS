"""TrainCase: every cos-train path in a temporary home: a slot profile with a small fake GGUF, a stub qwen-server that
logs its arguments and records the profile it was started with, COS's Pi folder with the real models.json, and no
model server (tests that need replies pass a fake chat)."""
import json, os, shutil, sys, tempfile, unittest

from ct import paths, server

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))


class TrainCase(unittest.TestCase):
    def setUp(self):
        """Point paths at a fresh temporary home and make the fake slot abl (and core)."""
        self.tmp = tempfile.mkdtemp(prefix="cos-train-test-")
        t = self.tmp
        self.saved = {k: getattr(paths, k) for k in dir(paths) if k.isupper()}
        state = os.path.join(t, "training")
        for k, v in {"STATE": state, "FEEDBACK": f"{state}/feedback.jsonl", "RULES": f"{state}/rules.jsonl",
                     "PROPOSALS": f"{state}/proposals.jsonl", "SYNTHETIC": f"{state}/synthetic.jsonl", "RUNS": f"{state}/runs",
                     "DATASETS": f"{state}/datasets", "JOBS": f"{state}/jobs", "ADAPTERS": f"{state}/adapters",
                     "EVALS": f"{state}/evals", "WORKER_LOCK": f"{state}/jobs/worker.lock",
                     "DEPLOYED": f"{state}/deployed.json", "VENV": f"{state}/venv",
                     "PROFILES": f"{t}/profiles", "PROFILE_STATE": f"{t}/profile", "SERVER_KEY": f"{t}/server.key",
                     "QWEN_SERVER": f"{t}/qwen-server", "AGENT_DIR": f"{t}/agent", "ENV_FILE": f"{t}/env",
                     "COS": f"{t}/cos", "CART_EVAL": f"{t}/cart-eval", "SETTINGS": f"{t}/settings.json", "HOME": t}.items():
            setattr(paths, k, v)
        os.makedirs(paths.PROFILES); os.makedirs(paths.AGENT_DIR)
        self.model = os.path.join(t, "Qwen-heretic.gguf")
        with open(self.model, "wb") as f: f.write(b"GGUF" + b"\0" * 64)
        for slot in ("abl", "core"):
            with open(f"{paths.PROFILES}/{slot}.conf", "w") as f:
                f.write(f"# {slot}: test profile\nmodel {self.model}\nctx-size 8192\n")
        with open(paths.SERVER_KEY, "w") as f: f.write("k" * 32 + "\n")
        self.qlog = os.path.join(t, "qwen.log")
        with open(paths.QWEN_SERVER, "w") as f:                # a Python fake: run directly on Linux, through Python on Windows
            f.write(f"#!{sys.executable}\nimport sys\na = sys.argv[1:]\n"
                    f"open({self.qlog!r}, 'a').write(' '.join(a) + '\\n')\n"
                    f"if a[:1] in (['start'], ['switch']): open({paths.PROFILE_STATE!r}, 'w').write(a[1] + '\\n')\n"
                    "print('ready')\n")
        os.chmod(paths.QWEN_SERVER, 0o755)
        with open(paths.PROFILE_STATE, "w") as f: f.write("abl\n")
        shutil.copy(os.path.join(REPO, "pi-agent", "models.json"), f"{paths.AGENT_DIR}/models.json")
        with open(f"{paths.AGENT_DIR}/settings.json", "w") as f:
            json.dump({"defaultProvider": "local", "defaultModel": "qwen3.5-4b-abl",
                       "compaction": {"modelOverrides": {"local/qwen3.5-4b-abl": {"reserveTokens": 4096}}}}, f)
        self.saved_healthy = server.healthy
        server.healthy = lambda: True

    def tearDown(self):
        """Put paths back and remove the temporary home."""
        for k, v in self.saved.items(): setattr(paths, k, v)
        server.healthy = self.saved_healthy
        shutil.rmtree(self.tmp, ignore_errors=True)

    def qwen_calls(self):
        """The qwen-server commands run so far, one string each."""
        try:
            return open(self.qlog).read().splitlines()
        except OSError:
            return []

    def feedback(self, *records):
        """Write feedback records (each a dict of the fields that differ from a /good on abl)."""
        from ct import store
        for i, r in enumerate(records):
            store.append(paths.FEEDBACK, {"v": 1, "id": f"fb-{i + 1}", "rating": "good", "prompt": f"question {i}",
                                          "reply": f"answer {i}", "profile": "abl", "session": f"s{i}", **r})
