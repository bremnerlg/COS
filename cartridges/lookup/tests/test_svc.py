"""svc: how the helper llama-servers (reranker, query embedder) are started."""
import os, unittest
from unittest import mock

from lk import conf, svc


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

    def test_a_failed_or_cancelled_lookup_still_restores(self):
        def boom(): raise SystemExit(143)
        with self.assertRaises(SystemExit):
            self.run_parked(500, boom)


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
