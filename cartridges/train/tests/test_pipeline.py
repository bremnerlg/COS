"""pipeline: /train run's background run: the plan before it starts, the stages it works through with the real dataset,
jobs and deploy code (a fake trainer and evaluation), its status, and cancelling it part-way, from a live worker and
after a dead one. A run never tests, turns on or retires a rule (rules are /pref's)."""
import json, os, signal, subprocess, sys, time, unittest
from unittest import mock

from ct import deploy, jobs, paths, pipeline, rules, server, store, synth   # ct puts cosplat on the path
import cosplat
from tests.base import TrainCase

EXAMPLES = 24                 # good records in separate conversations: enough to train, with one held back


def fake_trainer(sleep=0.0):
    """A trainer that writes progress.json, optionally waits (to be cancelled), then an adapter and result.json."""
    def trainer(d, log):
        with open(f"{d}/{pipeline.PROGRESS_FILE}", "w") as f:
            json.dump({"step": 5, "max_steps": 20, "loss": 1.5, "elapsed": 10.0}, f)
        time.sleep(sleep)
        os.makedirs(f"{d}/adapter", exist_ok=True)
        with open(f"{d}/adapter/a.gguf", "wb") as f: f.write(b"lora")
        with open(f"{d}/result.json", "w") as f:
            json.dump({"ok": True, "adapter": f"{d}/adapter/a.gguf", "steps": 20, "loss": 1.1}, f)
        return 0
    return trainer


def evaluation(passed):
    """An evaluation that logs a step and passes or fails; on a pass it marks the job's gate, as evalgate.run does."""
    def evaluate(jid, log):
        log("preference on the holdout ...")
        job = jobs.load(jid)
        job.update(status="evaluated", gate="passed" if passed else "failed")
        jobs.save(job)
        return {"passed": passed, "reasons": [] if passed else ["preference: 0.4 < 0.55"]}
    return evaluate


