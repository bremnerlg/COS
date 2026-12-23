"""svc: how the helper llama-servers (reranker, query embedder) are started."""
import os, shutil, tempfile, unittest
from unittest import mock

from lk import conf, net, svc
from lk.conf import cosplat


class HelperArgv(unittest.TestCase):
    def setUp(self):
        self.llama = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, self.llama)
        with open(os.path.join(self.llama, cosplat.exe("llama-server")), "wb") as f: f.write(b"the server")
        p = mock.patch.object(conf, "LLAMA", self.llama); p.start(); self.addCleanup(p.stop)

    def test_switching_the_model_leaves_the_helpers_running(self):
        """qwen-server stops the programs whose path starts with LLAMA_DIR/llama; on Windows the helpers' must not."""
        for link in (os.link, mock.Mock(side_effect=OSError)):                      # with hard links, and without
            with mock.patch.object(svc.os, "link", link):
                for _ in range(2): helper = svc.helper_server()
            self.assertEqual(os.path.dirname(helper), self.llama)
            with open(helper, "rb") as f: self.assertEqual(f.read(), b"the server")
            if not cosplat.WINDOWS: return                                          # there the process gets another name
            self.assertFalse(os.path.basename(helper).startswith("llama")); os.remove(helper)

    def test_gpu_helper_uses_the_chosen_device_and_no_prompt_cache(self):
        with mock.patch.object(conf, "LLAMA_DEVICE", "Vulkan1"):
            a = svc.llama_argv("m.gguf", 9932, ["--reranking"], True)
        self.assertEqual(a[a.index("--cache-ram") + 1], "0")
        self.assertEqual(a[a.index("--device") + 1], "Vulkan1")
        self.assertEqual(a[a.index("-ngl") + 1], "99")
        self.assertEqual(a[-1], "--reranking")

    def test_cpu_helper_uses_no_device_at_all(self):
        with mock.patch.object(conf, "LLAMA_DEVICE", "Vulkan1"):
            a = svc.llama_argv("m.gguf", 9933, [], False)
        self.assertEqual(a[a.index("--device") + 1], "none")
        self.assertEqual(a.count("--device"), 1)
        self.assertEqual(a[a.index("-ngl") + 1], "0")
        self.assertEqual(a[a.index("--cache-ram") + 1], "0")


class GpuRoom(unittest.TestCase):
    def test_built_in_graphics_use_free_ram_but_leave_some_to_the_system(self):
        """A reranker on built-in graphics scored 24 passages in 0.25 s, against 6.2 s on the CPU (Core Ultra 7 258V)."""
        with mock.patch.object(conf, "setting", return_value="igpu"):
            for ram, free in ((12000, 12000 - svc.SHARED_SPARE_MIB), (3000, 0)):
                with mock.patch.object(cosplat, "free_ram_mib", return_value=ram): self.assertEqual(svc.free_vram(), free)
        with mock.patch.object(conf, "setting", return_value="cpu"), mock.patch.object(svc.subprocess, "run", side_effect=OSError):
            self.assertEqual(svc.free_vram(), 0)

    def test_need_grows_with_the_model_and_keeps_headroom(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(conf, "MODELS", d):
            with open(os.path.join(d, "r.gguf"), "wb") as f: f.truncate(160 * 2**20)
            self.assertEqual(svc.gpu_need("r.gguf"), 160 + svc.RERANK_WORK_MIB + svc.SPARE_MIB)
            self.assertEqual(svc.gpu_need("missing.gguf"), 300)




class ConversationParked(unittest.TestCase):
    def run_parked(self, saved, body=lambda: None):
        calls = []

        def post(port, path, body, timeout=300):
            calls.append(path.split("action=")[1])
            return {"n_saved": saved} if "save" in path else {"n_restored": saved}
        with mock.patch.object(svc.net, "healthy", return_value=True), mock.patch.object(svc.net, "post", post), \
             mock.patch.object(svc.os, "remove") as rm, self.lock():
            with svc.conversation_parked(): body()
        return calls, rm

    def lock(self):
        d = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(d))
        return mock.patch.object(conf, "PARK_LOCK", os.path.join(d, "park.lock"))

    def test_lookup_prompts_are_cached_only_while_the_conversation_is_saved(self):
        seen = []
        self.run_parked(1200, lambda: seen.append(svc.PARKED["now"]))
        self.run_parked(0, lambda: seen.append(svc.PARKED["now"]))
        self.assertEqual(seen, [True, False])
        self.assertFalse(svc.PARKED["now"])

    def test_lookups_running_together_take_turns(self):
        import threading, time
        calls = []

        def post(port, path, body, timeout=300):
            calls.append(path.split("action=")[1])
            return {"n_saved": 10} if "save" in path else {"n_restored": 10}

        def lookup():
            with svc.conversation_parked(): time.sleep(0.05)
        with mock.patch.object(svc.net, "healthy", return_value=True), mock.patch.object(svc.net, "post", post), \
             mock.patch.object(svc.os, "remove"), self.lock():
            ts = [threading.Thread(target=lookup) for _ in range(2)]
            for t in ts: t.start()
            for t in ts: t.join()
        self.assertEqual(calls, ["save", "restore", "save", "restore"])

    def test_the_conversation_is_saved_before_and_restored_after(self):
        calls, rm = self.run_parked(12049)
        self.assertEqual(calls, ["save", "restore"])
        self.assertTrue(rm.call_args[0][0].startswith(conf.SLOT_DIR))

    def test_an_empty_slot_or_a_server_without_a_save_folder_is_not_restored(self):
        self.assertEqual(self.run_parked(0)[0], ["save"])

    def test_a_failed_or_cancelled_lookup_still_restores(self):
        def boom(): raise SystemExit(143)
        with self.assertRaises(SystemExit):
            self.run_parked(500, boom)


