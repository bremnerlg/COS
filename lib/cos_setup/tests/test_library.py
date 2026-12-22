"""The library's part of the Windows installer (lib/cos_setup/library.py and wizard.py): downloads that continue, whole
and partial archives, disk space, and the questions, with a local web server that breaks connections."""
import hashlib, http.server, io, os, shutil, struct, subprocess, sys, tempfile, threading, unittest, zipfile
from contextlib import redirect_stdout
from unittest import mock

LIB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(os.path.dirname(LIB))
sys.path.insert(0, LIB)
import library, windows, wizard                                    # noqa: E402

KIWIX = windows.read_tsv(os.path.join(REPO, "manifests", "kiwix.tsv"))
MODELS = [r for r in windows.read_tsv(os.path.join(REPO, "manifests", "models.tsv")) if len(r) >= 10]


def zim(size=1000):
    """The bytes of a Kiwix archive of SIZE bytes, whose header names its length."""
    return struct.pack("<I", library.ZIM_MAGIC) + bytes(68) + struct.pack("<Q", size - 16) + b"x" * (size - 80)


class Server(http.server.BaseHTTPRequestHandler):
    """Serves FILES; each connection sends at most LIMIT bytes and then breaks."""
    files, limit, ranges, mirrors = {}, 0, [], {}

    def log_message(self, *args): pass

    def do_GET(self):
        if self.path in self.mirrors:
            self.send_response(302); self.send_header("Location", self.mirrors[self.path][0])
            for m in self.mirrors[self.path]: self.send_header("Link", f"<{m}>; rel=duplicate; pri=1; geo=us")
            self.end_headers(); return
        data = self.files.get(self.path)
        if data is None: self.send_error(404); return
        start = int((self.headers.get("Range") or "bytes=0-").split("=")[1].rstrip("-"))
        if start: self.ranges.append(start)
        if start >= len(data) > 0 and start: self.send_error(416); return
        self.send_response(206 if start else 200)
        self.send_header("Content-Length", str(len(data) - start)); self.end_headers()
        if self.command == "GET": self.wfile.write(data[start:start + self.limit] if self.limit else data[start:])

    do_HEAD = do_GET


class Library(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="cos library ")
        self.addCleanup(shutil.rmtree, self.d)
        Server.files, Server.limit, Server.ranges, Server.mirrors = {}, 0, [], {}
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_address[1]}/"
        p = mock.patch.object(library, "RETRY_S", 0); p.start(); self.addCleanup(p.stop)

    def quiet(self, fn, *args):
        """(FN's result, its progress lines)"""
        out = io.StringIO()
        with redirect_stdout(out): return fn(*args), out.getvalue()

    def fetch(self, name, data, sha=None):
        """The downloaded bytes of NAME, served as DATA."""
        Server.files["/" + name] = data
        dest = os.path.join(self.d, name)
        self.quiet(library.fetch, self.url + name, dest, hashlib.sha256(data).hexdigest() if sha is None else sha)
        with open(dest, "rb") as f: return f.read()

    def test_a_broken_download_continues_until_it_is_whole(self):
        data = os.urandom(5000)
        Server.limit = 900
        self.assertEqual(self.fetch("a.zim", data), data)
        self.assertEqual(Server.ranges, [900, 1800, 2700, 3600, 4500])
        self.assertFalse(os.path.exists(os.path.join(self.d, "a.zim.part")))

    def test_a_later_run_continues_a_partial_download(self):
        data = os.urandom(5000)
        with open(os.path.join(self.d, "b.zim.part"), "wb") as f: f.write(data[:4000])
        self.assertEqual(self.fetch("b.zim", data), data)
        self.assertEqual(Server.ranges, [4000])
        with open(os.path.join(self.d, "c.zim.part"), "wb") as f: f.write(data)       # whole, but never checked
        self.assertEqual(self.fetch("c.zim", data), data)

    def test_a_server_without_the_file_or_that_sends_nothing_stops_the_install(self):
        with self.assertRaises(SystemExit) as e: self.quiet(library.fetch, self.url + "none", os.path.join(self.d, "none"), "0" * 64)
        self.assertIn("404", str(e.exception))
        with mock.patch.object(library, "receive", side_effect=ConnectionResetError("reset")) as receive, \
                self.assertRaises(SystemExit) as e:
            self.quiet(library.fetch, self.url + "x", os.path.join(self.d, "x"), "0" * 64)
        self.assertIn("Run the installer again to continue", str(e.exception))
        self.assertEqual(receive.call_count, library.TRIES)

    def test_the_latest_archive_is_downloaded_once_and_checked(self):
        data, name = zim(), "ham.stackexchange.com_en_all_2026-10.zim"
        listing = "".join(f'<a href="ham.stackexchange.com_en_all_{d}.zim">x</a>' for d in ("2026-02", "2026-10", "2025-12"))
        rows, zims = [["ham", self.url, "ham.stackexchange.com_en_all", "Amateur Radio"]], os.path.join(self.d, "kiwix")
        Server.files = {"/": listing.encode(), "/" + name: data, f"/{name}.sha256": f"{hashlib.sha256(data).hexdigest()}  {name}".encode()}
        plan, _ = self.quiet(library.plan_archives, rows, ["ham"], zims)
        self.assertEqual(plan, [(self.url + name, name, len(data))])
        self.quiet(library.install_archives, plan, zims)
        self.assertEqual(os.listdir(zims), [name])
        plan, out = self.quiet(library.plan_archives, rows, ["ham"], zims)
        self.assertEqual(plan, []); self.assertIn("ok (present)", out)
        with open(os.path.join(zims, name), "wb") as f: f.write(data[:-1])                  # cut short: not present
        self.assertEqual(len(self.quiet(library.plan_archives, rows, ["ham"], zims)[0]), 1)
        with self.assertRaises(SystemExit): self.quiet(library.plan_archives, rows, ["nope"], zims)

    def test_an_archive_comes_from_the_fastest_mirror_and_the_next_one_when_it_fails(self):
        data, url = zim(5000), self.url + "a.zim"
        slow, fast, gone = (self.url + n for n in ("slow/a.zim", "fast/a.zim", "gone/a.zim"))
        Server.files, Server.mirrors = {"/slow/a.zim": data, "/fast/a.zim": data}, {"/a.zim": [slow, gone, fast]}
        self.assertEqual(library.mirrors(url), [slow, gone, fast])
        self.assertEqual(library.mirrors(slow), [])                                     # a server without mirrors
        self.assertGreater(library.speed(fast), 0); self.assertEqual(library.speed(gone), 0)
        with mock.patch.object(library, "speed", {slow: 1, gone: 9, fast: 5}.get):
            order = self.quiet(library.by_speed, url)[0]
            self.assertEqual(order, [gone, fast, slow, url])
        dest = os.path.join(self.d, "a.zim")
        with redirect_stdout(io.StringIO()): library.fetch(url, dest, hashlib.sha256(data).hexdigest(), sources=order)
        self.assertTrue(library.complete_zim(dest))

    def test_downloads_that_would_fill_the_disk_are_refused_before_they_start(self):
        usage = mock.Mock(free=library.KEEP_FREE + 100 * library.GIB)
        with mock.patch.object(library.shutil, "disk_usage", return_value=usage):
            self.quiet(library.check_space, os.path.join(self.d, "not", "yet"), 100 * library.GIB)
            with self.assertRaises(SystemExit) as e: self.quiet(library.check_space, self.d, 101 * library.GIB)
        self.assertIn("not enough disk space", str(e.exception))
        with open(os.path.join(self.d, "m.part"), "wb") as f: f.write(bytes(300))
        self.assertEqual(library.missing_bytes(1000, os.path.join(self.d, "m")), 700)

    def test_the_search_tools_come_from_a_local_build_or_the_pinned_one(self):
        local, bin_dir, cache = (os.path.join(self.d, n) for n in ("build", "bin", "cache"))
        os.makedirs(local)
        self.assertFalse(self.quiet(library.install_lookup_tools, [], "x64", bin_dir, cache)[0])      # none published
        with self.assertRaises(SystemExit): self.quiet(library.install_lookup_tools, [], "x64", bin_dir, cache, local)
        for tool in library.LOOKUP_TOOLS:
            with open(os.path.join(local, tool + ".exe"), "w") as f: f.write("local")
        self.assertTrue(self.quiet(library.install_lookup_tools, [], "x64", bin_dir, cache, local)[0])
        self.assertTrue(library.have_lookup_tools(bin_dir))
        self.assertTrue(self.quiet(library.install_lookup_tools, [], "x64", bin_dir, cache)[0])       # kept
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            for tool in library.LOOKUP_TOOLS: z.writestr(tool + ".exe", "published")
        Server.files["/t.zip"] = buf.getvalue()
        rows = [["x64", "t.zip", self.url + "t.zip", hashlib.sha256(buf.getvalue()).hexdigest()]]
        self.assertTrue(self.quiet(library.install_lookup_tools, rows, "x64", bin_dir, cache)[0])
        with open(os.path.join(bin_dir, "lookupd.exe")) as f: self.assertEqual(f.read(), "published")


