"""evalgate: the gate's decision, the preference judge, the over-refusal count and the KL measurement, with fake
replies and a fake llama-perplexity."""
import os, types

from ct import evalgate, paths
from tests.base import TrainCase

GOOD = {"preference": {"win_rate": 0.7, "n": 5}, "refusals": {"base": 2, "candidate": 2, "asked": 60},
        "kl": {"kl": 0.03}, "quick_eval": {"base": 12, "candidate": 12, "total": 16}, "persona": {"skipped": True}}


class Gate(TrainCase):
    def test_every_check_must_pass(self):
        self.assertEqual(evalgate.decide(GOOD), (True, []))
        for change, word in (({"preference": {"win_rate": 0.4}}, "preference"), ({"preference": {"win_rate": None}}, "no holdout"),
                             ({"refusals": {"base": 2, "candidate": 4}}, "refusals"), ({"refusals": {}}, "refusals: not measured"),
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

    def test_kl_saves_the_base_logits_then_compares_the_candidate(self):
        d = os.path.join(self.tmp, "llama"); os.makedirs(d)
        exe = os.path.join(d, "llama-perplexity"); open(exe, "w").write("#!/bin/sh\n"); os.chmod(exe, 0o755)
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
