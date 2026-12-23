"""Tests for cosplat, run on Linux and Windows alike: python -m unittest discover -s tests -t . (in cartridges/lib)."""
import os, shutil, subprocess, sys, tempfile, threading, time, unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import cosplat  # noqa: E402

ODD_NAME = "dir with spaces é"     # every path test runs under a folder name with a space and a non-ASCII letter
WAIT_SECONDS = 10                  # the longest a test waits for a child process to start or stop
# a child that holds a lock until it is killed, then reports whether it got it; argv: cosplat folder, lock file
HOLD_LOCK = ("import sys, time; sys.path.insert(0, sys.argv[1]); import cosplat\n"
             "fh = open(sys.argv[2], 'a')\n"
             "print('locked' if cosplat.lock_file(fh, blocking=False) else 'busy', flush=True)\n"
             "time.sleep(60)\n")


def wait_until(check):
    """Poll check() until it is true or WAIT_SECONDS pass; returns its last value."""
    end = time.time() + WAIT_SECONDS
    while time.time() < end:
        if check():
            return True
        time.sleep(0.05)
    return check()


class CosplatTest(unittest.TestCase):
    """cosplat's functions against real files and processes."""

    def setUp(self):
        """A fresh temporary folder with an awkward name for each test."""
        self.tmp = tempfile.mkdtemp()
        self.dir = os.path.join(self.tmp, ODD_NAME)
        os.makedirs(self.dir)
        self.lib = os.path.dirname(os.path.abspath(cosplat.__file__))

    def tearDown(self):
        """Remove the temporary folder."""
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_env_file_reads_only_key_value_lines(self):
        """Quoted and bare values are read; comments, lowercase keys and shell code are not."""
        path = os.path.join(self.dir, "env")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write('# comment\nLLAMA_DIR="C:\\Users\\é x\\llama"\nQWEN_PORT=9931\nlower="no"\n$(rm -rf /)\n')
        self.assertEqual(cosplat.env_file(path), {"LLAMA_DIR": "C:\\Users\\é x\\llama", "QWEN_PORT": "9931"})
        self.assertEqual(cosplat.env_file(os.path.join(self.dir, "missing")), {})

    def test_setting_prefers_environment_then_file_then_default(self):
        """The environment wins over the env file, which wins over the default; empty values count as unset."""
        path = os.path.join(self.dir, "env")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write('COS_A="file"\nCOS_B="file"\n')
        with mock.patch.dict(os.environ, {"COS_A": "env", "COS_B": ""}):
            self.assertEqual(cosplat.setting("COS_A", "d", path), "env")
            self.assertEqual(cosplat.setting("COS_B", "d", path), "file")
            self.assertEqual(cosplat.setting("COS_C", "d", path), "d")

    def test_lock_is_exclusive_across_processes_and_released_by_unlock(self):
        """A second process cannot take a held lock; it can once the holder unlocks."""
        path = os.path.join(self.dir, "lock")
        fh = open(path, "a")
        self.addCleanup(fh.close)
        self.assertTrue(cosplat.lock_file(fh, blocking=False))

        def other():
            p = subprocess.run([sys.executable, "-c", HOLD_LOCK.replace("time.sleep(60)", ""), self.lib, path],
                               capture_output=True, text=True, timeout=WAIT_SECONDS)
            return p.stdout.strip()

        self.assertEqual(other(), "busy")
        cosplat.unlock_file(fh)
        self.assertEqual(other(), "locked")

    def test_lock_is_released_when_the_holder_is_killed(self):
        """A killed holder never leaves a stale lock behind."""
        path = os.path.join(self.dir, "lock")
        p = subprocess.Popen([sys.executable, "-c", HOLD_LOCK, self.lib, path], stdout=subprocess.PIPE, text=True)
        self.addCleanup(p.stdout.close)
        self.addCleanup(p.kill)
        self.assertEqual(p.stdout.readline().strip(), "locked")
        fh = open(path, "a")
        self.addCleanup(fh.close)
        self.assertFalse(cosplat.lock_file(fh, blocking=False))
        p.kill()
        p.wait(WAIT_SECONDS)
        self.assertTrue(wait_until(lambda: cosplat.lock_file(fh, blocking=False)))

    def test_detached_process_is_alive_until_terminated(self):
        """spawn_detached starts a process pid_alive sees; terminate(force) ends it."""
        p = cosplat.spawn_detached([sys.executable, "-c", "import time; time.sleep(60)"])
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        self.assertTrue(cosplat.pid_alive(p.pid))
        self.assertTrue(cosplat.terminate(p.pid, force=True))
        p.wait(WAIT_SECONDS)
        self.assertTrue(wait_until(lambda: not cosplat.pid_alive(p.pid)))
        self.assertFalse(cosplat.pid_alive(0))

    def test_a_program_out_of_time_is_ended_with_the_programs_it_started(self):
        marker = os.path.join(self.tmp, "child.pid")
        child = f"import os, time; open({marker!r}, 'w').write(str(os.getpid())); time.sleep(60)"
        parent = f"import subprocess, sys, time; subprocess.Popen([sys.executable, '-c', {child!r}]); time.sleep(60)"
        t0 = time.monotonic()
        self.assertIsNone(cosplat.run_bounded([sys.executable, "-c", parent], 3))
        self.assertLess(time.monotonic() - t0, 30)
        child_pid = int(open(marker).read())
        self.assertTrue(wait_until(lambda: not cosplat.pid_alive(child_pid)))
        self.assertEqual(cosplat.run_bounded([sys.executable, "-c", "raise SystemExit(3)"], 30), 3)

    def test_a_process_that_ended_is_not_alive_before_it_is_reaped(self):
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        self.addCleanup(p.wait)
        self.assertTrue(cosplat.pid_alive(p.pid))
        p.kill()                                     # not waited for: on Linux a zombie until p.wait() reaps it
        self.assertTrue(wait_until(lambda: not cosplat.pid_alive(p.pid)))

    def test_command_line_shows_a_programs_flags(self):
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "--api-key-file", ODD_NAME])
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        line = cosplat.command_line(p.pid)
        self.assertIn("--api-key-file", line)
        self.assertIn(ODD_NAME, line)
        p.kill(); p.wait()
        self.assertIsNone(cosplat.command_line(p.pid))

    def test_pids_by_program_finds_a_program_by_its_folder(self):
        """A program started from a folder is found by that folder's path, and not by another one."""
        if cosplat.WINDOWS:
            prog = os.path.join(self.dir, "fakeprog.exe")
            shutil.copy(os.path.join(os.environ["SystemRoot"], "System32", "ping.exe"), prog)
            argv = [prog, "-n", "60", "127.0.0.1"]
        else:
            prog = os.path.join(self.dir, "fakeprog")
            os.symlink(sys.executable, prog)
            argv = [prog, "-c", "import time; time.sleep(60)"]
        p = subprocess.Popen(argv, stdout=subprocess.DEVNULL)
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        self.assertTrue(wait_until(lambda: p.pid in cosplat.pids_by_program(os.path.join(self.dir, "fake"))))
        self.assertNotIn(p.pid, cosplat.pids_by_program(os.path.join(self.tmp, "elsewhere")))

    def test_private_dir_is_made_private_and_refuses_shared_folders(self):
        """A new folder is made; on Linux it is mode 700 and a folder open to others is refused."""
        path = os.path.join(self.dir, "run")
        self.assertEqual(cosplat.private_dir(path), path)
        self.assertTrue(os.path.isdir(path))
        if not cosplat.WINDOWS:
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o700)
            shared = os.path.join(self.dir, "shared")
            os.makedirs(shared)
            os.chmod(shared, 0o755)
            with self.assertRaises(OSError):
                cosplat.private_dir(shared)

    def test_runtime_and_ipc_names_follow_the_system(self):
        """Linux uses XDG_RUNTIME_DIR sockets; Windows uses LOCALAPPDATA and per-user named pipes."""
        if cosplat.WINDOWS:
            self.assertTrue(cosplat.runtime_base().endswith(os.path.join("cos", "run")))
            self.assertRegex(cosplat.ipc_address("lookupd"), r"^\\\\\.\\pipe\\cos-lookupd-[A-Za-z0-9_-]+$")
            self.assertEqual(cosplat.exe("llama-server"), "llama-server.exe")
            self.assertTrue(cosplat.venv_python().endswith(os.path.join("Scripts", "python.exe")))
        else:
            with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": self.dir}):
                self.assertEqual(cosplat.ipc_address("lookupd"), os.path.join(self.dir, "lookupd.sock"))
            with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": ""}):
                self.assertEqual(cosplat.runtime_base(), f"/tmp/cos-{os.getuid()}")
            self.assertEqual(cosplat.exe("llama-server"), "llama-server")

    def test_a_service_answers_each_client_and_the_client_reads_to_the_end(self):
        """ipc_listen and ipc_connect: a request, an answer larger than a pipe's buffer, then the end of the file."""
        address = cosplat.ipc_address("test-" + str(os.getpid())) if cosplat.WINDOWS else os.path.join(self.dir, "t.sock")
        with self.assertRaises(OSError): cosplat.ipc_connect(address, 1)
        listener = cosplat.ipc_listen(address)
        try:
            with self.assertRaises(TimeoutError): listener.accept(0.05)

            def answer():
                conn = listener.accept(WAIT_SECONDS)
                conn.sendall(conn.recv(100).upper() * 40000)
                conn.close()
            for _ in range(2):
                threading.Thread(target=answer, daemon=True).start()
                client = cosplat.ipc_connect(address, WAIT_SECONDS)
                client.write(b"hello\n"); client.flush()
                lines = 0
                while line := client.readline():
                    self.assertEqual(line, b"HELLO\n"); lines += 1
                self.assertEqual(lines, 40000)
                client.close()
            if cosplat.WINDOWS:                                   # the name is taken; on Linux the newer one takes over
                with self.assertRaises(OSError): cosplat.ipc_listen(address)
        finally:
            listener.close()

    @unittest.skipUnless(cosplat.WINDOWS, "a Unix socket queues its clients")
    def test_a_client_waits_while_the_pipe_is_busy(self):
        """A pipe with one end, which a client has taken: the next client waits until there is a second end."""
        pipe = cosplat._PipeListener.__new__(cosplat._PipeListener)                 # without its thread, which adds ends at once
        pipe.address = cosplat.ipc_address("busy-" + str(os.getpid()))
        ends, clients = [pipe._instance(first=True)], []
        clients.append(cosplat.ipc_connect(pipe.address, WAIT_SECONDS))
        with self.assertRaises(OSError) as busy: cosplat.ipc_connect(pipe.address, 0.1)
        self.assertEqual(busy.exception.winerror, cosplat._ERROR_PIPE_BUSY)
        waiting = threading.Thread(target=lambda: clients.append(cosplat.ipc_connect(pipe.address, WAIT_SECONDS)))
        waiting.start(); time.sleep(0.2); self.assertEqual(len(clients), 1)
        ends.append(pipe._instance())
        waiting.join(WAIT_SECONDS); self.assertEqual(len(clients), 2)
        for client in clients: client.close()
        for end in ends: cosplat._pipe_api().CloseHandle(end)

    @unittest.skipUnless(cosplat.WINDOWS, "consoles are a Windows matter")
    def test_programs_a_detached_program_starts_share_its_hidden_console(self):
        """A console program started from a background job gets the job's own console, so no window opens."""
        out = os.path.join(self.dir, "windows.txt")
        ask = "import ctypes; k = ctypes.windll.kernel32; print(k.GetConsoleCP() != 0, bool(ctypes.windll.user32.IsWindowVisible(k.GetConsoleWindow())))"
        job = f"import subprocess, sys; subprocess.run([sys.executable, '-c', {ask!r}], stdout=open(sys.argv[1], 'w'))"
        p = cosplat.spawn_detached([sys.executable, "-c", job, out])
        self.assertEqual(p.wait(WAIT_SECONDS), 0)
        self.assertEqual(open(out).read().split(), ["True", "False"])

    def test_toast_xml_escapes_text_and_offers_the_file(self):
        """Markup in a title or answer cannot change the toast; the button opens the file's URI."""
        xml = cosplat.toast_xml('<b>"x"</b> & y', "it's", os.path.join(self.dir, "a.md"))
        self.assertIn("&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; y", xml)
        self.assertIn("it&apos;s", xml)
        self.assertIn('activationType="protocol"', xml)
        self.assertIn("file:///", xml)
        self.assertNotIn("<actions>", cosplat.toast_xml("t", "b"))

    def test_free_ram_is_a_positive_number(self):
        """The system reports some free memory."""
        self.assertGreater(cosplat.free_ram_mib(), 0)

    def test_long_work_keeps_windows_awake_only_on_mains_power(self):
        """The request goes to Windows on mains power (power[0] 1) or an unknown power state (255), and is not made on
        battery power (0)."""
        if not cosplat.WINDOWS: self.assertFalse(cosplat.stay_awake()); return
        import ctypes
        for line_status in (1, 255, 0):
            k = mock.MagicMock()
            k.GetSystemPowerStatus.side_effect = lambda power: power.__setitem__(0, line_status) or 1
            k.SetThreadExecutionState.return_value = 0x80000000
            awake = line_status != 0
            with mock.patch.object(ctypes, "WinDLL", return_value=k): self.assertEqual(cosplat.stay_awake(), awake)
            self.assertEqual([c.args[0] for c in k.SetThreadExecutionState.call_args_list], [0x80000001] if awake else [])

    def test_path_list_uses_the_system_separator(self):
        """Empty entries are left out."""
        self.assertEqual(cosplat.path_list("a", "", "b"), "a" + os.pathsep + "b")

    def test_low_priority_runs_the_same_program_more_gently(self):
        """nice -n 10 on Linux; the below-normal priority class on Windows; the program still runs and exits 0."""
        argv, extra = cosplat.low_priority([sys.executable, "-c", "pass"])
        if cosplat.WINDOWS:
            self.assertEqual(extra, {"creationflags": subprocess.BELOW_NORMAL_PRIORITY_CLASS})
        else:
            self.assertEqual((argv[:3], extra), (["nice", "-n", "10"], {}))
        self.assertEqual(subprocess.run(argv, **extra).returncode, 0)


if __name__ == "__main__":
    unittest.main()