class AuthCache(unittest.TestCase):
    def test_the_server_key_is_cached_until_it_changes_or_disappears(self):
        with tempfile.TemporaryDirectory() as d:
            key = os.path.join(d, "server.key")
            with mock.patch.object(conf, "SERVER_KEY", key):
                self.assertEqual(net.auth(), {})
                with open(key, "w") as f: f.write("first-key")
                self.assertEqual(net.auth(), {"Authorization": "Bearer first-key"})
                with open(key, "w") as f: f.write("second-longer-key")
                self.assertEqual(net.auth(), {"Authorization": "Bearer second-longer-key"})
                os.remove(key)
                self.assertEqual(net.auth(), {})


class PromptCache(unittest.TestCase):
    def profile_env(self, d, name, conf_text=""):
        """Temporary home with qwen-server running profile NAME (and its profile file when conf_text is given)."""
        state = os.path.join(d, ".local/state/qwen-server")
        profiles = os.path.join(d, ".local/share/llm-models/profiles")
        os.makedirs(state, exist_ok=True); os.makedirs(profiles, exist_ok=True)
        with open(os.path.join(state, "profile"), "w") as f: f.write(name + "\n")
        if conf_text:
            with open(os.path.join(profiles, f"{name}.conf"), "w") as f: f.write(conf_text)

    def test_lookup_cache_is_off_for_a_tuned_or_lora_profile_and_for_an_unknown_one(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(conf, "HOME", d), \
             mock.patch.dict(os.environ, {k: v for k, v in os.environ.items() if k != "XDG_STATE_HOME"}, clear=True):
            svc.PARKED["now"] = True
            try:
                self.assertFalse(svc.active_lora())                         # no profile state yet
                self.profile_env(d, "abl", "model /m.gguf\nctx-size 8192\n")
                self.assertFalse(svc.active_lora()); self.assertTrue(svc.cache_prompt())
                self.profile_env(d, "custom", "# comment\nlora /adapter.gguf\n")
                self.assertTrue(svc.active_lora()); self.assertFalse(svc.cache_prompt())
                self.profile_env(d, "tuned-terse")
                self.assertTrue(svc.active_lora()); self.assertFalse(svc.cache_prompt())
            finally:
                svc.PARKED["now"] = False

    def test_chat_requests_never_cache_when_a_lora_profile_is_active(self):
        from lk import llm
        bodies = []
        def post(port, path, body, timeout=300):
            bodies.append(body); return {"usage": {}}
        with tempfile.TemporaryDirectory() as d, mock.patch.object(conf, "HOME", d), \
             mock.patch.dict(os.environ, {k: v for k, v in os.environ.items() if k != "XDG_STATE_HOME"}, clear=True):
            svc.PARKED["now"] = True
            try:
                self.profile_env(d, "abl", "model /m.gguf\n")
                with mock.patch.object(llm.net, "post", post):
                    llm._chat([{"role": "user", "content": "q"}], max_tokens=1)
                self.assertTrue(bodies[-1]["cache_prompt"])
                self.profile_env(d, "tuned-terse")
                with mock.patch.object(llm.net, "post", post):
                    llm._chat([{"role": "user", "content": "q"}], max_tokens=1)
                self.assertIs(bodies[-1]["cache_prompt"], False)
            finally:
                svc.PARKED["now"] = False


class RerankBatches(unittest.TestCase):
    def test_scores_come_back_in_document_order_with_batches_in_flight_together(self):
        from lk import judge

        def post(port, path, body, timeout=300):
            return {"results": [{"index": i, "relevance_score": float(d)} for i, d in reversed(list(enumerate(body["documents"])))]}
        docs = [str(i) for i in range(130)]
        with mock.patch.object(judge.net, "post", post):
            self.assertEqual(judge.rerank("q", docs, batch=48), [float(i) for i in range(130)])


if __name__ == "__main__":
    unittest.main()