class Pipeline(TrainCase):
    def setUp(self):
        """Keep desktop notifications out of the tests."""
        super().setUp()
        self.notify = mock.patch.object(jobs, "notify").start()
        self.addCleanup(mock.patch.stopall)

    def enough_feedback(self, n=EXAMPLES):
        """n good records, each in its own conversation."""
        self.feedback(*[{"rating": "good"} for _ in range(n)])

    def test_the_plan_says_what_a_run_will_do_and_why_it_will_not_train(self):
        self.feedback({"rating": "good"})
        rules.propose("Give units.")
        p = pipeline.plan("abl")
        self.assertEqual((p["will_train"], p["examples"]), (False, 1))
        self.assertNotIn("rules", p)                                              # a proposed rule is /pref's to test
        self.assertIn("at least 20 examples", p["why_not"])
        self.assertTrue(pipeline.plan_text(p).startswith("No adapter can be trained: "))
        self.enough_feedback()
        self.assertIn("The run will train an adapter for COS", pipeline.plan_text(pipeline.plan("abl")))
        with self.assertRaises(ValueError): pipeline.plan("nope")

    def test_one_conversation_or_a_warning_stops_before_training(self):
        self.assertIn("nothing is held back", pipeline.choose({"sft": 30, "dpo": 0, "holdout": 0, "warnings": []})[1])
        self.assertIn("warning: no holdout", pipeline.choose({"sft": 30, "dpo": 0, "holdout": 2, "warnings": ["no holdout"]})[1])
        self.assertEqual(pipeline.choose({"sft": 30, "dpo": 25, "holdout": 2, "warnings": []}), ("dpo", ""))
        self.assertEqual(pipeline.choose({"sft": 30, "dpo": 5, "holdout": 2, "warnings": []}), ("sft", ""))

    def test_a_run_stops_without_enough_examples_leaves_no_dataset_and_no_rule_changes(self):
        self.feedback({"rating": "good"})
        rules.propose("Give units.")
        run = pipeline.start("abl", worker=lambda rid: pipeline.worker(rid))
        self.assertEqual((run["stage"], run["done"]), ("stopped", ["dataset"]))
        self.assertEqual(rules.state()["rule-1"]["status"], "proposed")
        self.assertIn("No adapter was trained", run["outcome"])
        self.assertEqual(os.listdir(paths.DATASETS), [])
        self.notify.assert_called_once()

    def test_a_full_run_trains_evaluates_and_its_adapter_deploys(self):
        self.enough_feedback()
        run = pipeline.start("abl", worker=lambda rid: pipeline.worker(rid, trainer=fake_trainer(), evaluate=evaluation(True)))
        self.assertEqual((run["stage"], run["done"], run["passed"]), ("done", ["dataset", "train", "eval"], True))
        self.assertEqual(run["artifacts"]["job"], "job-1")
        self.assertEqual(jobs.load("job-1")["method"], "sft")
        self.assertIn("passed its evaluation", run["outcome"])
        self.assertEqual(self.qwen_calls(), ["stop", "start abl"])                   # the GPU was freed and given back
        text = pipeline.status_text(pipeline.status())
        self.assertIn("run-1 for COS: done", text); self.assertIn("✓ eval     passed", text)
        self.assertIn(f"{EXAMPLES} feedback records", text)
        entry = pipeline.deploy_run()
        self.assertEqual(entry["name"], "COS (tuned: run-1)")
        self.assertEqual(pipeline.load("run-1")["deployed"], "run-1")
        with self.assertRaises(ValueError): pipeline.deploy_run()
        deploy.rollback()                                                        # /train undo, then /train deploy again
        self.assertEqual(pipeline.deploy_run("again")["name"], "COS (tuned: again)")

    def test_a_failed_evaluation_is_reported_and_nothing_deploys(self):
        self.enough_feedback()
        run = pipeline.start("abl", worker=lambda rid: pipeline.worker(rid, trainer=fake_trainer(), evaluate=evaluation(False)))
        self.assertEqual((run["stage"], run["passed"]), ("done", False))
        self.assertIn("did not pass its evaluation: preference: 0.4 < 0.55.", run["outcome"])
        with self.assertRaises(ValueError): pipeline.deploy_run()
        self.assertEqual(pipeline.deployable(), [{"id": "run-1", "job": "job-1", "verdict": "failed"}])
        with self.assertRaisesRegex(ValueError, "failed its evaluation: deploy it with --force"):
            pipeline.deploy_run(rid="run-1")

    def test_an_adapter_that_did_not_pass_deploys_when_forced(self):
        self.enough_feedback()
        pipeline.start("abl", worker=lambda rid: pipeline.worker(rid, trainer=fake_trainer(), evaluate=evaluation(False)))
        entry = pipeline.deploy_run("anyway", "run-1", force=True)
        self.assertEqual((entry["name"], entry["gate"], entry["forced"]), ("COS (tuned: anyway)", "failed", True))
        self.assertEqual(pipeline.load("run-1")["deployed"], "anyway")
        self.assertEqual(pipeline.deployable(), [])                             # deployed now: not offered again
        with self.assertRaises(ValueError): pipeline.deploy_run("twice", "run-1", force=True)

    def test_a_run_whose_evaluation_broke_is_offered_as_not_evaluated(self):
        self.enough_feedback()

        def broken(jid, log): raise RuntimeError("the model server did not start")
        run = pipeline.start("abl", worker=lambda rid: pipeline.worker(rid, trainer=fake_trainer(), evaluate=broken))
        self.assertEqual((run["stage"], run["passed"]), ("failed", None))
        self.assertEqual(pipeline.deployable(), [{"id": "run-1", "job": "job-1", "verdict": "not evaluated"}])
        with self.assertRaisesRegex(ValueError, "was not evaluated"): pipeline.deploy_run(rid="run-1")
        self.assertTrue(pipeline.deploy_run(rid="run-1", force=True)["forced"])

    def test_a_failed_step_ends_the_run_with_its_reason(self):
        self.enough_feedback()

        def broken(d, log):
            with open(f"{d}/result.json", "w") as f: json.dump({"ok": False, "error": "CUDA out of memory"}, f)
            return 1
        run = pipeline.start("abl", worker=lambda rid: pipeline.worker(rid, trainer=broken))
        self.assertEqual(run["stage"], "failed")
        self.assertIn("Failed in the train stage: training job-1 failed: CUDA out of memory", run["outcome"])

    def test_status_shows_the_training_step_and_the_time_left(self):
        run = {"id": "run-1", "slot": "abl", "stage": "train", "done": ["dataset"], "alive": True,
               "counts": {"sft": 22, "dpo": 0, "holdout": 2}, "artifacts": {"job": "job-1"}, "detail": "job-1", "outcome": ""}
        os.makedirs(jobs.job_dir("job-1"))
        with open(f"{jobs.job_dir('job-1')}/{pipeline.PROGRESS_FILE}", "w") as f:
            json.dump({"step": 120, "max_steps": 400, "loss": 1.23, "elapsed": 360.0}, f)
        prog = pipeline.progress(run)
        self.assertEqual(prog["left_s"], 840)
        text = pipeline.status_text({"run": run, "progress": prog, "feedback": 3, "waiting": 1, "rules_active": 0,
                                     "rules_proposed": 0, "examples": 4, "deployed": []})
        self.assertIn("→ train    step 120 of 400, loss 1.23, about 14 min left", text)
        self.assertIn("✓ dataset  22 examples, 0 pairs, 2 held back", text)
        self.assertIn("· eval", text)
        self.assertIn("(1 without examples yet:", text)

    def test_cancel_with_nothing_going_is_an_error(self):
        with self.assertRaises(ValueError): pipeline.cancel()

    @unittest.skipIf(cosplat.WINDOWS, "the worker is forked into a session of its own (Linux); Windows ends it at once")
    def test_cancelling_a_training_run_restores_the_server_and_removes_what_it_made(self):
        self.enough_feedback()
        rules.propose("Give units.")
        store.append(paths.SYNTHETIC, {"proposal": "pr-1", "slot": "abl", "prompt": "q", "chosen": "a", "rejected": ""})
        rid = pipeline.start("abl", worker=lambda rid: None)["id"]
        pid = os.fork()
        if pid == 0:                                                     # the worker, in its own session as start makes it
            os.setsid()
            code = 1
            try:
                code = pipeline.worker(rid, trainer=fake_trainer(sleep=30), evaluate=evaluation(True))
            finally:
                os._exit(code)
        with open(os.path.join(pipeline.run_dir(rid), pipeline.PID_FILE), "w") as f: f.write(f"{pid}\n")
        reaped = {}

        def alive(run):
            """The forked worker runs until it exits (reaped here, so it never lingers as a zombie)."""
            if pid in reaped: return False
            done, status = os.waitpid(pid, os.WNOHANG)
            if done: reaped[pid] = status
            return not done
        mock.patch.object(pipeline, "alive", alive).start()
        deadline = time.time() + 20
        while not os.path.exists(f"{jobs.job_dir('job-1')}/{pipeline.PROGRESS_FILE}") and time.time() < deadline:
            time.sleep(0.05)
        self.assertIn("step 5 of 20", pipeline.status_text(pipeline.status()))
        run = pipeline.cancel(wait_s=20)
        self.assertEqual(run["stage"], "cancelled")
        self.assertIn(pid, reaped)                                       # it stopped itself, within the wait
        self.assertEqual(self.qwen_calls(), ["stop", "start abl"])        # the server's profile came back
        self.assertFalse(os.path.exists(jobs.job_dir("job-1")))
        self.assertEqual(os.listdir(paths.DATASETS), [])
        self.assertEqual(rules.state()["rule-1"]["status"], "proposed")  # a run never changes a rule
        self.assertEqual(synth.approved_examples(), 1)                   # the approved examples stay
        with self.assertRaises(ValueError): pipeline.cancel()

    def test_cancel_cleans_up_after_a_dead_worker_and_puts_the_server_back(self):
        rid = pipeline.start("abl", worker=lambda rid: None)["id"]
        os.makedirs(f"{paths.DATASETS}/ds-1"); os.makedirs(jobs.job_dir("job-1")); os.makedirs(paths.ADAPTERS)
        with open(f"{paths.ADAPTERS}/job-1.gguf", "wb") as f: f.write(b"lora")
        run = pipeline.load(rid)
        run.update(stage="eval", artifacts={"activated_rules": [], "dataset": "ds-1", "job": "job-1"})
        pipeline.save(run)
        gone = subprocess.Popen([sys.executable, "-c", ""]); gone.wait()  # a process id that no longer runs
        with open(os.path.join(pipeline.run_dir(rid), pipeline.PID_FILE), "w") as f: f.write(f"{gone.pid}\n")
        with open(paths.PROFILE_STATE, "w") as f: f.write("cand-job-1\n")  # the evaluation's candidate was left running
        run = pipeline.cancel(wait_s=1)
        self.assertEqual(run["stage"], "cancelled")
        self.assertEqual(self.qwen_calls(), ["switch abl"])
        self.assertFalse(os.path.exists(f"{paths.ADAPTERS}/job-1.gguf"))
        self.assertFalse(os.path.exists(f"{paths.DATASETS}/ds-1"))
        self.assertEqual(server.running_profile(), "abl")

    def test_a_worker_whose_run_was_cancelled_before_it_began_does_nothing(self):
        self.enough_feedback()
        rid = pipeline.start("abl", worker=lambda rid: None)["id"]
        run = pipeline.load(rid); run.update(stage="cancelled"); pipeline.save(run)
        self.assertEqual(pipeline.worker(rid, trainer=fake_trainer()), 0)
        self.assertEqual(pipeline.load(rid)["stage"], "cancelled")
        self.assertFalse(os.path.isdir(paths.DATASETS) and os.listdir(paths.DATASETS))   # no dataset was built

    def test_a_worker_that_cannot_start_fails_the_run_instead_of_leaving_it_starting(self):
        with mock.patch.object(pipeline.subprocess, "Popen", side_effect=PermissionError("denied")):
            with self.assertRaisesRegex(RuntimeError, "did not start"): pipeline.start("abl")
        run = pipeline.latest()
        self.assertEqual((run["stage"], run["outcome"]), ("failed", "Failed to start: denied"))
        self.assertIsNone(pipeline.active())

    def test_stopping_the_worker_signals_its_group_on_linux_and_ends_its_process_tree_on_windows(self):
        with mock.patch.object(cosplat, "WINDOWS", False), mock.patch.object(pipeline.os, "killpg", create=True) as killpg, \
                mock.patch.object(pipeline.signal, "SIGKILL", 9, create=True):     # Windows's signal module has none
            pipeline.stop_worker(4321)
            pipeline.stop_worker(4321, force=True)
        self.assertEqual(killpg.call_args_list, [mock.call(4321, signal.SIGTERM), mock.call(4321, 9)])
        with mock.patch.object(cosplat, "WINDOWS", True), mock.patch.object(pipeline.subprocess, "run") as run, \
                mock.patch.object(cosplat, "terminate") as terminate:
            pipeline.stop_worker(4321)                                   # the worker and the trainer it started
        self.assertEqual(run.call_args.args[0], ["taskkill", "/T", "/F", "/PID", "4321"])
        terminate.assert_not_called()
        with mock.patch.object(cosplat, "WINDOWS", True), \
                mock.patch.object(pipeline.subprocess, "run", side_effect=FileNotFoundError("taskkill")), \
                mock.patch.object(cosplat, "terminate") as terminate:
            pipeline.stop_worker(4321)
        terminate.assert_called_once_with(4321, force=True)            # no taskkill: the worker alone

    def test_a_deferred_cancel_needs_no_signal_mask_on_windows(self):
        with mock.patch.object(cosplat, "WINDOWS", True), \
                mock.patch.object(pipeline.signal, "pthread_sigmask", create=True) as mask:
            with pipeline.cancel_deferred(): ran = True
        self.assertTrue(ran)
        mask.assert_not_called()

    def test_the_training_lock_refuses_while_another_worker_trains_and_is_let_go_after(self):
        other = store.try_lock(paths.WORKER_LOCK)                      # a queue worker training now
        self.addCleanup(other.close)
        with self.assertRaisesRegex(RuntimeError, "another training job is running"):
            with pipeline.training_lock(): pass
        other.close()
        with pipeline.training_lock():
            self.assertTrue(jobs.worker_running())                    # a job marked running is really training
        self.assertFalse(store.held(paths.WORKER_LOCK))                # let go when the run's training ends

    def test_a_second_run_is_refused_while_one_is_going(self):
        rid = pipeline.start("abl", worker=lambda rid: None)["id"]
        mock.patch.object(pipeline, "alive", lambda run: run["id"] == rid).start()
        with self.assertRaises(ValueError): pipeline.start("abl", worker=lambda rid: None)


    # Options: evaluate after training, and the policy for deploying an adapter that did not pass
    def settings(self, values):
        """Write the person's Options settings."""
        with open(paths.SETTINGS, "w") as f: json.dump(values, f)

    def test_with_evaluate_after_training_off_the_run_ends_trained_and_its_adapter_asks_before_deploying(self):
        self.settings({"training.evaluate": False})
        self.enough_feedback()
        run = pipeline.start("abl", worker=lambda rid: pipeline.worker(rid, trainer=fake_trainer(),
                                                                      evaluate=mock.Mock(side_effect=AssertionError("not evaluated"))))
        self.assertEqual((run["stage"], run["done"], run.get("passed")), ("done", ["dataset", "train"], None))
        self.assertIn("it was not evaluated (Evaluate after training is off)", run["outcome"])
        self.assertEqual(pipeline.deployable(), [{"id": "run-1", "job": "job-1", "verdict": "not evaluated"}])
        with self.assertRaisesRegex(ValueError, "was not evaluated: deploy it with --force"): pipeline.deploy_run(rid="run-1")

    def test_allow_deploys_an_adapter_that_did_not_pass_without_force_and_block_refuses_it_even_with_force(self):
        self.enough_feedback()
        pipeline.start("abl", worker=lambda rid: pipeline.worker(rid, trainer=fake_trainer(), evaluate=evaluation(False)))
        self.settings({"training.deployUnpassed": "block"})
        with self.assertRaisesRegex(ValueError, "Options blocks deploying"): pipeline.deploy_run(rid="run-1", force=True)
        with self.assertRaisesRegex(ValueError, "Options blocks deploying"): deploy.deploy("job-1", "x", switch=False, force=True)
        self.settings({"training.deployUnpassed": "allow"})
        entry = pipeline.deploy_run(rid="run-1")
        self.assertEqual((entry["gate"], entry["forced"]), ("failed", True))   # still recorded as forced
