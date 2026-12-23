"""The compiled lookup tools together: a small archive and a book are indexed, published, searched and read through the
search daemon. Runs where the tools are built (in lookup/bin, or in the folder LOOKUP_TOOLS names) and Python has libzim,
which makes the archive (pip install libzim)."""
import importlib.util, os, shutil, subprocess, sys, tempfile, unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXE = ".exe" if os.name == "nt" else ""
TOOLS = os.environ.get("LOOKUP_TOOLS") or os.path.join(ROOT, "bin")
BUILT = all(os.path.isfile(os.path.join(TOOLS, t + EXE)) for t in ("lkbuild", "lkbooks", "lkdump", "lookupd"))
ARTICLES = {"Benzene": "Benzene is an aromatic hydrocarbon with six carbon atoms in a planar ring. Its resonance energy makes it stable.",
            "Ethanol": "Ethanol is an alcohol made by fermentation of sugars by yeast. It is a common solvent and a motor fuel.",
            "Schrödinger equation": "The Schrödinger equation describes how the quantum state of a molecule changes with time."}
PAGE = """<html><head><title>{title}</title></head><body class="mediawiki ltr ns-0 ns-subject"><h1>{title}</h1>
<div id="mw-content-text"><p>{text}</p></div></body></html>"""                                # as Wikipedia's archives have them

# run in its own process, whose environment points COS's settings at the temporary folders
SCRIPT = """
import os, sys
sys.path.insert(0, sys.argv[1])
from lk import build, conf, net, svc
if sys.argv[2]: build.tool = svc_tool = lambda name: os.path.join(sys.argv[2], conf.cosplat.exe(name)); svc.LOOKUPD = svc_tool("lookupd")
build.cosplat.venv_python = lambda: sys.executable
for key in ("wchem", "bk"): build.do_pass(key); build.do_publish(key)
svc.start_lookupd()
try:
    for query, title in (("aromatic ring resonance", "Benzene"), ("yeast fermentation", "Ethanol"), ("Schrödinger quantum", "Schrödinger equation")):
        hits = net.d.call("search", "wchem", "ft", 5, 0.8, 0.3, "OR", 14, query)["hits"]
        page = net.d.call("open", "wchem", hits[0]["p"], 0, 3)
        assert page["title"] == title, (query, page["title"])
        assert query.split()[0].lower() in " ".join(p["x"] for p in page["pass"]).lower(), page
    hits = net.d.call("search", "bk", "en", 5, 0.8, 0.3, "OR", 14, "flyback diode relay")["hits"]
    assert "Relays" in net.d.call("open", "bk", hits[0]["p"], 0, 3)["title"], hits
    with open(os.path.join(build.BUILD, "wchem", "text.tsv"), encoding="utf8") as f: print("searched", len(f.readlines()), "articles")
finally:
    svc.stop_all()
"""


def make_archive(path, articles):
    """A Kiwix-like archive of ARTICLES ({title: text}) with its own full-text index"""
    from libzim.writer import Creator, Item, StringProvider

    class Page(Item):
        def __init__(self, title, text): super().__init__(); self.title, self.text = title, text
        def get_path(self): return self.title.replace(" ", "_")
        def get_title(self): return self.title
        def get_mimetype(self): return "text/html"
        def get_contentprovider(self): return StringProvider(PAGE.format(title=self.title, text=self.text))
        def get_hints(self): return {}

    with Creator(path).config_indexing(True, "eng") as c:
        c.set_mainpath("Benzene")
        for title, text in articles.items(): c.add_item(Page(title, text))
        for name, value in (("Title", "Chemistry"), ("Language", "eng"), ("Name", "test")): c.add_metadata(name, value)


@unittest.skipUnless(BUILT, "the lookup's compiled tools are not built")
@unittest.skipUnless(importlib.util.find_spec("libzim"), "the libzim package is not installed")
class Tools(unittest.TestCase):
    def test_an_archive_and_a_book_are_indexed_searched_and_read(self):
        home = os.path.join(tempfile.mkdtemp(), "a folder é")                          # a space and an accent, as in names
        self.addCleanup(shutil.rmtree, os.path.dirname(home), ignore_errors=True)
        folders = {name: os.path.join(home, name) for name in ("books", "zims", "index", "run")}
        for d in folders.values(): os.makedirs(d)
        made = os.path.join(os.path.dirname(home), "made.zim")                        # libzim's Python package needs a plain path
        make_archive(made, ARTICLES)
        os.replace(made, os.path.join(folders["zims"], "wikipedia_en_chemistry_mini_2026-01.zim"))
        with open(os.path.join(folders["books"], "Relays.md"), "w", encoding="utf8") as f:
            f.write("# Relay drivers\n\n" + "A relay coil needs a flyback diode across it, which carries the coil current when the transistor turns off. " * 4)
        env = {**os.environ, "HOME": home, "USERPROFILE": home, "XDG_RUNTIME_DIR": folders["run"], "LOOKUP_BOOKS": folders["books"], "PYTHONUTF8": "1",
               "USERNAME": f"cos-test-{os.getpid()}",                                 # Windows' pipe name: not the installed COS's
               "LOOKUP_ZIMS": folders["zims"], "LOOKUP_INDEX": folders["index"], "LOOKUP_NOTEBOOK": os.path.join(home, "notebook")}
        r = subprocess.run([sys.executable, "-c", SCRIPT, ROOT, os.environ.get("LOOKUP_TOOLS", "")], env=env, capture_output=True, encoding="utf8", timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout[-1500:] + r.stderr[-1500:]); self.assertIn("searched 3 articles", r.stdout)


if __name__ == "__main__":
    unittest.main()
