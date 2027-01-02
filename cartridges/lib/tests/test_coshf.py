"""Tests for coshf and bin/cos-hf against a fake Hugging Face on this machine (no network): search and files as COS
shows them, names that could leave the models folder refused, the token sent to Hugging Face only (not to the host a
download redirects to), a pull in its detached worker, resuming a .part, a sha256 that does not match, too little
disk, cancelling (also a worker ended without a word, as on Windows), and the command line.

Run from cartridges/lib: python3 -m unittest tests.test_coshf
"""
import contextlib, hashlib, http.server, importlib, json, os, shutil, signal, subprocess, sys, tempfile, threading, time, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.dirname(HERE)
REPO_ROOT = os.path.dirname(os.path.dirname(LIB))
BLOB = bytes(range(256)) * 4096                      # 1 MiB: the model file
PART1, PART2 = b"first part " * 1000, b"second part " * 1000


class Fake(http.server.BaseHTTPRequestHandler):
    """A small Hugging Face: the search, one repository's tree, and its files through a redirect to another host."""
    seen = []                                          # (host, path, Authorization, Range) of every request
    slow = False                                       # send the file slowly (for cancel)
    wrong_sha = False

    def log_message(self, *_):
        pass

    def _json(self, value, code=200):
        body = json.dumps(value).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        Fake.seen.append((self.headers.get("Host"), self.path, self.headers.get("Authorization"), self.headers.get("Range"),
                          self.headers.get("User-Agent")))
        port = self.server.server_address[1]
        if self.path.startswith("/api/models?"):
            return self._json([{"id": "org/model-GGUF", "downloads": 5, "likes": 2, "gated": False, "lastModified": "2026-01-01",
                                "gguf": {"total": 4_200_000_000, "architecture": "qwen35", "context_length": 262144},
                                "cardData": {"license": "apache-2.0", "base_model": ["Qwen/Qwen3.5-4B"]}}])
        if self.path.startswith("/api/models/org/model-GGUF/tree/main"):
            sha = hashlib.sha256(BLOB).hexdigest() if not Fake.wrong_sha else "0" * 64
            return self._json([
                {"type": "file", "path": "README.md", "size": 10},
                {"type": "file", "path": "model-Q4.gguf", "size": 133, "lfs": {"oid": sha, "size": len(BLOB)}},
                {"type": "file", "path": "big-00002-of-00002.gguf", "lfs": {"oid": hashlib.sha256(PART2).hexdigest(), "size": len(PART2)}},
                {"type": "file", "path": "big-00001-of-00002.gguf", "lfs": {"oid": hashlib.sha256(PART1).hexdigest(), "size": len(PART1)}},
                {"type": "directory", "path": "sub"}])
        if self.path.startswith("/org/model-GGUF/resolve/main/"):
            name = self.path.rsplit("/", 1)[1]
            self.send_response(302)
            self.send_header("Location", "http://localhost:%d/cdn/%s" % (port, name))   # another host
            self.end_headers()
            return None
        if self.path.startswith("/cdn/"):
            name = self.path[len("/cdn/"):]
            data = {"model-Q4.gguf": BLOB, "big-00001-of-00002.gguf": PART1, "big-00002-of-00002.gguf": PART2}[name]
            start = int(self.headers["Range"].split("=")[1].rstrip("-")) if self.headers.get("Range") else 0
            self.send_response(206 if start else 200)
            self.send_header("Content-Length", str(len(data) - start))
            self.end_headers()
            try:
                for i in range(start, len(data), 65536):
                    self.wfile.write(data[i:i + 65536])
                    if Fake.slow:
                        time.sleep(0.2)
            except (BrokenPipeError, ConnectionResetError):       # a cancelled pull hangs up
                pass
            return None
        return self._json({"error": "not found"}, 404)


