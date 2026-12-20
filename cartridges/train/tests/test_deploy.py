"""deploy: a tuned assistant in the picker with its own profile, the refusals, rollback, and the health check."""
import json, os

from ct import deploy, jobs, paths, server
from tests.base import TrainCase


class Deploy(TrainCase):
    def trained_job(self, passed=True):
        os.makedirs(f"{paths.JOBS}/job-1", exist_ok=True); os.makedirs(paths.ADAPTERS, exist_ok=True); os.makedirs(paths.EVALS, exist_ok=True)
        adapter = f"{paths.ADAPTERS}/job-1.gguf"; open(adapter, "wb").write(b"lora")
        jobs.save({"id": "job-1", "slot": "abl", "status": "evaluated", "adapter": adapter, "base_identity": server.base_identity("abl")})
        json.dump({"passed": passed, "reasons": [] if passed else ["refusals: 5 against the base's 1"]}, open(f"{paths.EVALS}/job-1.json", "w"))

    def agent(self, name):
        return json.load(open(f"{paths.AGENT_DIR}/{name}"))

    def test_deploy_adds_a_picker_entry_a_profile_and_switches_then_rollback_undoes_all(self):
        self.trained_job()
        e = deploy.deploy("job-1", "terse")
        self.assertEqual((e["id"], e["name"], e["profile"]), ("qwen3.5-4b-abl-tuned-terse", "COS (tuned: terse)", "tuned-terse"))
        conf = open(f"{paths.PROFILES}/tuned-terse.conf").read()
        self.assertIn(f"model {self.model}", conf); self.assertTrue(conf.rstrip().endswith(f"lora {paths.ADAPTERS}/job-1.gguf"))
        self.assertIn("qwen3.5-4b-abl-tuned-terse", [m["id"] for m in self.agent("models.json")["providers"]["local"]["models"]])
        st = self.agent("settings.json")
        self.assertEqual(st["defaultModel"], "qwen3.5-4b-abl-tuned-terse")
        self.assertIn("local/qwen3.5-4b-abl-tuned-terse", st["compaction"]["modelOverrides"])
        self.assertEqual(self.qwen_calls(), ["switch tuned-terse"])
        self.assertEqual(jobs.load("job-1")["status"], "deployed")
        with self.assertRaises(ValueError): deploy.deploy("job-1", "terse")       # one entry per name

        gone = deploy.rollback()
        self.assertEqual(gone["id"], "qwen3.5-4b-abl-tuned-terse")
        self.assertNotIn(gone["id"], [m["id"] for m in self.agent("models.json")["providers"]["local"]["models"]])
        self.assertEqual(self.agent("settings.json")["defaultModel"], "qwen3.5-4b-abl")
        self.assertFalse(os.path.exists(f"{paths.PROFILES}/tuned-terse.conf"))
        self.assertEqual(self.qwen_calls()[-1], "switch abl")
        with self.assertRaises(ValueError): deploy.rollback()                    # nothing left to undo

    def test_a_failed_gate_or_another_base_model_is_refused(self):
        self.trained_job(passed=False)
        with self.assertRaises(ValueError) as c: deploy.deploy("job-1", "x")
        self.assertIn("refusals", str(c.exception))
        self.trained_job()
        with open(self.model, "ab") as f: f.write(b"another model")             # the slot now serves another file
        with self.assertRaises(ValueError) as c: deploy.deploy("job-1", "x")
        self.assertIn("only fits the model it was trained on", str(c.exception))
        with self.assertRaises(ValueError): deploy.deploy("job-1", "Bad Name")

    def test_a_name_deployed_for_one_assistant_is_refused_for_another(self):
        self.trained_job()
        deploy.deploy("job-1", "terse", switch=False)
        os.makedirs(f"{paths.JOBS}/job-2"); adapter = f"{paths.ADAPTERS}/job-2.gguf"; open(adapter, "wb").write(b"lora core")
        jobs.save({"id": "job-2", "slot": "core", "status": "evaluated", "adapter": adapter, "base_identity": server.base_identity("core")})
        json.dump({"passed": True, "reasons": []}, open(f"{paths.EVALS}/job-2.json", "w"))
        with self.assertRaises(ValueError) as c: deploy.deploy("job-2", "terse", switch=False)   # tuned-terse is abl's
        self.assertIn("already deployed", str(c.exception))
        self.assertTrue(open(f"{paths.PROFILES}/tuned-terse.conf").read().rstrip().endswith("lora " + f"{paths.ADAPTERS}/job-1.gguf"))

    def test_check_reports_a_deployment_whose_model_changed(self):
        self.trained_job()
        deploy.deploy("job-1", "terse", switch=False)
        self.assertEqual(deploy.check()[0]["ok"], True)
        with open(self.model, "ab") as f: f.write(b"x")
        self.assertEqual(deploy.check()[0]["why"], "the slot's model changed")