class Wizard(unittest.TestCase):
    """The questions, answered from a list."""

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="books "); self.addCleanup(shutil.rmtree, self.d)
        self.choices = {"backend": "auto", "slots": {"core": "qwen35-4b"}, "data": os.path.join(self.d, "data"), "books": "",
                        "archives": [], "index": False, "voice": False}

    def answer(self, answers, given=()):
        """The choices after ANSWERS (every one is used)."""
        left = list(answers)
        with redirect_stdout(io.StringIO()):
            out = wizard.run(self.choices, set(given), MODELS, KIWIX, 16000, read=lambda question: left.pop(0))
        self.assertEqual(left, [])
        return out

    def test_nobody_is_asked_when_input_is_the_null_device_or_a_pipe(self):
        ask = [sys.executable, "-c", "import sys; sys.path.insert(0, sys.argv[1]); import wizard; print(wizard.person_present())", LIB]
        for stdin in (subprocess.DEVNULL, subprocess.PIPE):
            self.assertEqual(subprocess.run(ask, stdin=stdin, capture_output=True, text=True).stdout.strip(), "False")

    def test_enter_keeps_the_current_choices(self):
        out = self.answer(["", "", "", "", "", "q", "", "", ""])
        self.assertEqual(out, {**self.choices, "slots": {"core": "qwen35-4b", "fast": "skip", "abl": "skip", "uabl": "skip"}})

    def test_every_choice_can_be_made(self):
        out = self.answer(["1", "1", "1", "2", os.path.join(self.d, "library"), "q", "wpn nope", "wpn, so", os.path.join(self.d, "none"),
                           f'"{self.d}"', "y", "maybe", "yes"])
        self.assertEqual(out["slots"], {"core": "qwen35-4b", "fast": "qwen35-4b-mtp", "abl": "qwen35-4b-heretic", "uabl": "qwen35-4b-heretic-zuzett"})
        self.assertEqual((out["data"], out["archives"], out["books"], out["index"], out["voice"]),
                         (os.path.join(self.d, "library"), ["wpn", "so"], self.d, True, True))

    def test_what_the_command_line_gave_is_not_asked(self):
        self.assertEqual(self.answer([], ("slots", "data", "books", "archives", "index", "voice")), self.choices)


if __name__ == "__main__":
    unittest.main()
