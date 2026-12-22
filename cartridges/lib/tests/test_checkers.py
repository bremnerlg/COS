"""pyrun, crun, ccheck and verify, with real compilers and the real sandbox where they are installed."""
import os, shutil, subprocess, sys, tempfile, unittest

from tests import test_sandbox
from tests.test_sandbox import LIB, cosplat

import codebox

ROOT = os.path.dirname(os.path.dirname(LIB))
HAS_COMPILER = bool(codebox.msvc() if cosplat.WINDOWS else shutil.which("gcc"))


@unittest.skipIf(test_sandbox.why_not(), test_sandbox.why_not())
class Checkers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        test_sandbox.Sandbox.setUpClass()
        cls.env = {**test_sandbox.Sandbox.env, "PYTHONUTF8": "1"}

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="my code "); self.addCleanup(shutil.rmtree, self.d)

    def check(self, name, text, tool="verify", args=()):
        """(exit code, output) of TOOL for a file NAME holding TEXT"""
        path = os.path.join(self.d, name)
        with open(path, "w", encoding="utf8") as f: f.write(text)
        folder = "bin" if tool == "ccheck" else os.path.join("cartridges", "bin")
        r = subprocess.run([sys.executable, os.path.join(ROOT, folder, tool), path, *args], capture_output=True, encoding="utf8", env=self.env)
        return r.returncode, r.stdout + r.stderr

    @unittest.skipUnless(cosplat.WINDOWS or os.path.isfile(cosplat.venv_python()), "the cartridges' Python is not installed")
    def test_pyrun_prints_the_output_and_reports_a_failure(self):
        self.assertEqual(self.check("a.py", "print('héllo')"), (0, "héllo\n"))
        code, out = self.check("b.py", "print('before'); 1 / 0")
        self.assertEqual(code, 1); self.assertIn("ZeroDivisionError", out); self.assertTrue(out.endswith("FAIL: exit code 1\n"))
        self.assertIn("(100 lines total, output truncated)", self.check("c.py", "for i in range(100): print(i)")[1])

    @unittest.skipUnless(cosplat.WINDOWS, "Windows")
    def test_pyrun_refuses_without_the_sandboxs_python(self):
        self.env = {**self.env, "COS_SANDBOX_PYTHON": os.path.join(self.d, "none.exe")}
        code, out = self.check("a.py", "print('ran')")
        self.assertEqual(code, 1); self.assertIn("not installed", out); self.assertNotIn("ran\n", out)

    @unittest.skipUnless(HAS_COMPILER, "no C compiler")
    def test_c_programs_are_compiled_strictly_and_run_with_checks(self):
        code, out = self.check("ok.c", '#include <stdio.h>\nint main(void) { printf("hi\\n"); return 0; }\n')
        self.assertEqual(code, 0, out); self.assertIn("hi\nRAN: exit code 0", out)
        code, out = self.check("three.c", "int main(void) { return 3; }\n")
        self.assertEqual(code, 1); self.assertIn("FAIL: exit code 3", out)
        code, out = self.check("bad.c", "int main(void) { return x; }\n")
        self.assertEqual(code, 1); self.assertIn("1 error/warning line(s)", out)
        code, out = self.check("oob.c", "#include <stdlib.h>\nint main(void) { int *p = malloc(4 * sizeof *p); int i = 4; if (!p) return 1; "
                                        "p[i] = 1; i = p[i]; free(p); return i; }\n")
        self.assertEqual(code, 1); self.assertIn("FAIL: undefined behaviour / memory error detected", out)
        code, out = self.check("lib.c", "int f(int a);\nint f(int a) { return a + 1; }\n")
        self.assertEqual(code, 0, out); self.assertIn("(not run: no main(); compile check only)", out)

    def test_register_code_is_only_compiled_and_unknown_files_are_refused(self):
        self.assertEqual(self.check("a.txt", "x")[0], 2)
        code, out = self.check("e.c", '#include "driver/gpio.h"\n', "ccheck")
        if not os.path.isfile(cosplat.home(".local", "share", "llm-models", "idf-check", "compiler.txt")):
            self.assertEqual(code, 1); self.assertIn("ESP-IDF is not installed", out)


if __name__ == "__main__":
    unittest.main()