class CosHfTest(unittest.TestCase):
    """coshf and cos-hf against the fake."""

    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        cls.server.daemon_threads = True
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.endpoint = "http://127.0.0.1:%d" % cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.env = {"HF_ENDPOINT": self.endpoint, "COS_MODELS_DIR": os.path.join(self.tmp, "models"),
                    "COS_PULLS_DIR": os.path.join(self.tmp, "pulls"), "HF_TOKEN": "secret-token"}
        self.saved = {k: os.environ.get(k) for k in self.env}
        os.environ.update(self.env)                    # the worker is another process: it reads the environment
        sys.path.insert(0, LIB)
        import coshf
        self.hf = importlib.reload(coshf)
        Fake.seen.clear()
        Fake.slow = Fake.wrong_sha = False

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def wait(self, pull_id, until=("done", "failed", "cancelled"), timeout=20):
        """A pull's progress once it reached one of the states."""
        end = time.time() + timeout
        while time.time() < end:
            s = self.hf.read_state(pull_id)
            if s and s["state"] in until:
                return s
            time.sleep(0.05)
        self.fail("the pull did not finish: %s" % self.hf.read_state(pull_id))

    def test_search_and_files_as_cos_shows_them(self):
        found = self.hf.search("qwen 4b", sort="likes")
        self.assertEqual(found, [{"id": "org/model-GGUF", "params": 4_200_000_000, "arch": "qwen35", "context": 262144,
                                  "downloads": 5, "likes": 2, "license": "apache-2.0", "base_model": "Qwen/Qwen3.5-4B",
                                  "gated": False, "updated": "2026-01-01", "trending": 0}])
        host, path, auth, _, agent = Fake.seen[0]
        self.assertIn("search=qwen+4b", path)
        self.assertIn("sort=likes", path)
        self.assertIn("filter=gguf", path)
        self.assertEqual((auth, agent), ("Bearer secret-token", "cos"))
        self.assertRaises(ValueError, self.hf.search, "x", sort="stars")
        files = self.hf.files("org/model-GGUF")
        self.assertEqual([(f["path"], f["size"], len(f["parts"])) for f in files],
                         [("big-00001-of-00002.gguf", len(PART1) + len(PART2), 2), ("model-Q4.gguf", len(BLOB), 1)])
        self.assertEqual([p["path"] for p in files[0]["parts"]], ["big-00001-of-00002.gguf", "big-00002-of-00002.gguf"])

    def test_names_that_could_leave_the_models_folder_are_refused(self):
        for bad in ("../x", "org/..", "/etc/passwd", "org/name/extra", "", "org/ name"):
            self.assertRaises(ValueError, self.hf.check_repo, bad)
        for bad in ("../model.gguf", "a/../../b.gguf", "/abs.gguf", "", "a//b.gguf"):
            self.assertRaises(ValueError, self.hf.check_path, bad)
        self.assertEqual(self.hf.check_path("sub/model-Q4_K_M.gguf"), "sub/model-Q4_K_M.gguf")
        self.assertEqual(self.hf.dest_dir("org/model-GGUF"), os.path.join(self.env["COS_MODELS_DIR"], "hf", "org", "model-GGUF"))
        self.assertRaises(ValueError, self.hf.read_state, "../../x")

    def test_a_pull_downloads_checks_and_renames_and_the_token_never_reaches_the_download_host(self):
        s = self.hf.start_pull("org/model-GGUF", "model-Q4.gguf")
        self.assertEqual(s["state"], "running")
        done = self.wait(s["id"])
        self.assertEqual(done["state"], "done", done.get("error"))
        self.assertEqual(done["done"], len(BLOB))
        path = os.path.join(self.hf.dest_dir("org/model-GGUF"), "model-Q4.gguf")
        with open(path, "rb") as f:
            self.assertEqual(f.read(), BLOB)
        self.assertFalse(os.path.exists(path + ".part"))
        resolve = [r for r in Fake.seen if "/resolve/" in r[1]]
        cdn = [r for r in Fake.seen if r[1].startswith("/cdn/")]
        self.assertEqual(resolve[0][2], "Bearer secret-token")
        self.assertTrue(cdn and all(r[2] is None for r in cdn), cdn)      # not sent to the other host
        self.assertTrue(cdn[0][0].startswith("localhost"))

    def test_a_split_gguf_comes_with_every_part(self):
        done = self.wait(self.hf.start_pull("org/model-GGUF", "big-00001-of-00002.gguf")["id"])
        self.assertEqual(done["state"], "done", done.get("error"))
        dest = self.hf.dest_dir("org/model-GGUF")
        self.assertEqual(sorted(os.listdir(dest)), ["big-00001-of-00002.gguf", "big-00002-of-00002.gguf"])

    def test_an_interrupted_file_resumes_from_its_part(self):
        dest = self.hf.dest_dir("org/model-GGUF")
        os.makedirs(dest)
        with open(os.path.join(dest, "model-Q4.gguf.part"), "wb") as f:
            f.write(BLOB[:300_000])
        done = self.wait(self.hf.start_pull("org/model-GGUF", "model-Q4.gguf")["id"])
        self.assertEqual(done["state"], "done", done.get("error"))
        self.assertIn("bytes=300000-", [r[3] for r in Fake.seen if r[1].startswith("/cdn/")])
        with open(os.path.join(dest, "model-Q4.gguf"), "rb") as f:
            self.assertEqual(f.read(), BLOB)

    def test_a_file_whose_sha256_is_not_hugging_faces_is_deleted(self):
        Fake.wrong_sha = True
        done = self.wait(self.hf.start_pull("org/model-GGUF", "model-Q4.gguf")["id"])
        self.assertEqual(done["state"], "failed")
        self.assertIn("sha256", done["error"])
        self.assertEqual(os.listdir(self.hf.dest_dir("org/model-GGUF")), [])

    def test_too_little_disk_refuses_before_starting(self):
        self.hf._free = lambda dest: 1000
        with self.assertRaises(ValueError) as e:
            self.hf.start_pull("org/model-GGUF", "model-Q4.gguf")
        self.assertIn("not enough disk space", str(e.exception))
        self.assertEqual(self.hf.pulls(), [])
        self.assertRaises(ValueError, self.hf.start_pull, "org/model-GGUF", "missing.gguf")

    def test_cancel_stops_the_worker_and_removes_what_it_fetched(self):
        Fake.slow = True
        s = self.hf.start_pull("org/model-GGUF", "model-Q4.gguf")
        part = os.path.join(self.hf.dest_dir("org/model-GGUF"), "model-Q4.gguf.part")
        end = time.time() + 10
        while not os.path.exists(part) and time.time() < end:
            time.sleep(0.05)
        out = self.hf.cancel(s["id"])
        self.assertEqual(out["state"], "cancelled")
        self.assertFalse(os.path.exists(part))
        self.assertEqual([p["state"] for p in self.hf.pulls()], ["cancelled"])

    @unittest.skipIf(os.name == "nt", "ends the worker with SIGKILL, as Windows's terminate ends it")
    def test_a_worker_ended_without_a_word_is_cancelled_by_cancel(self):
        Fake.slow = True
        s = self.hf.start_pull("org/model-GGUF", "model-Q4.gguf")
        part = os.path.join(self.hf.dest_dir("org/model-GGUF"), "model-Q4.gguf.part")
        end = time.time() + 10
        while not os.path.exists(part) and time.time() < end:
            time.sleep(0.05)

        def kill(pid, force=False):
            """Windows's terminate: the worker ends at once, writing nothing (reaped here, so it is gone)."""
            with contextlib.suppress(ProcessLookupError): os.kill(pid, signal.SIGKILL)
            with contextlib.suppress(ChildProcessError): os.waitpid(pid, 0)
        with mock.patch.object(self.hf.cosplat, "terminate", kill):
            out = self.hf.cancel(s["id"], wait=5.0)
        self.assertEqual(out["state"], "cancelled")                         # not "failed": it was asked for
        self.assertFalse(os.path.exists(part))
        self.assertEqual([p["state"] for p in self.hf.pulls()], ["cancelled"])

    def test_the_command_line(self):
        run = lambda *a: subprocess.run([sys.executable, os.path.join(REPO_ROOT, "bin", "cos-hf"), *a],   # noqa: E731
                                        capture_output=True, text=True, env=os.environ.copy(), timeout=60)
        r = run("files", "org/model-GGUF")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertRegex(r.stdout, r"big-00001-of-00002\.gguf +\d+ MB  \(2 parts\)")
        r = run("search", "--json", "qwen")
        self.assertEqual(json.loads(r.stdout)[0]["id"], "org/model-GGUF")
        r = run("pull", "org/../x", "a.gguf")
        self.assertEqual(r.returncode, 1)
        self.assertIn("not a Hugging Face repository name", r.stderr)
        self.assertEqual(run("pulls").stdout.strip(), "no downloads")


if __name__ == "__main__":
    unittest.main()
