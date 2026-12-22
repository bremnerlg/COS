"""deploy: a tuned assistant in the picker with its own profile, the refusals, rollback, and the health check."""
import json, os

from ct import deploy, jobs, paths, server
from tests.base import TrainCase


class Deploy(TrainCase):
    def trained_job(self, passed=True, jid="job-1", slot="abl", gate=None):
        """A trained job for SLOT whose evaluation passed (or failed); gate="" makes one that was never evaluated."""
        os.makedirs(f"{paths.JOBS}/{jid}", exist_ok=True); os.makedirs(paths.ADAPTERS, exist_ok=True); os.makedirs(paths.EVALS, exist_ok=True)
        adapter = f"{paths.ADAPTERS}/{jid}.gguf"; open(adapter, "wb").write(b"lora")
        gate = ("passed" if passed else "failed") if gate is None else gate
        jobs.save({"id": jid, "slot": slot, "status": "evaluated" if gate else "trained", "adapter": adapter,
                   "base_identity": server.base_identity(slot), "gate": gate})
        json.dump({"passed": passed, "reasons": [] if passed else ["refusals: 5 against the base's 1"]}, open(f"{paths.EVALS}/{jid}.json", "w"))

    def agent(self, name):
        return json.load(open(f"{paths.AGENT_DIR}/{name}"))

    def test_deploy_adds_a_picker_entry_a_profile_and_switches_then_rollback_undoes_all(self):
        self.trained_job()
        e = deploy.deploy("job-1", "terse")
        self.assertEqual((e["id"], e["name"], e["profile"]), ("qwen3.5-4b-abl-tuned-terse", "COS (tuned: terse)", "tuned-terse"))
        conf = open(f"{paths.PROFILES}/tuned-terse.conf").read()
        self.assertIn(f"model {self.model}", conf); self.assertTrue(conf.rstrip().endswith(f"lora {paths.ADAPTERS}/job-1.gguf"))
        picker = self.agent("models.json")["providers"]["local"]["models"]
        self.assertIn("qwen3.5-4b-abl-tuned-terse", [m["id"] for m in picker])
        base_window = next(m["contextWindow"] for m in picker if m["id"] == "qwen3.5-4b-abl")
        tuned_window = next(m["contextWindow"] for m in picker if m["id"] == "qwen3.5-4b-abl-tuned-terse")
        self.assertEqual(tuned_window, min(base_window, server.TUNED_CTX))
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

    def test_only_a_passed_evaluation_deploys_unless_forced_and_another_base_model_is_refused(self):
        self.trained_job(gate="")                                               # trained, never evaluated
        with self.assertRaises(ValueError) as c: deploy.deploy("job-1", "terse", switch=False)
        self.assertIn("has not been evaluated: cos-train eval job-1", str(c.exception))
        self.assertFalse(os.path.exists(f"{paths.PROFILES}/tuned-terse.conf"))  # a refusal changes nothing
        self.trained_job(passed=False)
        with self.assertRaises(ValueError) as c: deploy.deploy("job-1", "terse", switch=False)
        self.assertIn("failed its evaluation", str(c.exception))
        e = deploy.deploy("job-1", "terse", switch=False, force=True)           # the person asked for it outright
        self.assertEqual((e["gate"], e["forced"]), ("failed", True))
        self.assertTrue(deploy.read()["history"][-1]["forced"])
        deploy.rollback(switch=False)
        self.trained_job()
        e = deploy.deploy("job-1", "terse", switch=False)
        self.assertEqual((e["gate"], e["forced"]), ("passed", False))
        deploy.rollback(switch=False)
        with open(self.model, "ab") as f: f.write(b"another model")             # the slot now serves another file
        with self.assertRaises(ValueError) as c: deploy.deploy("job-1", "x")
        self.assertIn("only fits the model it was trained on", str(c.exception))
        with self.assertRaises(ValueError): deploy.deploy("job-1", "Bad Name")

    def test_deploy_refuses_a_job_with_no_trained_adapter(self):
        os.makedirs(f"{paths.JOBS}/job-1")
        jobs.save({"id": "job-1", "slot": "abl", "status": "created", "base_identity": server.base_identity("abl")})
        with self.assertRaises(ValueError) as c: deploy.deploy("job-1", "terse", switch=False)
        self.assertIn("has not been trained", str(c.exception))

    def test_a_name_deployed_for_one_assistant_is_refused_for_another(self):
        self.trained_job()
        deploy.deploy("job-1", "terse", switch=False)
        os.makedirs(f"{paths.JOBS}/job-2"); adapter = f"{paths.ADAPTERS}/job-2.gguf"; open(adapter, "wb").write(b"lora core")
        jobs.save({"id": "job-2", "slot": "core", "status": "evaluated", "adapter": adapter, "base_identity": server.base_identity("core"),
                   "gate": "passed"})
        with self.assertRaises(ValueError) as c: deploy.deploy("job-2", "terse", switch=False)   # tuned-terse is abl's
        self.assertIn("already deployed", str(c.exception))
        self.assertTrue(open(f"{paths.PROFILES}/tuned-terse.conf").read().rstrip().endswith("lora " + f"{paths.ADAPTERS}/job-1.gguf"))

    def test_a_deploy_that_cannot_find_the_picker_writes_no_profile(self):
        self.trained_job()
        os.remove(f"{paths.AGENT_DIR}/models.json")
        with self.assertRaises(FileNotFoundError): deploy.deploy("job-1", "terse", switch=False)
        self.assertFalse(os.path.exists(server.profile_path("tuned-terse")))

    def test_check_reports_a_deployment_whose_model_changed(self):
        self.trained_job()
        deploy.deploy("job-1", "terse", switch=False)
        self.assertEqual(deploy.check()[0]["ok"], True)
        with open(self.model, "ab") as f: f.write(b"x")
        self.assertEqual(deploy.check()[0]["why"], "the slot's model changed")

    def test_stacked_deployments_restore_each_previous_default_profile_and_server(self):
        self.trained_job()
        self.trained_job(jid="job-2")
        deploy.deploy("job-1", "terse")
        deploy.deploy("job-2", "short")
        self.assertEqual(self.agent("settings.json")["defaultModel"], "qwen3.5-4b-abl-tuned-short")
        self.assertEqual(self.qwen_calls(), ["switch tuned-terse", "switch tuned-short"])
        deploy.rollback()
        self.assertEqual(self.agent("settings.json")["defaultModel"], "qwen3.5-4b-abl-tuned-terse")
        self.assertTrue(os.path.exists(server.profile_path("tuned-terse")))
        self.assertFalse(os.path.exists(server.profile_path("tuned-short")))
        self.assertEqual(self.qwen_calls()[-1], "switch tuned-terse")
        self.assertEqual((jobs.load("job-1")["status"], jobs.load("job-2")["status"]), ("deployed", "trained"))
        deploy.rollback()
        self.assertEqual(self.agent("settings.json")["defaultModel"], "qwen3.5-4b-abl")
        self.assertFalse(os.path.exists(server.profile_path("tuned-terse")))
        self.assertEqual(self.qwen_calls()[-1], "switch abl")
        self.assertEqual((jobs.load("job-1")["status"], jobs.load("job-2")["status"]), ("trained", "trained"))
        self.assertFalse([m["id"] for m in self.agent("models.json")["providers"]["local"]["models"] if "-tuned-" in m["id"]])

    def test_deploy_with_a_non_local_default_leaves_that_default_and_its_settings_alone(self):
        self.trained_job()
        with open(f"{paths.AGENT_DIR}/settings.json", "w") as f:
            json.dump({"defaultProvider": "openai", "defaultModel": "gpt-x"}, f)
        deploy.deploy("job-1", "terse")
        st = self.agent("settings.json")
        self.assertEqual((st["defaultProvider"], st["defaultModel"]), ("openai", "gpt-x"))
        self.assertNotIn("compaction", st)
        self.assertIn("qwen3.5-4b-abl-tuned-terse", [m["id"] for m in self.agent("models.json")["providers"]["local"]["models"]])
        self.assertEqual(self.qwen_calls(), ["switch tuned-terse"])

    def test_deploy_does_not_switch_when_another_profile_runs_or_the_server_is_unhealthy(self):
        self.trained_job()
        with open(paths.PROFILE_STATE, "w") as f: f.write("core\n")
        deploy.deploy("job-1", "terse")
        self.assertEqual(self.qwen_calls(), [])
        saved = server.healthy
        try:
            server.healthy = lambda: False
            with open(paths.PROFILE_STATE, "w") as f: f.write("abl\n")
            deploy.deploy("job-1", "short")
        finally:
            server.healthy = saved
        self.assertEqual(self.qwen_calls(), [])

    def test_check_names_a_missing_adapter_and_a_missing_profile(self):
        self.trained_job()
        deploy.deploy("job-1", "terse", switch=False)
        os.remove(f"{paths.ADAPTERS}/job-1.gguf")
        self.assertEqual(deploy.check()[0]["why"], "its adapter file is missing")
        with open(f"{paths.ADAPTERS}/job-1.gguf", "wb") as f: f.write(b"lora")
        os.remove(server.profile_path("tuned-terse"))
        self.assertEqual(deploy.check()[0]["why"], "its profile is missing")

    def test_rollback_does_not_overwrite_a_default_the_person_changed_later(self):
        self.trained_job()
        deploy.deploy("job-1", "terse")
        with open(f"{paths.AGENT_DIR}/settings.json", "w") as f:
            json.dump({"defaultProvider": "local", "defaultModel": "qwen3.5-4b"}, f)
        deploy.rollback()
        self.assertEqual(self.agent("settings.json")["defaultModel"], "qwen3.5-4b")
        self.assertFalse(os.path.exists(server.profile_path("tuned-terse")))
        self.assertEqual(self.qwen_calls()[-1], "switch abl")

    def test_rollback_does_not_start_a_stopped_unhealthy_server(self):
        self.trained_job()
        deploy.deploy("job-1", "terse")
        self.assertEqual(self.qwen_calls(), ["switch tuned-terse"])
        saved = server.healthy
        try:
            server.healthy = lambda: False
            deploy.rollback()
        finally:
            server.healthy = saved
        self.assertEqual(self.qwen_calls(), ["switch tuned-terse"])
        self.assertFalse(os.path.exists(server.profile_path("tuned-terse")))

    def test_deploy_rejects_a_base_profile_without_a_model_and_a_corrupt_picker(self):
        self.trained_job()
        with open(f"{paths.AGENT_DIR}/models.json", "w") as f: f.write("{broken")
        with self.assertRaises(FileNotFoundError): deploy.deploy("job-1", "terse", switch=False)
        self.assertFalse(os.path.exists(server.profile_path("tuned-terse")))
        with open(f"{paths.AGENT_DIR}/models.json", "w") as f: json.dump({"providers": {"local": {"models": []}}}, f)
        with self.assertRaises(ValueError): deploy.deploy("job-1", "terse", switch=False)
        self.assertFalse(os.path.exists(server.profile_path("tuned-terse")))
