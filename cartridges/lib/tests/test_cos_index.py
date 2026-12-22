"""cos-index: which folders it accepts, and the hourly refresh it sets up on each system."""
import importlib.machinery, importlib.util, os, shutil, tempfile, unittest
import xml.etree.ElementTree as ET
from unittest import mock

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
TASK = "{http://schemas.microsoft.com/windows/2004/02/mit/task}"


def load(name):
    """a script of bin/ as a module (it has no .py extension), without running it"""
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), os.path.join(REPO, "bin", name))
    with mock.patch("sys.dont_write_bytecode", True):
        module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(module)
    return module


class Folders(unittest.TestCase):
    """add and remove with the indexing and the system's timer replaced."""

    def setUp(self):
        self.d = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.d)
        self.ci = load("cos-index")
        for name in ("books", os.path.join("proj", "docs"), "other"): os.makedirs(os.path.join(self.d, name))
        self.timer_off = mock.Mock()
        for target, name, value in ((self.ci, "FOLDERS", os.path.join(self.d, "folders.tsv")), (self.ci, "index_books", lambda: 0),
                                    (self.ci, "timer_on", mock.Mock()), (self.ci, "timer_off", self.timer_off),
                                    (self.ci.cosplat, "HOME", os.path.join(self.d, "home"))):
            p = mock.patch.object(target, name, value)
            p.start(); self.addCleanup(p.stop)
        p = mock.patch.dict(os.environ, {"LOOKUP_BOOKS": os.path.join(self.d, "books")})
        p.start(); self.addCleanup(p.stop)

    def run_index(self, *args):
        """(exit code, what was printed) of cos-index ARGS"""
        lines = []
        with mock.patch.object(self.ci, "print", lambda *a, **k: lines.append(" ".join(map(str, a))), create=True):
            return self.ci.main(list(args)), "\n".join(lines)

    def test_add_lists_the_folder_and_refuses_overlaps(self):
        proj = os.path.join(self.d, "proj")
        self.assertEqual(self.run_index("add", proj, "--name", "bench notes")[0], 0)
        self.assertEqual(self.run_index("folders"), (0, f"bench notes: {proj}"))
        for args, message in (((os.path.join(proj, "docs"),), "overlaps 'bench notes'"),
                              ((os.path.join(self.d, "other"), "--name", "bench notes"), "is taken"),
                              ((os.path.join(self.d, "books"),), "overlaps the books folder"),
                              ((os.path.join(self.d, "other"), "--name", "a/b"), "a name is letters"),
                              ((os.path.abspath(os.sep),), "too broad"), ((os.path.join(self.d, "none"),), "no folder at")):
            code, out = self.run_index("add", *args)
            self.assertEqual(code, 2, args); self.assertIn(message, out)
        self.assertEqual(len(self.ci.folder_rows()), 1)

    def test_the_last_folder_takes_the_timer_with_it(self):
        self.run_index("add", os.path.join(self.d, "proj")); self.run_index("add", os.path.join(self.d, "other"))
        self.run_index("remove", "proj"); self.timer_off.assert_not_called()
        self.run_index("remove", "other"); self.timer_off.assert_called_once_with()
        self.assertEqual(self.run_index("remove", "other")[0], 2)

    def test_a_folder_beside_one_with_a_longer_name_is_not_inside_it(self):
        self.assertFalse(self.ci.inside(os.path.join(self.d, "books2"), os.path.join(self.d, "books")))
        self.assertTrue(self.ci.inside(os.path.join(self.d, "books", "x"), os.path.join(self.d, "books")))


class WindowsTask(unittest.TestCase):
    def test_the_task_runs_cos_index_books_every_hour_without_a_window(self):
        ci = load("cos-index")
        with mock.patch.dict(os.environ, {"USERDOMAIN": "PC", "USERNAME": "Ann & Bo"}), \
                mock.patch.object(ci.sys, "executable", r"C:\Users\Ann & Bo\python.exe"):
            task = ET.fromstring(ci.task_xml().split("?>", 1)[1])
        self.assertEqual(task.find(f".//{TASK}UserId").text, r"PC\Ann & Bo")
        self.assertEqual(task.find(f".//{TASK}Interval").text, "PT1H")
        self.assertEqual(task.find(f".//{TASK}Command").text, "conhost.exe")
        arguments = task.find(f".//{TASK}Arguments").text
        self.assertTrue(arguments.startswith(r'--headless "C:\Users\Ann & Bo\python.exe" '), arguments)
        self.assertTrue(arguments.endswith(" books"), arguments)


class Notebook(unittest.TestCase):
    """cosplat.notebook_dir: the notebook's folder."""

    def notebook(self, books, environ=None):
        cosplat = load("cos-index").cosplat
        env = {"LOOKUP_BOOKS": os.path.join("data", "books"), "LOOKUP_NOTEBOOK": os.path.join("data", "notes")}
        with mock.patch.object(cosplat, "env_file", return_value=env), mock.patch.dict(os.environ, environ or {}):
            if not environ: os.environ.pop("LOOKUP_NOTEBOOK", None)
            return cosplat.notebook_dir(books)

    def test_the_setting_belongs_to_the_installed_books_folder(self):
        self.assertEqual(self.notebook(os.path.join("data", "books")), os.path.join("data", "notes"))
        self.assertEqual(self.notebook("elsewhere"), os.path.join("elsewhere", "COS notebook"))
        self.assertEqual(self.notebook("elsewhere", {"LOOKUP_NOTEBOOK": "mine"}), "mine")


if __name__ == "__main__":
    unittest.main()
