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
            self.assertEqual(svc.gpu_need("r.gguf"), 470)
            self.assertEqual(svc.gpu_need("missing.gguf"), 500)


if __name__ == "__main__":
    unittest.main()
