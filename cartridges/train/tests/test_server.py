"""server: profile rendering, running-profile state, model identity hashing, chat/judge requests and llama_dir."""
import hashlib, json, os, unittest
from unittest import mock

from ct import paths, server                     # ct puts cartridges/lib, and so cosplat, on the path
import cosplat
from tests.base import TrainCase


class Server(TrainCase):
    @unittest.skipIf(cosplat.WINDOWS, "sessions and process groups are Linux's (the fake asks ps for its session)")
    def test_qwen_server_runs_in_a_session_of_its_own(self):
        # a run's worker calls qwen-server; the llama-server it starts must outlive a kill of the worker's group
        with open(paths.QWEN_SERVER, "w") as f: f.write("#!/bin/sh\nps -o sid= -p $$\n")
        code, sid = server.qwen("start", "abl")
        self.assertEqual(code, 0)
        self.assertNotEqual(int(sid), os.getsid(0))

    def test_write_profile_keeps_the_base_and_replaces_an_old_lora_line(self):
        base = server.profile_path("abl")
        with open(base, "w") as f:
            f.write("# description of abl\nmodel /m/base.gguf\nctx-size 8192\ncache-ram 3072\nno-cache-prompt\n"
                    "cache-prompt\nlora /old.gguf\n")
        out = server.write_profile("tuned-test", "abl", "/adapters/job-1.gguf")
        self.assertEqual(out, server.profile_path("tuned-test"))
        with open(out) as f: lines = f.read().splitlines()
        self.assertTrue(lines[0].startswith("# tuned-test: the abl profile with the adapter job-1.gguf"))
        self.assertIn("model /m/base.gguf", lines)
        self.assertIn("ctx-size 8192", lines)
        self.assertEqual([l for l in lines if l.startswith("lora ")], ["lora /adapters/job-1.gguf"])
        # prompt caching is off, and old cache lines are replaced rather than duplicated
        self.assertEqual([l for l in lines if l == "no-cache-prompt"], ["no-cache-prompt"])
        self.assertEqual([l for l in lines if l == "cache-ram 0"], ["cache-ram 0"])
        self.assertNotIn("cache-ram 3072", lines); self.assertNotIn("cache-prompt", lines)
        with open(base, "w") as f: f.write("model /m/base.gguf\nctx-size 8192\n")
        server.write_profile("tuned-no-comment", "abl", "/a.gguf")
        with open(server.profile_path("tuned-no-comment")) as f: body = f.read()
        self.assertIn("# tuned-no-comment:", body); self.assertIn("no-cache-prompt\n", body); self.assertIn("cache-ram 0\n", body)
        with self.assertRaises(FileNotFoundError): server.write_profile("tuned-x", "missing", "/a.gguf")
        with open(server.profile_path("empty"), "w") as f: pass
        with self.assertRaises(FileNotFoundError): server.write_profile("tuned-y", "empty", "/a.gguf")
        self.assertEqual(server.profile_lines("missing"), [])
        self.assertEqual(server.profile_value("abl", "model"), "/m/base.gguf")
        self.assertEqual(server.profile_value("abl", "missing"), "")
        with open(base, "w") as f: f.write("model /m/base.gguf\nctx-size 49152\nubatch-size 256\n")
        server.write_profile("tuned-big", "abl", "/a.gguf")
        big = server.profile_lines("tuned-big")
        self.assertIn("ctx-size 32768", big); self.assertIn("ubatch-size 128", big)

    def test_a_profiles_local_changes_apply_as_qwen_server_applies_them(self):
        with open(server.profile_path("uabl"), "w") as f:
            f.write("# uabl\nmodel /m/base.gguf\nctx-size 24576\nspec-type draft-mtp\n")
        with open(os.path.join(paths.PROFILES, "uabl.local.conf"), "w") as f:
            f.write("# changed in Options\nmodel /m/other.gguf\n!spec-type\nsleep-idle-seconds 600\n")
        self.assertEqual(server.profile_lines("uabl"), ["# uabl", "model /m/other.gguf", "ctx-size 24576", "sleep-idle-seconds 600"])
        self.assertEqual(server.profile_value("uabl", "model"), "/m/other.gguf")      # trained on what is served
        self.assertEqual(server.profile_value("uabl", "spec-type"), "")
        server.write_profile("tuned-local", "uabl", "/a.gguf")
        self.assertIn("model /m/other.gguf", server.profile_lines("tuned-local"))

    def test_running_profile_and_base_identity_errors_and_sha_cache(self):
        with open(paths.PROFILE_STATE, "w") as f: f.write("abl\n")
        self.assertEqual(server.running_profile(), "abl")
        os.remove(paths.PROFILE_STATE)
        self.assertEqual(server.running_profile(), "")
        ident = server.base_identity("abl")
        with open(self.model, "rb") as f: expected = hashlib.sha256(f.read()).hexdigest()
        self.assertEqual(ident["sha256"], expected)
        with open(os.path.join(paths.STATE, "hashes.json")) as f: self.assertIn(expected, f.read())
        with open(self.model, "ab") as f: f.write(b"changed")
        stat = os.stat(self.model)
        os.utime(self.model, (stat.st_atime, stat.st_mtime + 2))
        self.assertNotEqual(server.base_identity("abl")["sha256"], expected)
        with open(server.profile_path("nomain"), "w") as f: f.write("# empty\nctx-size 8192\n")
        with self.assertRaises(FileNotFoundError): server.base_identity("nomain")
        with open(server.profile_path("wrong"), "w") as f: f.write(f"model {self.tmp}/missing.gguf\n")
        with self.assertRaises(FileNotFoundError): server.base_identity("wrong")

    def test_judge_asks_for_yes_or_no_with_the_adapter_scale_and_handles_errors(self):
        seen = []
        def chat(msgs, **kw):
            seen.append((msgs, kw)); return "  Yes, that follows."
        with mock.patch.object(server, "chat", chat):
            self.assertIs(server.judge("Is 2+2=4?"), True)
            self.assertEqual(seen[-1][1]["max_tokens"], 4)
            self.assertIsNone(seen[-1][1]["lora_scale"])
            self.assertIs(server.judge("q", adapter_loaded=True), True)
            self.assertEqual(seen[-1][1]["lora_scale"], 0)
        with mock.patch.object(server, "chat", lambda *a, **k: "No."):
            self.assertIs(server.judge("q"), False)
        with mock.patch.object(server, "chat", side_effect=OSError("down")):
            self.assertIsNone(server.judge("q"))
        with mock.patch.object(server, "chat", lambda *a, **k: ""):
            self.assertIs(server.judge("q"), False)

    def test_llama_dir_reads_the_env_file_and_falls_back(self):
        with open(paths.ENV_FILE, "w") as f:
            f.write('export LLAMA_DIR="~/custom/llama"\n')
        self.assertEqual(server.llama_dir(), os.path.join(paths.HOME, "custom", "llama"))
        with open(paths.ENV_FILE, "w") as f:
            f.write(f"LLAMA_DIR={paths.HOME}/other/llama\n")
        self.assertEqual(server.llama_dir(), os.path.join(paths.HOME, "other", "llama"))
        os.remove(paths.ENV_FILE)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LLAMA_DIR", None)
            self.assertTrue(server.llama_dir().endswith(os.path.join("llama.cpp-b12580", "cuda", "llama-b12580")))

    def test_chat_posts_the_messages_and_reads_the_reply(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *a): pass
            def read(self):
                return json.dumps({"choices": [{"message": {"content": "hello"}}]}).encode()

        captured = []
        def urlopen(req, timeout=None):
            captured.append((req, timeout)); return Response()
        with open(paths.SERVER_KEY, "w") as f: f.write("secret")
        with mock.patch.object(server.urllib.request, "urlopen", urlopen):
            out = server.chat([{"role": "user", "content": "hi"}], max_tokens=7, temperature=0.2,
                              lora_scale=0.5, thinking=True, timeout=3)
        self.assertEqual(out, "hello")
        req, timeout = captured[0]
        self.assertEqual(timeout, 3)
        self.assertEqual(req.get_header("Authorization"), "Bearer secret")
        body = json.loads(req.data)
        self.assertEqual((body["max_tokens"], body["temperature"], body["chat_template_kwargs"]["enable_thinking"]),
                         (7, 0.2, True))
        self.assertEqual(body["lora"], [{"id": 0, "scale": 0.5}])
        self.assertIs(body["cache_prompt"], False)
        with mock.patch.object(server.urllib.request, "urlopen", lambda *a, **k: Response()):
            body_empty = server.chat([{"role": "user", "content": "x"}])
            self.assertEqual(body_empty, "hello")

    def test_running_adapter_and_a_profile_fingerprint_that_follows_its_adapter(self):
        self.assertEqual(server.running_adapter(), "")
        adapter = os.path.join(self.tmp, "a.gguf")
        with open(adapter, "wb") as f: f.write(b"one")
        server.write_profile("tuned-x", "abl", adapter)
        with open(paths.PROFILE_STATE, "w") as f: f.write("tuned-x\n")
        self.assertEqual(server.running_adapter(), adapter)
        before = server.profile_fingerprint("tuned-x")
        self.assertEqual(before, server.profile_fingerprint("tuned-x"))
        with open(adapter, "wb") as f: f.write(b"another adapter")
        self.assertNotEqual(before, server.profile_fingerprint("tuned-x"))
