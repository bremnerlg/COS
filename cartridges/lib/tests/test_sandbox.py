"""sandbox: what a program inside it can and cannot do, with real programs in the real sandbox (bubblewrap on Linux, an
AppContainer on Windows)."""
import json, os, shutil, socket, subprocess, sys, tempfile, time, unittest
from unittest import mock

LIB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, LIB)
import cosplat  # noqa: E402

# Run in the sandbox: whether it can read the clipboard's text, and put text of its own there.
CLIPBOARD_PROBE = """import ctypes
u, k = ctypes.WinDLL('user32'), ctypes.WinDLL('kernel32')
u.GetClipboardData.restype = u.SetClipboardData.restype = k.GlobalAlloc.restype = k.GlobalLock.restype = ctypes.c_void_p
u.SetClipboardData.argtypes, k.GlobalLock.argtypes = [ctypes.c_uint, ctypes.c_void_p], [ctypes.c_void_p]
if not u.OpenClipboard(None): print('read refused write refused'); raise SystemExit
data = 'cos-sandbox-write'.encode('utf-16-le') + bytes(2)
memory = k.GlobalAlloc(2, len(data)); ctypes.memmove(k.GlobalLock(memory), data, len(data)); k.GlobalUnlock(ctypes.c_void_p(memory))
print('read', 'reached' if u.GetClipboardData(13) else 'refused', 'write',
      'reached' if u.EmptyClipboard() and u.SetClipboardData(13, memory) else 'refused')
u.CloseClipboard()
"""

SANDBOX = os.path.join(os.path.dirname(LIB), "bin", "sandbox")
CLIENT = os.path.join(tempfile.gettempdir(), "cos-sandbox-test-python")    # the Windows sandbox's Python, kept between runs


def why_not():
    """Why the sandbox cannot run here, or ""."""
    if cosplat.WINDOWS: return ""
    if not shutil.which("bwrap"): return "bubblewrap is not installed"
    works = subprocess.run(["bwrap", "--ro-bind", "/", "/", "--unshare-all", "true"], capture_output=True).returncode == 0
    return "" if works else "this system does not allow bubblewrap"


@unittest.skipIf(why_not(), why_not())
def clipboard(text=False):
    """This user's clipboard text (None when it holds none); with TEXT, the clipboard set to it first (None empties it)."""
    import ctypes
    u, k = ctypes.WinDLL("user32"), ctypes.WinDLL("kernel32")
    u.GetClipboardData.restype = k.GlobalAlloc.restype = k.GlobalLock.restype = ctypes.c_void_p
    u.SetClipboardData.argtypes, k.GlobalLock.argtypes, k.GlobalUnlock.argtypes = [ctypes.c_uint, ctypes.c_void_p], [ctypes.c_void_p], [ctypes.c_void_p]
    for _ in range(40):                                           # another program may have it open for a moment
        if u.OpenClipboard(None): break
        time.sleep(0.05)
    else:
        raise OSError("the clipboard stays open in another program")
    try:
        if text is not False:
            u.EmptyClipboard()
            if text is not None:
                data = text.encode("utf-16-le") + bytes(2)
                memory = k.GlobalAlloc(2, len(data))
                ctypes.memmove(k.GlobalLock(memory), data, len(data)); k.GlobalUnlock(memory)
                u.SetClipboardData(13, memory)
        h = u.GetClipboardData(13)
        if not h: return None
        try: return ctypes.wstring_at(k.GlobalLock(h))
        finally: k.GlobalUnlock(h)
    finally:
        u.CloseClipboard()


