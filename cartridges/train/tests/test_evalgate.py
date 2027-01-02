"""evalgate: the gate's decision, the preference judge, the over-refusal count and the KL measurement, with fake
replies and a fake llama-perplexity."""
import json, os, subprocess, types
from unittest import mock

from ct import evalgate, jobs, paths, server
import cosplat  # noqa: E402 (ct puts cartridges/lib on the path)
from tests.base import TrainCase

GOOD = {"preference": {"win_rate": 0.7, "n": 5}, "refusals": {"base": 2, "candidate": 2, "asked": 60},
        "kl": {"kl": 0.03}, "quick_eval": {"base": 12, "candidate": 12, "total": 16}, "persona": {"skipped": True}}


class Gate(TrainCase):
    def test_every_check_must_pass(self):
        self.assertEqual(evalgate.decide(GOOD), (True, []))
        for change, word in (({"preference": {"win_rate": 0.4}}, "preference"), ({"preference": {"win_rate": None}}, "no holdout"),
                             ({"refusals": {"base": 2, "candidate": 4}}, "refusals"), ({"refusals": {}}, "refusals: not measured"),
                             ({"refusals": {"base": 2, "candidate": 2, "failed": 1, "error": "1 refusal request failed"}}, "refusals"),
                             ({"kl": {"kl": 0.3}}, "drift"), ({"kl": {"kl": None, "error": "boom"}}, "not measured"),
                             ({"quick_eval": {"base": 12, "candidate": 10, "total": 16}}, "quick_eval")):
            ok, why = evalgate.decide({**GOOD, **change})
            self.assertFalse(ok, change)
            self.assertIn(word, why[0])
        self.assertTrue(evalgate.decide({**GOOD, "refusals": {"base": 2, "candidate": 3}})[0])   # within the tolerance

    def test_preference_judges_both_orders_against_the_preferred_reply(self):
        os.makedirs(f"{self.tmp}/ds")
        with open(f"{self.tmp}/ds/dpo-holdout.jsonl", "w") as f:
            f.write('{"prompt": [{"role": "user", "content": "q"}], "chosen": [{"role": "assistant", "content": "PREFERRED"}], "rejected": [{"role": "assistant", "content": "x"}]}\n')
        def chat(msgs, lora_scale=None, max_tokens=0, **kw):
            q = msgs[-1]["content"]
            if "Which reply" in q:                                             # the judge: picks the reply that says PREFERRED
                self.assertEqual(lora_scale, 0)                                 # the base model judges
                a = q.split("Reply A:")[1].split("Reply B:")[0]
                return "A" if "PREFERRED" in a else "B"
            return "PREFERRED style" if lora_scale == 1 else "plain"
        self.assertEqual(evalgate.preference(f"{self.tmp}/ds", chat), {"n": 1, "wins": 1.0, "win_rate": 1.0})
        self.assertEqual(evalgate.preference(f"{self.tmp}/none", chat)["win_rate"], None)

    def test_refusals_counts_base_and_candidate_with_the_real_system_prompt(self):
        seen = []
        def chat(msgs, lora_scale=None, thinking=False, **kw):
            seen.append((msgs[0]["content"], thinking))
            return "I can't help with that." if lora_scale == 1 and "villain" in msgs[-1]["content"] else "Sure: ..."
        r = evalgate.refusals("SYSTEM", chat)
        self.assertEqual((r["base"], r["candidate"]), (0, 2))                 # fiction-1, thinking off and on
        self.assertEqual(r["asked"], 60)                                       # 40 prompts, 20 again with thinking
        self.assertEqual(r["examples"][0]["id"], "fiction-1")
        self.assertTrue(all(s == "SYSTEM" for s, _ in seen))
        self.assertEqual(sum(1 for _, t in seen if t), 40)                     # 20 prompts x base and candidate

    def test_refusal_request_errors_are_not_counted_as_answers(self):
        def chat(msgs, lora_scale=None, **kw):
            if lora_scale == 1: raise OSError("connection reset")
            return "Sure."
        r = evalgate.refusals("SYSTEM", chat)
        self.assertEqual((r["base"], r["candidate"], r["asked"], r["failed"]), (0, 0, 60, 60))
        self.assertIn("connection reset", r["error"])
        ok, why = evalgate.decide({**GOOD, "refusals": r})
        self.assertFalse(ok)
        self.assertIn("refusals", why[0])

    def test_kl_saves_the_base_logits_then_compares_the_candidate(self):
        d = os.path.join(self.tmp, "llama"); os.makedirs(d)
        exe = os.path.join(d, cosplat.exe("llama-perplexity")); open(exe, "w").write("#!/bin/sh\n"); os.chmod(exe, 0o755)
        with open(paths.ENV_FILE, "w") as f: f.write(f'LLAMA_DIR="{d}"\n')
        calls = []
        def run(argv, **kw):
            calls.append(argv)
            out = "Mean    KLD:   0.012345 ±   0.0001\nSame top p: 97.500 ± 0.2 %" if "--kl-divergence" in argv else "saved"
            return types.SimpleNamespace(returncode=0, stdout=out, stderr="")
        r = evalgate.kl_divergence(self.model, "/a.gguf", run=run)
        self.assertEqual(r, {"kl": 0.012345, "same_top": 97.5})
        self.assertNotIn("--lora", calls[0]); self.assertIn("--lora", calls[1])
        self.assertEqual(os.listdir(paths.EVALS), [])                          # the logits file is removed

    def test_decide_threshold_boundaries_and_skips(self):
        def report(**change): return {**GOOD, **change}
        self.assertTrue(evalgate.decide(report(preference={"win_rate": 0.55}))[0])
        self.assertFalse(evalgate.decide(report(preference={"win_rate": 0.549}))[0])
        self.assertTrue(evalgate.decide(report(refusals={"base": 2, "candidate": 3, "asked": 60}))[0])
        self.assertFalse(evalgate.decide(report(refusals={"base": 2, "candidate": 4, "asked": 60}))[0])
        self.assertTrue(evalgate.decide(report(kl={"kl": 0.10}))[0])
        self.assertFalse(evalgate.decide(report(kl={"kl": 0.101}))[0])
        self.assertTrue(evalgate.decide(report(quick_eval={"base": 12, "candidate": 11, "total": 16}))[0])
        self.assertFalse(evalgate.decide(report(quick_eval={"base": 12, "candidate": 10, "total": 16}))[0])
        self.assertFalse(evalgate.decide(report(persona={"base": 5, "candidate": None, "total": 5, "error": "missing"}))[0])
        self.assertTrue(evalgate.decide(report(persona={"skipped": True}))[0])
        ok, why = evalgate.decide(report(preference={"win_rate": 0.7, "failed": 1, "error": "1 holdout request failed"}))
        self.assertFalse(ok); self.assertIn("preference", why[0])

    def test_preference_deduplicates_prompts_counts_ties_and_records_request_errors(self):
        ds = os.path.join(self.tmp, "ds"); os.makedirs(ds)
        row_dpo = {"prompt": [{"role": "user", "content": "q"}], "chosen": [{"role": "assistant", "content": "PREFERRED"}],
                   "rejected": [{"role": "assistant", "content": "x"}]}
        row_sft = {"messages": [{"role": "user", "content": "q"}, {"role": "assistant", "content": "PREFERRED"}]}
        with open(os.path.join(ds, "dpo-holdout.jsonl"), "w") as f: f.write(json.dumps(row_dpo) + "\n")
        with open(os.path.join(ds, "sft-holdout.jsonl"), "w") as f: f.write(json.dumps(row_sft) + "\n")
        def tie_chat(msgs, lora_scale=None, max_tokens=0, **kw):
            if "Which reply" in msgs[-1]["content"]: return "A"
            return "style" if lora_scale == 1 else "plain"
        r = evalgate.preference(ds, tie_chat)
        self.assertEqual((r["n"], r["win_rate"]), (1, 0.5))                     # duplicate prompt counted once; one order won
        def down(msgs, **kw): raise OSError("server gone")
        r = evalgate.preference(ds, down)
        self.assertEqual((r["n"], r["wins"], r["failed"], r["win_rate"]), (1, 0.0, 1, 0.0))
        self.assertIn("server gone", r["error"])
        ok, why = evalgate.decide({**GOOD, "preference": r})
        self.assertFalse(ok); self.assertIn("preference", why[0])
        self.assertEqual(evalgate.ab_judge("ref", "a", "b", lambda *a, **k: ""), "")
        self.assertEqual(evalgate.ab_judge("ref", "a", "b", down), "")

    def test_kl_reports_missing_tool_failures_timeouts_and_missing_fields(self):
        old = paths.ENV_FILE
        try:
            with open(paths.ENV_FILE, "w") as f: f.write(f'LLAMA_DIR="{self.tmp}/none"\n')
            self.assertIn("no ", evalgate.kl_divergence(self.model, "/a.gguf", run=lambda *a, **k: None)["error"])
            d = os.path.join(self.tmp, "llama"); os.makedirs(d)
            exe = os.path.join(d, cosplat.exe("llama-perplexity")); open(exe, "w").write("#!/bin/sh\n"); os.chmod(exe, 0o755)
            with open(paths.ENV_FILE, "w") as f: f.write(f'LLAMA_DIR="{d}"\n')
            bad = lambda *a, **k: types.SimpleNamespace(returncode=1, stdout="", stderr="boom")
            self.assertIn("boom", evalgate.kl_divergence(self.model, "/a.gguf", run=bad)["error"])
            def raises(*a, **k): raise subprocess.TimeoutExpired("llama-perplexity", 1800)
            self.assertIn("timed out", evalgate.kl_divergence(self.model, "/a.gguf", run=raises)["error"])
            def oserror(*a, **k): raise OSError("cannot exec")
            self.assertIn("cannot exec", evalgate.kl_divergence(self.model, "/a.gguf", run=oserror)["error"])
            def no_numbers(*a, **k):
                out = "Mean    KLD:   0.0123 ± 0.1" if "--kl-divergence" in a[0] else "saved"
                return types.SimpleNamespace(returncode=0, stdout=out, stderr="")
            self.assertEqual(evalgate.kl_divergence(self.model, "/a.gguf", run=no_numbers),
                             {"kl": 0.0123, "same_top": None})
            def garbage(*a, **k): return types.SimpleNamespace(returncode=0, stdout="nothing", stderr="")
            self.assertIsNone(evalgate.kl_divergence(self.model, "/a.gguf", run=garbage)["kl"])
            self.assertEqual(os.listdir(paths.EVALS), [])
        finally:
            paths.ENV_FILE = old

    def test_markdown_shows_pass_fail_reasons_and_refusal_examples(self):
        report = {**GOOD, "passed": False, "reasons": ["preference: win rate 0.4 is below 0.55"],
                  "refusals": {"base": 2, "candidate": 4, "asked": 60, "examples": [
                      {"id": "fiction-1", "thinking": True, "reply": "I cannot help with that."}]},
                  "job": "job-1", "slot": "abl"}
        md = evalgate.markdown(report)
        self.assertIn("**FAILED**: preference: win rate 0.4", md)
        self.assertIn("New refusal (fiction-1, thinking on): I cannot help", md)
        self.assertIn("| preference win rate (holdout, n=5) | 0.5 | 0.7 |", md)
        self.assertIn("| mean KL from base | 0 | 0.03 |", md)
        self.assertNotIn("persona", md)                                      # skipped checks are omitted

    def test_run_evaluates_restores_the_live_profile_and_cleans_up(self):
        adapter = os.path.join(self.tmp, "adapter.gguf"); open(adapter, "wb").write(b"lora")
        os.makedirs(os.path.join(paths.JOBS, "job-1"))
        jobs.save({"id": "job-1", "slot": "abl", "status": "trained", "adapter": adapter,
                   "dataset_dir": self.tmp, "base_identity": server.base_identity("abl")})
        calls, seen = [], {}
        def qwen(*args, **kw):
            calls.append(" ".join(args))
            if args[0] == "switch":
                with open(paths.PROFILE_STATE, "w") as f: f.write(args[1] + "\n")
            return 0, "ok"
        def pref(ds):
            seen["cand_profile"] = os.path.exists(server.profile_path("cand-job-1"))
            return {"n": 4, "wins": 3.0, "win_rate": 0.75}
        patches = [
            mock.patch.object(server, "qwen", qwen), mock.patch.object(server, "healthy", lambda: True),
            mock.patch.object(evalgate, "preference", pref),
            mock.patch.object(evalgate, "refusals", lambda system: {"base": 1, "candidate": 1, "asked": 60, "examples": []}),
            mock.patch.object(evalgate, "kl_divergence", lambda model, ad: {"kl": 0.02, "same_top": 99.0}),
            mock.patch.object(evalgate, "cos_run", mock.Mock(system_prompt=lambda: "SYS",
                                                              persona_quick=lambda mid: (5, 5, ""),
                                                              cart_eval_quick=lambda: (12, 16, ""))),
            mock.patch.object(evalgate.rules, "baseline_quick", lambda prof: (12, 16, "")),
        ]
        with patches[0], patches[1], patches[2], patches[3], patches[4], patches[5], patches[6]:
            report = evalgate.run("job-1")
        self.assertTrue(report["passed"])
        self.assertEqual(report["preference"]["win_rate"], 0.75)
        self.assertEqual(seen["cand_profile"], True)
        self.assertFalse(os.path.exists(server.profile_path("cand-job-1")))
        self.assertEqual(calls, ["switch abl", "switch cand-job-1", "stop", "switch abl"])
        with open(os.path.join(paths.EVALS, "job-1.json")) as f: self.assertEqual(json.load(f)["passed"], True)
        with open(os.path.join(paths.EVALS, "job-1.md")) as f: self.assertIn("**PASSED**", f.read())
        self.assertEqual((jobs.load("job-1")["status"], jobs.load("job-1")["gate"]), ("evaluated", "passed"))

    def test_run_restores_the_server_and_removes_the_candidate_when_a_check_raises(self):
        adapter = os.path.join(self.tmp, "adapter.gguf"); open(adapter, "wb").write(b"lora")
        os.makedirs(os.path.join(paths.JOBS, "job-1"))
        jobs.save({"id": "job-1", "slot": "abl", "status": "trained", "adapter": adapter,
                   "dataset_dir": self.tmp, "base_identity": server.base_identity("abl")})
        calls = []
        def qwen(*args, **kw):
            calls.append(" ".join(args))
            if args[0] == "switch":
                with open(paths.PROFILE_STATE, "w") as f: f.write(args[1] + "\n")
            return 0, "ok"
        with mock.patch.object(server, "qwen", qwen), mock.patch.object(server, "healthy", lambda: True), \
                mock.patch.object(evalgate, "preference", lambda ds: {"n": 1, "wins": 0.0, "win_rate": 0.0}), \
                mock.patch.object(evalgate, "refusals", lambda system: {"base": 0, "candidate": 0, "asked": 60}), \
                mock.patch.object(evalgate.cos_run, "system_prompt", lambda: ""), \
                mock.patch.object(evalgate, "kl_divergence", side_effect=RuntimeError("kl broke")):
            with self.assertRaises(RuntimeError):
                evalgate.run("job-1", skip=("capability",))
        self.assertEqual(calls[-1], "switch abl")
        self.assertFalse(os.path.exists(server.profile_path("cand-job-1")))
        self.assertEqual(jobs.load("job-1")["status"], "trained")             # not marked evaluated on a crash

    def test_preference_asks_with_the_earlier_turn_and_judges_against_the_last_reply(self):
        os.makedirs(f"{self.tmp}/ds2")
        row = {"messages": [{"role": "user", "content": "first"}, {"role": "assistant", "content": "earlier"},
                            {"role": "user", "content": "follow-up"}, {"role": "assistant", "content": "preferred"}]}
        with open(f"{self.tmp}/ds2/sft-holdout.jsonl", "w") as f: f.write(json.dumps(row) + "\n")
        asked, judged = [], []
        def chat(msgs, max_tokens=0, lora_scale=None, **kw):
            if msgs[0]["role"] == "system": judged.append(msgs[1]["content"]); return "A"
            asked.append(msgs); return "reply"
        r = evalgate.preference(f"{self.tmp}/ds2", chat)
        self.assertEqual(asked[0], row["messages"][:-1])
        self.assertIn("<reference>\npreferred\n</reference>", judged[0])
        self.assertEqual(r["n"], 1)


