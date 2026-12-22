"""The Windows installer's steps (lib/cos_setup/windows.py), run on Linux and Windows against a scratch home folder and
a small repo of fake downloads (file:// URLs with their real sha256), plus parity with the Linux installer's profile
rendering (lib/catalog.sh) where bash is available."""
import hashlib, io, json, os, shutil, subprocess, sys, tempfile, unittest, zipfile
from contextlib import redirect_stdout
from unittest import mock

LIB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(os.path.dirname(LIB))
sys.path.insert(0, LIB)
sys.path.insert(0, os.path.join(REPO, "cartridges", "lib"))
import windows                                                     # noqa: E402
import cosplat                                                     # noqa: E402

VERSIONS = windows.read_env(os.path.join(REPO, "manifests", "versions.env"))


def sha(data):
    """The sha256 of bytes, as the manifests pin it."""
    return hashlib.sha256(data).hexdigest()


def zip_bytes(files):
    """A zip archive holding FILES ({name: text})."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items(): z.writestr(name, text)
    return buf.getvalue()


def quiet(fn, *args, **kw):
    """FN's result, with its progress lines kept off the test output."""
    with redirect_stdout(io.StringIO()):
        return fn(*args, **kw)


class Installer(unittest.TestCase):
    """Each test gets a scratch home and a repo whose templates, pi-agent and cartridges are the real ones."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="cos-setup-test-")
        self.addCleanup(shutil.rmtree, self.tmp)
        self.home = os.path.join(self.tmp, "home")
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(os.path.join(self.repo, "manifests"))
        for d in ("templates", "pi-agent"):
            shutil.copytree(os.path.join(REPO, d), os.path.join(self.repo, d))
        shutil.copy(os.path.join(REPO, "manifests", "versions.env"), os.path.join(self.repo, "manifests"))
        self.paths = windows.layout(self.home, VERSIONS, "x64")
        for d in (self.paths["cache"], self.paths["config"]): os.makedirs(d)

    def serve(self, name, data):
        """A file:// URL for DATA (a fake download) and its sha256."""
        path = os.path.join(self.tmp, "downloads", name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f: f.write(data)
        return "file:" + urllib_path(path), sha(data)

    def test_the_build_suits_the_gpu_and_falls_back_from_cuda_to_vulkan_to_the_cpu(self):
        self.assertEqual(windows.choose_backend("auto", (8192, 581), True), "cuda13")
        self.assertEqual(windows.choose_backend("auto", (8192, 560), True), "cuda12")
        self.assertEqual(windows.choose_backend("auto", None, True), "vulkan")
        self.assertEqual(windows.choose_backend("auto", None, False), "cpu")
        self.assertEqual(windows.choose_backend("cpu", (8192, 581), True), "cpu")         # asked for wins
        self.assertEqual(windows.backend_chain("cuda12"), ["cuda12", "vulkan", "cpu"])
        self.assertEqual(windows.backend_chain("vulkan"), ["vulkan", "cpu"])
        self.assertEqual(windows.backend_chain("cpu"), ["cpu"])

    def test_the_windows_llama_manifest_pins_every_build_for_the_pinned_tag(self):
        rows = windows.read_tsv(os.path.join(REPO, "manifests", "llama-assets-windows.tsv"))
        self.assertEqual({(r[0], r[1]) for r in rows} >= {(f, "x64") for f in ("cpu", "vulkan", "cuda12", "cuda13")}, True)
        for r in rows:
            with self.subTest(file=r[2]):
                self.assertEqual(len(r), 6)
                self.assertIn(f"-{VERSIONS['LLAMA_TAG']}-bin-win-", r[2])
                self.assertRegex(r[3], "^[0-9a-f]{64}$")
                self.assertEqual(r[4] == "-", r[5] == "-")
                self.assertEqual(r[4] != "-", r[0].startswith("cuda"))           # CUDA builds bring their runtime

    def test_a_download_is_kept_only_when_its_sha256_matches(self):
        url, good = self.serve("model.gguf", b"weights")
        dest = os.path.join(self.tmp, "models", "model.gguf")
        quiet(windows.fetch, url, dest, good)
        self.assertEqual(open(dest, "rb").read(), b"weights")
        with mock.patch.object(windows.urllib.request, "urlopen", side_effect=AssertionError("downloaded again")):
            quiet(windows.fetch, url, dest, good)                                 # present and matching: no download
        other = os.path.join(self.tmp, "models", "other.gguf")
        with self.assertRaises(SystemExit) as e:
            quiet(windows.fetch, url, other, "0" * 64)
        self.assertIn("checksum mismatch for other.gguf", str(e.exception))
        self.assertTrue(os.path.isfile(other + ".bad"))
        self.assertFalse(os.path.exists(other))

    def test_llama_cpp_unpacks_the_first_build_that_runs_with_its_cuda_runtime(self):
        tag = VERSIONS["LLAMA_TAG"]
        builds = {"cuda12": zip_bytes({"llama-server.exe": "cuda", "ggml-cuda.dll": "x"}),
                  "cudart": zip_bytes({"cudart64_12.dll": "rt"}),
                  "vulkan": zip_bytes({"llama-server.exe": "vulkan"}), "cpu": zip_bytes({"llama-server.exe": "cpu"})}
        names = {"cuda12": f"llama-{tag}-bin-win-cuda-12.4-x64.zip", "cudart": "cudart-llama-bin-win-cuda-12.4-x64.zip",
                 "vulkan": f"llama-{tag}-bin-win-vulkan-x64.zip", "cpu": f"llama-{tag}-bin-win-cpu-x64.zip"}
        for key, data in builds.items():                          # already downloaded: fetch only checks the hash
            with open(os.path.join(self.paths["cache"], names[key]), "wb") as f: f.write(data)
        rows = [("cuda12", names["cuda12"], sha(builds["cuda12"]), names["cudart"], sha(builds["cudart"])),
                ("vulkan", names["vulkan"], sha(builds["vulkan"]), "-", "-"), ("cpu", names["cpu"], sha(builds["cpu"]), "-", "-")]
        with open(os.path.join(self.repo, "manifests", "llama-assets-windows.tsv"), "w") as f:
            f.write("# flavor arch file sha256 runtime_file runtime_sha256\n")
            for flavor, file, s, rt, rts in rows: f.write("\t".join([flavor, "x64", file, s, rt, rts]) + "\n")
        tried = []
        runs = lambda folder: tried.append(os.path.basename(folder)) or os.path.basename(folder) == "vulkan"
        flavor, folder = quiet(windows.install_llama, self.repo, self.paths, VERSIONS, "x64", "cuda12", runs=runs)
        self.assertEqual((flavor, tried), ("vulkan", ["cuda12", "vulkan"]))
        self.assertEqual(folder, os.path.join(self.paths["llama"], "vulkan"))
        self.assertEqual(open(os.path.join(folder, "llama-server.exe")).read(), "vulkan")
        self.assertTrue(os.path.isfile(os.path.join(self.paths["llama"], "cuda12", "cudart64_12.dll")))
        with self.assertRaises(SystemExit) as e:
            quiet(windows.install_llama, self.repo, self.paths, VERSIONS, "x64", "vulkan", runs=lambda folder: False)
        self.assertIn("no llama.cpp build runs on this machine (vulkan, cpu tried)", str(e.exception))

    def test_models_get_profiles_and_pi_lists_only_the_slots_that_have_one(self):
        url, s = self.serve("small.gguf", b"small model")
        row = ["small", "uabl", "Small test model", "1227", "2000", "25", "ultra-abl/small.gguf", url, s, "generic"]
        tuned = ["tuned", "core", "Tuned test model", "2777", "3700", "32", "tuned.gguf", url, s, "profiles/core"]
        with open(os.path.join(self.repo, "manifests", "models.tsv"), "w") as f:
            f.write("# id slot label size_mib min_vram_mib layers file url sha256 template\n")
            f.write("\t".join(row) + "\n" + "\t".join(tuned) + "\n")
        shutil.copytree(os.path.join(self.repo, "pi-agent"), self.paths["agent"])
        profiles = os.path.join(self.paths["models"], "profiles")
        os.makedirs(profiles)
        with open(os.path.join(profiles, "core.conf"), "w") as f: f.write("model old\n")
        quiet(windows.install_models, self.repo, self.paths, {"core": "skip", "uabl": "small"}, 0, 16384, 6)
        self.assertFalse(os.path.exists(os.path.join(profiles, "core.conf")))             # a skipped slot's is removed
        conf = open(os.path.join(profiles, "uabl.conf"), encoding="utf8").read()
        self.assertIn(f"model {os.path.join(self.paths['models'], 'ultra-abl', 'small.gguf')}\n", conf)
        for line in ("n-gpu-layers 0", "threads 6", "ctx-size 16384"):                  # no GPU: the CPU profile
            self.assertIn(f"\n{line}\n", conf)
        self.assertIn(f"chat-template-file {os.path.join(profiles, 'qwen3.5.jinja')}\n", conf)
        self.assertIn("ctx-checkpoints 12\n", conf)
        self.assertNotIn("@", conf.replace("@SLOT", ""))
        self.assertTrue(os.path.isfile(os.path.join(profiles, "qwen3.5.jinja")))
        models = json.load(open(os.path.join(self.paths["agent"], "models.json"), encoding="utf8"))
        listed = [m["id"] for m in models["providers"]["local"]["models"]]
        self.assertEqual(listed, ["qwen3.5-4b-uabl"])
        self.assertEqual(models["providers"]["local"]["models"][0]["contextWindow"], 16384)
        settings = json.load(open(os.path.join(self.paths["agent"], "settings.json"), encoding="utf8"))
        self.assertIn("local/qwen3.5-4b-uabl", settings["compaction"]["modelOverrides"])
        # with the VRAM the tuned model needs, its tuned profile is used
        quiet(windows.install_models, self.repo, self.paths, {"core": "tuned"}, 8192, 16384, 6)
        core = open(os.path.join(profiles, "core.conf"), encoding="utf8").read()
        self.assertIn("\nn-gpu-layers 999\n", core)
        self.assertIn("\nctx-size 32768\n", core)

    def test_a_dry_run_of_the_models_writes_nothing(self):
        shutil.copy(os.path.join(REPO, "manifests", "models.tsv"), os.path.join(self.repo, "manifests"))
        quiet(windows.install_models, self.repo, self.paths, {"core": "qwen35-4b"}, 0, 16384, 6, dry_run=True)
        self.assertFalse(os.path.exists(self.paths["models"]))

    def test_files_are_copied_and_the_persons_pi_settings_are_kept(self):
        for d in ("cartridges", "bin"):
            os.makedirs(os.path.join(self.repo, d, "lib"))
            with open(os.path.join(self.repo, d, "lib", "a.py"), "w") as f: f.write("x = 1\n")
            os.makedirs(os.path.join(self.repo, d, "lib", "__pycache__"))
        os.makedirs(self.paths["agent"])
        with open(os.path.join(self.paths["agent"], "settings.json"), "w") as f:
            json.dump({"theme": "mine", "defaultProvider": "local"}, f)
        with open(os.path.join(self.paths["agent"], "AGENTS.md"), "w") as f: f.write("my own rule\n")
        quiet(windows.install_files, self.repo, self.paths)
        self.assertTrue(os.path.isfile(os.path.join(self.paths["cartridges"], "lib", "a.py")))
        self.assertFalse(os.path.exists(os.path.join(self.paths["cartridges"], "lib", "__pycache__")))
        self.assertTrue(os.path.isfile(os.path.join(self.paths["bin"], "lib", "a.py")))
        settings = json.load(open(os.path.join(self.paths["agent"], "settings.json"), encoding="utf8"))
        self.assertEqual(settings["theme"], "mine")
        shipped = json.load(open(os.path.join(REPO, "pi-agent", "settings.json"), encoding="utf8"))
        self.assertTrue(set(shipped) <= set(settings))
        rules = open(os.path.join(self.paths["agent"], "AGENTS.md"), encoding="utf8").read()
        self.assertIn("<!-- cos:begin -->", rules)
        self.assertTrue(rules.rstrip().endswith("my own rule"))

    def test_the_env_file_and_launchers_point_at_what_was_installed(self):
        llama = os.path.join(self.paths["llama"], "cpu")
        path = os.path.join(self.paths["config"], "env")
        with open(path, "w", encoding="utf8") as f: f.write(windows.env_text(self.paths, llama, "cpu"))
        env = cosplat.env_file(path)
        self.assertEqual((env["LLAMA_DIR"], env["COS_NODE"], env["COS_AGENT_DIR"], env["COS_TIER"]),
                         (llama, self.paths["node"], self.paths["agent"], "cpu"))
        python = os.path.join(self.paths["venv"], "Scripts", "python.exe")
        cmds = windows.launchers(self.paths, python)
        self.assertEqual(sorted(cmds), ["cos", "cos-job", "cos-train", "qwen-server"])
        self.assertEqual(cmds["cos"], f'@setlocal\r\n@"{python}" "%~dp0cos" %*\r\n')
        train = os.path.join(self.home, ".local", "share", "cartridges", "train")
        self.assertEqual(cmds["cos-train"], f'@setlocal\r\n@cd /d "{train}" && "{python}" -B -m ct.cli %*\r\n')

    def test_choices_come_from_the_command_line_then_the_last_install_then_the_defaults(self):
        self.assertEqual(windows.choices({}, "auto", []), ("auto", {"core": "qwen35-4b"}))
        saved = {"backend": "vulkan", "slots": {"core": "qwen35-9b"}}
        self.assertEqual(windows.choices(saved, "auto", []), ("vulkan", {"core": "qwen35-9b"}))
        self.assertEqual(windows.choices(saved, "cpu", ["core=skip,uabl=qwen35-2b-heretic-uabl"]),
                         ("cpu", {"core": "skip", "uabl": "qwen35-2b-heretic-uabl"}))
        with self.assertRaises(SystemExit):
            windows.choices({}, "auto", ["nope=x"])

    @unittest.skipIf(cosplat.WINDOWS or not shutil.which("bash"), "the Linux installer's shell library needs bash")
    def test_profiles_match_the_linux_installers_for_every_model_and_vram(self):
        root = os.path.join(self.tmp, "root")
        os.makedirs(os.path.join(root, "proc"))
        with open(os.path.join(root, "proc", "meminfo"), "w") as f: f.write("MemTotal: 16000000 kB\n")
        catalogue = windows.read_tsv(os.path.join(REPO, "manifests", "models.tsv"))
        for row in (r for r in catalogue if len(r) >= 10):
            for vram in (0, 2000, 4096, 24000):
                with self.subTest(model=row[0], vram=vram):
                    script = (f'. lib/core.sh; . lib/sys.sh; . lib/catalog.sh; physical_cores() {{ echo 6; }}; '
                              f'render_profile {row[0]} {row[1]} {vram} /m')
                    want = subprocess.run(["bash", "-c", script], cwd=REPO, capture_output=True, text=True,
                                          env={**os.environ, "ENCY_REPO": REPO, "ENCY_ROOT": root}).stdout
                    got = windows.render_profile(REPO, row, row[1], vram, 15625, 6, "/m")
                    self.assertEqual(got, want)


def urllib_path(path):
    """PATH as the path part of a file: URL on this system."""
    import urllib.request
    return urllib.request.pathname2url(path)


if __name__ == "__main__":
    unittest.main()
