"""svc: how the helper llama-servers (reranker, query embedder) are started."""
import os, unittest
from unittest import mock

from lk import conf, net, svc


class HelperArgv(unittest.TestCase):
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
    def test_need_grows_with_the_model_and_keeps_headroom(self):
        import tempfile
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
        import tempfile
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

    def test_a_failed_save_leaves_no_file_and_files_of_lookups_no_longer_running_are_swept(self):
        import tempfile
        d = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(d))
        dead, alive = 2**22 + 7, os.getppid()
        for pid in (dead, alive): open(os.path.join(d, f"lookup-{pid}.bin"), "wb").write(b"x" * 10)
        open(os.path.join(d, "other.bin"), "wb").close()
        own = os.path.join(d, f"lookup-{os.getpid()}.bin")

        def post(port, path, body, timeout=300):
            open(own, "wb").close()                          # the server wrote part of the file, then ran out of room
            raise RuntimeError("Unable to save slot")
        with mock.patch.object(conf, "SLOT_DIR", d), mock.patch.object(svc.net, "healthy", return_value=True), \
             mock.patch.object(svc.cosplat, "pid_alive", lambda p: p == alive), mock.patch.object(svc.net, "post", post), self.lock():
            with svc.conversation_parked(): self.assertFalse(svc.PARKED["now"])
        self.assertEqual(sorted(os.listdir(d)), sorted([f"lookup-{alive}.bin", "other.bin"]))

    def test_a_failed_or_cancelled_lookup_still_restores(self):
        def boom(): raise SystemExit(143)
        with self.assertRaises(SystemExit):
            self.run_parked(500, boom)


class AuthCache(unittest.TestCase):
    def test_the_server_key_is_cached_until_it_changes_or_disappears(self):
        import tempfile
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
        import tempfile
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
        import tempfile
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


class LookupdGone(unittest.TestCase):
    """A lookupd request that finds lookupd gone (it stopped after the lookup checked that it runs) starts it again."""

    class Conn:
        """a connection whose reply is one JSON line"""
        def __init__(self, reply): self.reply, self.sent = reply, b""
        def write(self, b): self.sent += b
        def flush(self): pass
        def readline(self): return self.reply
        def close(self): pass

    def call_with(self, outcomes):
        """net.d.call("search") when connecting gives OUTCOMES in turn (an exception or a connection); (result or the
        exception raised, the number of restarts)"""
        revived, it = [], iter(outcomes)
        def connect(*a):
            o = next(it)
            if isinstance(o, BaseException): raise o
            return o
        net.d._local.f = None
        with mock.patch.object(conf.cosplat, "ipc_connect", connect), mock.patch.object(net.d, "revive", lambda: revived.append(1)):
            try: return net.d.call("search"), len(revived)
            except Exception as e: return e, len(revived)
            finally: net.d._local.f = None

    def test_svc_gives_the_client_its_restart(self):
        self.assertIs(net.d.revive, svc.start_lookupd)

    def test_a_refused_or_missing_socket_restarts_lookupd_and_sends_the_request_again(self):
        for gone in (ConnectionRefusedError(111, "Connection refused"), FileNotFoundError(2, "No such file")):
            r, revived = self.call_with([gone, self.Conn(b'{"ok": 1}\n')])
            self.assertEqual((r, revived), ({"ok": 1}, 1))

    def test_a_timeout_or_a_second_failure_is_raised(self):
        r, revived = self.call_with([TimeoutError("slow")])
        self.assertIsInstance(r, TimeoutError); self.assertEqual(revived, 0)
        r, revived = self.call_with([ConnectionRefusedError(111, "refused"), ConnectionRefusedError(111, "refused")])
        self.assertIsInstance(r, ConnectionRefusedError); self.assertEqual(revived, 1)
        r, revived = self.call_with([self.Conn(b""), self.Conn(b'{"ok": 2}\n')])     # a closed connection: reconnect only
        self.assertEqual((r, revived), ({"ok": 2}, 0))