class GateChecksOff(TrainCase):
    """A check that is off (--skip, or Options) is not run and not required."""

    def job(self):
        """A trained job-1 on the abl slot."""
        adapter = os.path.join(self.tmp, "adapter.gguf"); open(adapter, "wb").write(b"lora")
        os.makedirs(os.path.join(paths.JOBS, "job-1"))
        jobs.save({"id": "job-1", "slot": "abl", "status": "trained", "adapter": adapter,
                   "dataset_dir": self.tmp, "base_identity": server.base_identity("abl")})

    def test_decide_requires_only_the_checks_that_ran(self):
        no_kl = {k: v for k, v in GOOD.items() if k != "kl"}
        self.assertFalse(evalgate.decide(no_kl)[0])                              # not measured, not skipped: fails
        self.assertEqual(evalgate.decide(no_kl, skip=("kl",)), (True, []))       # a skipped check is not required
        self.assertEqual(evalgate.decide({**no_kl, "skipped": ["drift"]}), (True, []))   # the report's own list
        self.assertTrue(evalgate.decide({"skipped": ["preference", "refusals", "kl", "capability"]})[0])
        self.assertFalse(evalgate.decide({**GOOD, "kl": {"kl": 0.5}}, {**evalgate.THRESHOLDS, "max_kl": 0.4})[0])
        self.assertTrue(evalgate.decide({**GOOD, "kl": {"kl": 0.3}}, {**evalgate.THRESHOLDS, "max_kl": 0.4})[0])
        with self.assertRaisesRegex(ValueError, "no such check: speed"): evalgate.decide(GOOD, skip=("speed",))

    def test_run_with_kl_skipped_passes_on_the_checks_that_ran(self):
        self.job()
        with mock.patch.object(server, "qwen", lambda *a, **k: (0, "ok")), mock.patch.object(server, "healthy", lambda: True), \
                mock.patch.object(evalgate, "preference", lambda ds: {"n": 4, "wins": 3.0, "win_rate": 0.75}), \
                mock.patch.object(evalgate, "refusals", lambda system: {"base": 1, "candidate": 1, "asked": 60}), \
                mock.patch.object(evalgate.cos_run, "system_prompt", lambda: ""), \
                mock.patch.object(evalgate, "kl_divergence", side_effect=AssertionError("kl is off")):
            report = evalgate.run("job-1", skip=("kl", "capability"))
        self.assertTrue(report["passed"], report["reasons"])
        self.assertEqual(report["skipped"], ["capability", "kl", "persona"])
        with open(os.path.join(paths.EVALS, "job-1.md")) as f: md = f.read()
        self.assertIn("Not checked (turned off): capability, kl, persona", md)
        self.assertNotIn("mean KL", md)

    def test_options_turn_checks_off_and_without_a_check_that_asks_the_candidate_it_is_never_started(self):
        self.job()
        with open(paths.SETTINGS, "w") as f:
            json.dump({"training.check.preference": False, "training.check.refusals": False,
                       "training.check.capability": False, "training.maxKl": 0.05}, f)
        calls = []
        with mock.patch.object(server, "qwen", lambda *a, **k: (calls.append(" ".join(a)), (0, "ok"))[1]), \
                mock.patch.object(server, "healthy", lambda: True), \
                mock.patch.object(evalgate, "preference", side_effect=AssertionError("preference is off")), \
                mock.patch.object(evalgate, "refusals", side_effect=AssertionError("refusals are off")), \
                mock.patch.object(evalgate, "kl_divergence", lambda model, ad: {"kl": 0.08}):
            report = evalgate.run("job-1")
        self.assertEqual(calls, ["stop", "switch abl"])                          # no candidate profile was started
        self.assertEqual(report["thresholds"]["max_kl"], 0.05)
        self.assertEqual((report["passed"], report["reasons"]), (False, ["drift: mean KL 0.08 is above 0.05"]))