class Sandbox(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.python, cls.env = sys.executable, dict(os.environ)
        if cosplat.WINDOWS:
            import winbox
            cls.env["COS_SANDBOX_PYTHON"] = winbox.make_python(CLIENT, sys.executable, "")
            cls.python = cls.env["COS_SANDBOX_PYTHON"]

    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="cos box ")
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.secret_dir = tempfile.mkdtemp(prefix=".cos-secret-", dir=os.path.expanduser("~"))
        self.addCleanup(shutil.rmtree, self.secret_dir, ignore_errors=True)
        self.secret = os.path.join(self.secret_dir, "secret.txt")
        with open(self.secret, "w") as f: f.write("the secret")

    def run_code(self, code, *args, options=(), work=None, env=None):
        """CODE run by Python in the sandbox"""
        with open(os.path.join(work or self.work, "main.py"), "w", encoding="utf8") as f: f.write(code)
        return subprocess.run([sys.executable, SANDBOX, *options, work or self.work, self.python, "-I", "-X", "utf8", "main.py", *args],
                              capture_output=True, text=True, encoding="utf8", env={**self.env, **(env or {})}, timeout=60)

    def refused(self, code, *args, works_outside=True):
        """CODE prints what it reached: in the sandbox an OSError instead, and outside it something (unless WORKS_OUTSIDE is
        False, for code that would change files or needs the internet)"""
        body = "\n".join("    " + line for line in code.splitlines())
        code = f"import os, socket, sys\ntry:\n{body}\nexcept OSError as e: print('REFUSED')\n"
        r = self.run_code(code, *args)
        self.assertEqual((r.stdout.strip(), r.stderr.strip(), r.returncode), ("REFUSED", "", 0))
        if works_outside:
            out = subprocess.run([sys.executable, "-c", code, *args], capture_output=True, text=True, timeout=60).stdout.strip()
            self.assertNotIn(out, ("", "REFUSED"), "the test itself does not reach it")

    def test_a_program_runs_and_its_output_arguments_and_exit_code_come_back(self):
        r = self.run_code("import sys; print('héllo', sys.argv[1:]); print('err', file=sys.stderr); sys.exit(7)", 'two "words"', "")
        self.assertEqual((r.stdout.strip(), r.stderr.strip(), r.returncode), ("héllo ['two \"words\"', '']", "err", 7))

    def test_the_work_folder_is_writable_and_the_home_folder_is_not_visible(self):
        r = self.run_code("open('out.txt', 'w').write('made inside'); import os; os.mkdir('d'); open('d/x', 'w').close(); print(os.getcwd())")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(os.path.realpath(r.stdout.strip()), os.path.realpath(self.work))
        with open(os.path.join(self.work, "out.txt")) as f: self.assertEqual(f.read(), "made inside")
        self.refused("print(open(sys.argv[1]).read())", self.secret)
        self.refused("print(os.listdir(sys.argv[1]))", self.secret_dir)
        self.refused("open(sys.argv[1], 'a').write('changed')", self.secret, works_outside=False)
        self.refused("print(open(sys.argv[1], 'w'))", os.path.join(self.secret_dir, "new.txt"), works_outside=False)
        self.refused("os.remove(sys.argv[1])", self.secret, works_outside=False)
        with open(self.secret) as f: self.assertEqual(f.read(), "the secret")

    def test_programs_it_starts_are_as_limited_as_itself(self):
        r = self.run_code("import subprocess, sys\np = subprocess.run([sys.executable, '-I', '-c', 'import sys; open(sys.argv[1])', sys.argv[1]],"
                          " capture_output=True, text=True)\nprint(p.returncode, p.stderr.strip().splitlines()[-1].split(':')[0])", self.secret)
        self.assertIn(r.stdout.strip(), ("1 PermissionError", "1 FileNotFoundError"), r.stderr)

    def test_there_is_no_network_not_even_this_computers_own_services(self):
        server = socket.create_server(("127.0.0.1", 0)); self.addCleanup(server.close)
        server.settimeout(0.2)
        connect = "s = socket.create_connection(('127.0.0.1', int(sys.argv[1])), 3); print('connected')"
        self.refused(connect, str(server.getsockname()[1]), works_outside=False)
        with self.assertRaises(TimeoutError): server.accept()
        self.refused(connect, str(server.getsockname()[1]))
        self.refused("socket.create_connection(('1.1.1.1', 53), 3); print('connected')", works_outside=False)
        self.refused("print(socket.getaddrinfo('example.com', 80))", works_outside=False)

    def test_a_service_of_this_user_cannot_be_reached(self):
        name = r"\\.\pipe\cos-sandbox-test" if cosplat.WINDOWS else os.path.join(self.secret_dir, "s")
        listener = cosplat.ipc_listen(name); self.addCleanup(listener.close)
        self.refused("print(open(sys.argv[1], 'r+b', buffering=0))" if cosplat.WINDOWS else
                     "socket.socket(socket.AF_UNIX).connect(sys.argv[1]); print('connected')", name)

    def test_another_sandbox_work_folder_is_closed(self):
        other = tempfile.mkdtemp(prefix="cos other ", dir=self.secret_dir)
        self.assertEqual(self.run_code("open('mine', 'w').write('x')", work=other).returncode, 0)
        self.refused("print(open(sys.argv[1]).read())", os.path.join(other, "mine"))

    def test_a_program_that_does_not_end_is_stopped_with_everything_it_started(self):
        start = time.monotonic()
        r = self.run_code("import subprocess, sys, time\nsubprocess.Popen([sys.executable, '-I', '-c', "
                          "\"import time; time.sleep(4); open('late', 'w')\"])\nprint('started', flush=True)\ntime.sleep(60)", options=("-t", "2"))
        self.assertEqual((r.stdout.strip(), r.returncode), ("started", 124))
        self.assertLess(time.monotonic() - start, 12)
        time.sleep(3)
        self.assertFalse(os.path.exists(os.path.join(self.work, "late")))

    def test_memory_is_limited(self):
        r = self.run_code("try: b = bytearray(700 << 20); print('allocated')\nexcept MemoryError: print('MemoryError')", options=("-m", "400"))
        self.assertEqual(r.stdout.strip(), "MemoryError", r.stderr)

    @unittest.skipUnless(cosplat.WINDOWS, "the Linux sandbox keeps the caller's environment")
    def test_the_environment_holds_nothing_of_the_callers(self):
        r = self.run_code("import json, os; print(json.dumps(dict(os.environ)))", env={"MY_API_KEY": "key"})
        inside = json.loads(r.stdout)
        self.assertNotIn("MY_API_KEY", inside)
        self.assertEqual({os.path.normcase(inside[k]) for k in ("USERPROFILE", "HOME")}, {os.path.normcase(os.path.realpath(self.work))})

    def test_temporary_files_work_and_go_with_the_run(self):
        r = self.run_code("import tempfile\nwith tempfile.TemporaryDirectory() as d: open(d + '/x', 'w').close()\n"
                          "f = tempfile.NamedTemporaryFile(delete=False); f.write(b'x'); print(f.name)")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(r.stdout.strip()))

    @unittest.skipUnless(cosplat.WINDOWS, "Windows' registry, processes, clipboard and scheduled tasks")
    def test_the_rest_of_the_users_session_is_closed(self):
        self.refused("import winreg; print(winreg.EnumValue(winreg.OpenKey(winreg.HKEY_CURRENT_USER, 'Environment'), 0))")
        self.refused("import winreg; winreg.CreateKey(winreg.HKEY_CURRENT_USER, r'Software\\cos-sandbox-test'); print('made')", works_outside=False)
        api = "import ctypes; k = ctypes.WinDLL('kernel32', use_last_error=True); u = ctypes.WinDLL('user32', use_last_error=True)\n"
        failed = "if not {}: raise ctypes.WinError(ctypes.get_last_error())\nprint('reached')"
        self.refused(api + failed.format("k.OpenProcess(0x1000, False, int(sys.argv[1]))"), str(os.getpid()))
        self.refused("import subprocess\nif subprocess.run(['schtasks', '/Query', '/TN', r'\\Microsoft\\Windows\\Defrag\\ScheduledDefrag'], "
                     "capture_output=True).returncode: raise OSError\nprint('reached')", works_outside=False)

    @unittest.skipUnless(cosplat.WINDOWS, "Windows' clipboard")
    def test_the_clipboard_can_be_neither_read_nor_written(self):
        """What was copied stays private, and nothing can be put there to be pasted. Windows still lets the program
        empty the clipboard, so the person's text is put back afterwards."""
        self.addCleanup(clipboard, clipboard())
        self.assertEqual(clipboard("cos-sandbox-test"), "cos-sandbox-test")
        r = self.run_code(CLIPBOARD_PROBE)
        self.assertEqual((r.stdout.split(), r.stderr.strip(), r.returncode), (["read", "refused", "write", "refused"], "", 0))
        self.assertNotEqual(clipboard(), "cos-sandbox-write")

    @unittest.skipUnless(cosplat.WINDOWS, "Windows permissions")
    def test_the_work_folder_keeps_no_permission_of_the_run(self):
        before = subprocess.run(["icacls", self.work], capture_output=True, text=True).stdout
        self.assertEqual(self.run_code("pass").returncode, 0)
        self.assertEqual(subprocess.run(["icacls", self.work], capture_output=True, text=True).stdout, before)

    @unittest.skipUnless(cosplat.WINDOWS, "the installer's check, on Windows")
    def test_the_installers_check_passes_here_and_fails_where_a_program_gets_out(self):
        import winbox
        winbox.check(self.python)
        with mock.patch.object(winbox, "ESCAPES", "print('reached a file of the user')"), self.assertRaisesRegex(OSError, "does not hold: reached a file"):
            winbox.check(self.python)

    def test_a_program_that_cannot_start_is_reported(self):
        r = subprocess.run([sys.executable, SANDBOX, self.work, os.path.join(self.work, "no-such-program")], capture_output=True, text=True, env=self.env)
        self.assertNotEqual(r.returncode, 0); self.assertTrue(r.stderr.strip())


if __name__ == "__main__":
    unittest.main()
