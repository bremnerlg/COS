"""The Windows installer's steps (lib/cos_setup/windows.py), run on Linux and Windows against a scratch home folder and
a small repo of fake downloads (file:// URLs with their real sha256), plus parity with the Linux installer's profile
rendering (lib/catalog.sh) where bash is available."""
import argparse, hashlib, io, json, os, shutil, subprocess, sys, tempfile, time, unittest, zipfile
from contextlib import redirect_stdout
from unittest import mock

LIB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(os.path.dirname(LIB))
sys.path.insert(0, LIB)
sys.path.insert(0, os.path.join(REPO, "cartridges", "lib"))
import windows                                                     # noqa: E402
import cosplat                                                     # noqa: E402

VERSIONS = windows.read_env(os.path.join(REPO, "manifests", "versions.env"))
REMOVE_SECONDS = 10                                                # how long a scratch folder may stay in use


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


def remove_tree(path):
    """Delete a scratch folder. Windows can hold a program for a moment after it ends, so a refusal is retried for
    REMOVE_SECONDS."""
    end = time.monotonic() + REMOVE_SECONDS
    while True:
        try:
            return shutil.rmtree(path)
        except PermissionError:
            if time.monotonic() > end: raise
            time.sleep(0.1)


class Installer(unittest.TestCase):
    """Each test gets a scratch home and a repo whose templates, pi-agent and cartridges are the real ones."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="cos-setup-test-")
        self.addCleanup(remove_tree, self.tmp)
        self.home = os.path.join(self.tmp, "home")
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(os.path.join(self.repo, "manifests"))
        for d in ("templates", "pi-agent"):
            shutil.copytree(os.path.join(REPO, d), os.path.join(self.repo, d))
        shutil.copy(os.path.join(REPO, "manifests", "model-parts.tsv"), os.path.join(self.repo, "manifests"))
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

    def test_a_vulkan_gpu_runs_the_models_with_its_vram_or_half_the_ram_it_shares(self):
        uma = "0.00.161 D ggml_vulkan: {} = {} (driver) | uma: {} | rebar: 1 | fp16: 1\n"
        memory = "  Vulkan{}: {} ({} MiB, {} MiB free)\n"
        arc = uma.format(0, "Intel(R) Arc(TM) 140V GPU (16GB)", 1)
        arc_memory = memory.format(0, "Intel(R) Arc(TM) 140V GPU (16GB)", 18408, 17640)
        card, card_memory = uma.format(1, "AMD Radeon RX 7600", 0), memory.format(1, "AMD Radeon RX 7600", 8176, 7900)
        on = lambda text, flavor="vulkan", nvidia=None, ram=32295: windows.model_device(
            flavor, "folder", nvidia, ram, devices=lambda folder: text)
        head = "Available devices:\n"
        self.assertEqual(on(arc + head + arc_memory), ("Vulkan0", "igpu", 16147))             # half the RAM
        self.assertEqual(on(arc + head + arc_memory, ram=6000), ("Vulkan0", "igpu", 1904))    # 4 GB left to the system
        self.assertEqual(on(arc + card + head + arc_memory + card_memory), ("Vulkan1", "gpu", 8176))    # the card wins
        self.assertEqual(on(head), ("", "cpu", 0))                                            # Vulkan sees no GPU
        self.assertEqual(on(arc + head + arc_memory, flavor="cpu"), ("", "cpu", 0))
        self.assertEqual(on("", flavor="cuda13", nvidia=(8192, 581)), ("", "gpu", 8192))

    def test_a_dry_run_of_the_install_makes_no_folders(self):
        for name in ("llama-assets-windows.tsv", "models.tsv", "lookup-models.tsv"):
            shutil.copy(os.path.join(REPO, "manifests", name), os.path.join(self.repo, "manifests"))
        home = os.path.join(self.tmp, "untouched")
        os.makedirs(home)
        with mock.patch.dict(os.environ, {"HOME": home, "USERPROFILE": home}):
            quiet(windows.main, ["install", "--repo", self.repo, "--cores", "2", "--ram-mib", "8192", "--dry-run"])
        self.assertEqual(os.listdir(home), [])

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
        with mock.patch.object(windows.library.urllib.request, "urlopen", side_effect=AssertionError("downloaded again")):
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

    def test_an_interrupted_llama_cpp_unpack_is_redone_whole(self):
        tag = VERSIONS["LLAMA_TAG"]
        build, runtime = zip_bytes({"llama-server.exe": "cuda"}), b"not a zip: the unpack fails here"
        names = (f"llama-{tag}-bin-win-cuda-12.4-x64.zip", "cudart-llama-bin-win-cuda-12.4-x64.zip")
        for name, data in zip(names, (build, runtime)):
            with open(os.path.join(self.paths["cache"], name), "wb") as f: f.write(data)
        with open(os.path.join(self.repo, "manifests", "llama-assets-windows.tsv"), "w") as f:
            f.write("\t".join(["cuda12", "x64", names[0], sha(build), names[1], sha(runtime)]) + "\n")
        folder = os.path.join(self.paths["llama"], "cuda12")
        with self.assertRaises(zipfile.BadZipFile):
            quiet(windows.install_llama, self.repo, self.paths, VERSIONS, "x64", "cuda12", runs=lambda folder: True)
        self.assertFalse(os.path.exists(folder))                  # not a build without its runtime
        runtime = zip_bytes({"cudart64_12.dll": "rt"})
        with open(os.path.join(self.paths["cache"], names[1]), "wb") as f: f.write(runtime)
        with open(os.path.join(self.repo, "manifests", "llama-assets-windows.tsv"), "w") as f:
            f.write("\t".join(["cuda12", "x64", names[0], sha(build), names[1], sha(runtime)]) + "\n")
        quiet(windows.install_llama, self.repo, self.paths, VERSIONS, "x64", "cuda12", runs=lambda folder: True)
        self.assertEqual(sorted(os.listdir(folder)), ["cudart64_12.dll", "llama-server.exe"])
        self.assertFalse(os.path.exists(folder + ".part"))

    def test_path_has_ignores_case_a_trailing_backslash_and_variables(self):
        if os.name != "nt": self.skipTest("Windows paths")
        os.environ["COS_TEST_HOME"] = r"C:\Users\A B"
        self.addCleanup(os.environ.pop, "COS_TEST_HOME")
        folder = r"C:\Users\A B\.local\bin"
        for value in ("C:\\Windows;c:\\users\\a b\\.local\\bin\\", r"%COS_TEST_HOME%\.local\bin;C:\Windows"):
            self.assertTrue(windows.path_has(value, folder), value)
        self.assertFalse(windows.path_has(r"C:\Windows;;C:\Users\A B\.local", folder))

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

    def test_a_model_in_several_files_is_downloaded_whole_with_its_familys_template(self):
        first, first_sha = self.serve("Qwen4-x-00001-of-00002.gguf", b"part one")
        second, second_sha = self.serve("Qwen4-x-00002-of-00002.gguf", b"part two")
        row = ["big", "core", "Two files", "100", "200", "4", "big/Qwen4-x-00001-of-00002.gguf", first, first_sha, "generic"]
        part = ["big", "50", "big/Qwen4-x-00002-of-00002.gguf", second, second_sha]
        for name, cells in (("models.tsv", row), ("model-parts.tsv", part)):
            with open(os.path.join(self.repo, "manifests", name), "w") as f: f.write("\t".join(cells) + "\n")
        shutil.copytree(os.path.join(self.repo, "pi-agent"), self.paths["agent"])
        with mock.patch.object(windows.library, "check_space") as check:
            windows.check_model_space(self.repo, self.paths, {"core": "big"})
        self.assertEqual(check.call_args[0][1], 150 * windows.library.MIB)
        quiet(windows.install_models, self.repo, self.paths, {"core": "big"}, 8192, 16384, 6)
        folder = os.path.join(self.paths["models"], "big")
        self.assertEqual([open(os.path.join(folder, n), "rb").read() for n in sorted(os.listdir(folder))], [b"part one", b"part two"])
        conf = open(os.path.join(self.paths["models"], "profiles", "core.conf"), encoding="utf8").read()
        self.assertIn(f"chat-template-file {os.path.join(self.paths['models'], 'profiles', 'qwen4.jinja')}\n", conf)
        self.assertTrue(os.path.isfile(os.path.join(self.paths["models"], "profiles", "qwen4.jinja")))

    def test_every_model_part_is_pinned_and_sits_beside_its_models_first_file(self):
        catalogue = {r[0]: r for r in windows.read_tsv(os.path.join(REPO, "manifests", "models.tsv"))}
        for part in windows.read_tsv(os.path.join(REPO, "manifests", "model-parts.tsv")):
            with self.subTest(file=part[2]):
                self.assertEqual(os.path.dirname(part[2]), os.path.dirname(catalogue[part[0]][6]))
                self.assertGreater(int(part[1]), 0)
                self.assertTrue(part[3].startswith("https://") and part[3].endswith(os.path.basename(part[2])))
                self.assertRegex(part[4], "^[0-9a-f]{64}$")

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
        with open(path, "w", encoding="utf8") as f: f.write(windows.env_text(self.paths, llama, "Vulkan1", "igpu", {"data": "D:\\data", "books": "C:\\My Books"}, ""))
        env = cosplat.env_file(path)
        self.assertEqual((env["LLAMA_DIR"], env["LLAMA_DEVICE"], env["COS_NODE"], env["COS_AGENT_DIR"], env["COS_TIER"]),
                         (llama, "Vulkan1", self.paths["node"], self.paths["agent"], "igpu"))
        self.assertEqual((env["LOOKUP_BOOKS"], env["LOOKUP_ZIMS"]), ("C:\\My Books", os.path.join("D:\\data", "kiwix")))
        self.assertEqual(env["LOOKUP_NOTEBOOK"], os.path.join("D:\\data", "COS notebook"))

    def test_voice_is_set_up_when_chosen_and_leaves_pi_when_not(self):
        extension = os.path.join(self.paths["agent"], "extensions", "voice")
        os.makedirs(extension); os.makedirs(self.paths["bin"]); os.makedirs(self.paths["config"], exist_ok=True)
        versions = windows.read_env(os.path.join(REPO, "manifests", "versions.env"))
        exe = os.path.join(self.paths["bin"], "cos-voice.exe")
        with mock.patch.object(windows.library, "install_voice_programs"), mock.patch.object(windows, "fetch") as fetch:
            quiet(windows.install_voice, REPO, self.paths, versions, True)
            self.assertEqual([os.path.basename(c.args[1]) for c in fetch.call_args_list], ["ggml-base.en-q8_0.bin", "ggml-silero-v6.2.0.bin"])
            self.assertIn(exe, windows.launchers(self.paths))
            settings = os.path.join(self.paths["config"], "voice.json")
            with open(settings) as f: self.assertEqual(json.load(f), {"speak": True, "preset": "robot", "wake": True})
            with open(settings, "w") as f: f.write("{}")
            quiet(windows.install_voice, REPO, self.paths, versions, True)
            with open(settings) as f: self.assertEqual(f.read(), "{}")                    # the person's own choices stay
        env = windows.voice_env(REPO, self.paths, versions)
        self.assertIn('VOICE_ESPEAK_DIR="' + self.home, env)
        open(exe, "w").close()
        quiet(windows.install_voice, REPO, self.paths, versions, False)
        self.assertFalse(os.path.exists(extension)); self.assertFalse(os.path.exists(exe))
        self.assertNotIn(exe, windows.launchers(self.paths))

    def test_each_command_is_an_exe_that_runs_the_script_beside_it_and_cos_train_runs_the_cli(self):
        os.makedirs(self.paths["bin"])
        with open(os.path.join(self.paths["bin"], "cos.cmd"), "w") as f: f.write("@old launcher\r\n")
        echo = "import json, sys\nprint(json.dumps({'argv': sys.argv, 'file': __file__}))\n"
        with open(os.path.join(self.paths["bin"], "cos"), "w") as f: f.write(echo)
        ct = os.path.join(self.home, ".local", "share", "cartridges", "train", "ct")
        os.makedirs(ct)
        open(os.path.join(ct, "__init__.py"), "w").close()
        with open(os.path.join(ct, "cli.py"), "w") as f:
            f.write("import json, sys\nif __name__ == '__main__': print(json.dumps({'argv': sys.argv}))\n")
        real = windows.find_console_launcher(self.paths, "x64") if cosplat.WINDOWS else None
        launcher = open(real, "rb").read() if real else b"MZ launcher stand-in\n"
        windows.write_launchers(self.paths, sys.executable, launcher)
        self.assertEqual(sorted(f for f in os.listdir(self.paths["bin"]) if f.endswith(".exe")),
                         sorted([f"{name}.exe" for name in windows.COMMANDS] + ["cos-train.exe"]))
        lookup = os.path.join(self.paths["cartridges"], "lookup", "bin", "lookup")
        with open(lookup, "w") as f: f.write(echo)
        self.assertFalse(os.path.exists(os.path.join(self.paths["bin"], "cos.cmd")))         # the old launcher goes
        exe = os.path.join(self.paths["bin"], "cos.exe")
        data = open(exe, "rb").read()
        self.assertTrue(data.startswith(launcher + b'#!"' + sys.executable.encode() + b'" -X utf8\n'))
        with zipfile.ZipFile(exe) as z:
            self.assertIn("runpy.run_path(script", z.read("__main__.py").decode())
        # Windows runs the .exe itself; elsewhere Python runs its zip, which is what the launcher does
        run = lambda path, *a: json.loads(subprocess.run(([path] if real else [sys.executable, path]) + list(a),
                                                          capture_output=True, text=True, check=True).stdout)
        got = run(exe, "--version", "two words")
        script = os.path.join(self.paths["bin"], "cos")
        self.assertEqual(got, {"argv": [script, "--version", "two words"], "file": script})
        self.assertEqual(run(os.path.join(self.paths["bin"], "cos-train.exe"), "status")["argv"][1:], ["status"])
        self.assertEqual(run(os.path.join(self.paths["cartridges"], "bin", "lookup.exe"), "status")["file"], lookup)

    def test_the_install_command_makes_the_exes_from_pips_launcher(self):
        if not windows.find_console_launcher(self.paths, windows.machine_arch()):
            self.skipTest("this Python's pip has no Windows launchers (Debian's pip leaves them out)")
        others = [s for s in windows.STEPS if s != "launchers"]
        with mock.patch.dict(os.environ, {"HOME": self.home, "USERPROFILE": self.home}):
            quiet(windows.main, ["install", "--repo", self.repo, "--cores", "2", "--ram-mib", "8192",
                                 *[a for s in others for a in ("--skip", s)]])
        exe = os.path.join(self.paths["bin"], "cos.exe")
        launcher = open(windows.find_console_launcher(self.paths, windows.machine_arch()), "rb").read()
        self.assertTrue(open(exe, "rb").read().startswith(launcher + b'#!"'))

    def test_git_bash_is_found_where_pi_looks_and_in_a_per_user_git(self):
        env = {"ProgramFiles": "/pf", "ProgramFiles(x86)": "/pf86", "LOCALAPPDATA": "/lad", "SystemRoot": "/win"}
        files = set()
        find = lambda which=None: windows.find_bash(env, exists=files.__contains__, which=lambda n: which)
        self.assertEqual(find(), (None, False))
        self.assertEqual(find(os.path.join("/win", "System32", "bash.exe")), (None, False))  # WSL's, which Pi skips
        user = os.path.join("/lad", "Programs", "Git", "bin", "bash.exe")
        files.add(user)
        self.assertEqual(find(), (user, True))                    # Pi does not look there: it needs shellPath
        self.assertEqual(find("/msys/bash.exe"), ("/msys/bash.exe", False))
        files.add(os.path.join("/pf86", "Git", "bin", "bash.exe"))
        self.assertEqual(find(), (os.path.join("/pf86", "Git", "bin", "bash.exe"), False))

    def test_pi_is_pointed_at_a_bash_it_would_not_find_unless_the_person_chose_one(self):
        os.makedirs(self.paths["agent"])
        settings = os.path.join(self.paths["agent"], "settings.json")
        with open(settings, "w") as f: json.dump({"theme": "dark"}, f)
        bash = os.path.join(self.tmp, "bash.exe")
        open(bash, "w").close()
        with mock.patch.object(windows, "find_bash", return_value=(bash, True)):
            quiet(windows.install_git_bash, self.paths, True)
        self.assertEqual(json.load(open(settings)), {"theme": "dark", "shellPath": bash})
        mine = os.path.join(self.tmp, "my-bash.exe")
        open(mine, "w").close()
        with open(settings, "w") as f: json.dump({"shellPath": mine}, f)
        with mock.patch.object(windows, "find_bash", return_value=(bash, True)):
            quiet(windows.install_git_bash, self.paths, True)
        self.assertEqual(json.load(open(settings))["shellPath"], mine)
        with mock.patch.object(windows, "find_bash", return_value=(None, False)), \
                mock.patch.object(windows.shutil, "which", return_value=None):
            self.assertIn("winget is not here", run_quiet(windows.install_git_bash, self.paths, True))

    def test_choices_come_from_the_command_line_then_the_last_install_then_the_defaults(self):
        def choose(saved, **given):
            args = dict(backend="auto", model=[], data=None, books=None, archives=None, index=None, voice=None)
            return windows.choices(saved, argparse.Namespace(**{**args, **given}), self.home)
        first = {"backend": "auto", "slots": {"core": "qwen35-4b"}, "data": os.path.join(self.home, "cos-data"), "books": "",
                 "archives": [], "index": False, "voice": False}
        self.assertEqual(choose({}), (first, set()))
        saved = {**first, "backend": "vulkan", "slots": {"core": "qwen35-9b"}, "archives": ["wpn"], "books": self.tmp, "index": True}
        self.assertEqual(choose(saved), (saved, set()))
        got, given = choose(saved, backend="cpu", model=["core=skip,uabl=qwen35-2b-heretic-uabl"], archives=["ee,so", "ham"],
                            books="", index=False, voice=True)
        self.assertEqual(got, {**saved, "backend": "cpu", "slots": {"core": "skip", "uabl": "qwen35-2b-heretic-uabl"},
                               "archives": ["ee", "so", "ham"], "books": "", "index": False, "voice": True})
        self.assertEqual(given, {"slots", "archives", "books", "index", "voice"})
        got, _ = choose(saved, model=["core = qwen35-4b, uabl=qwen35-2b-heretic-uabl,"], archives=["ee, so ,"])  # as typed
        self.assertEqual((got["slots"], got["archives"]), ({"core": "qwen35-4b", "uabl": "qwen35-2b-heretic-uabl"}, ["ee", "so"]))
        for wrong in ({"model": ["nope=x"]}, {"books": os.path.join(self.tmp, "no such folder")}):
            with self.assertRaises(SystemExit): choose({}, **wrong)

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


def run_quiet(fn, *args):
    """FN's progress lines, as one string."""
    out = io.StringIO()
    with redirect_stdout(out): fn(*args)
    return out.getvalue()


def urllib_path(path):
    """PATH as the path part of a file: URL on this system."""
    import urllib.request
    return urllib.request.pathname2url(path)


if __name__ == "__main__":
    unittest.main()
