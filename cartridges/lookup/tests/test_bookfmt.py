"""bookfmt and books-index: every supported format read from a real sample file, the folder scan, and the index
that books-index keeps up to date (new, changed and removed books)."""
import os, shutil, subprocess, sys, tempfile, unittest, zipfile
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(REPO, "cartridges", "bin"))
import _bookfmt as bf  # noqa: E402


def write(path, data, mode="w"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode, **({} if "b" in mode else {"encoding": "utf8"})) as f: f.write(data)


def tiny_pdf(path, pages):
    """a valid PDF with one line of text per page"""
    objs = ["<< /Type /Catalog /Pages 2 0 R >>", None, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    kids = []
    for t in pages:
        stream = f"BT /F1 12 Tf 72 720 Td ({t}) Tj ET".encode()
        objs.append(f"<< /Length {len(stream)} >>\nstream\n{stream.decode()}\nendstream")
        objs.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {len(objs)} 0 R >>")
        kids.append(len(objs))
    objs[1] = f"<< /Type /Pages /Kids [{' '.join(f'{k} 0 R' for k in kids)}] /Count {len(kids)} >>"
    out, offs = b"%PDF-1.4\n", []
    for i, o in enumerate(objs, 1):
        offs.append(len(out)); out += f"{i} 0 obj\n{o}\nendobj\n".encode()
    x = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode() + b"".join(f"{o:010d} 00000 n \n".encode() for o in offs)
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{x}\n%%EOF\n".encode()
    write(path, out, "wb")


def epub(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("META-INF/container.xml", '<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>')
        z.writestr("OEBPS/book.opf", '<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="a" href="b.xhtml"/><item id="b" href="a.xhtml"/></manifest>'
                                     '<spine><itemref idref="a"/><itemref idref="b"/></spine></package>')
        z.writestr("OEBPS/b.xhtml", "<html><body><h1>Chapter One</h1><p>Ohm's law relates voltage and current.</p></body></html>")
        z.writestr("OEBPS/a.xhtml", "<html><body><h1>Chapter Two</h1><p>Kirchhoff's laws follow.</p></body></html>")


def docx(path):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
                   "<w:p><w:r><w:t>The UART </w:t></w:r><w:r><w:t>sends bytes.</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph.</w:t></w:r></w:p></w:body></w:document>")


def odt(path):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("content.xml", '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
                   'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>'
                   "<text:h>Capacitors</text:h><text:p>A capacitor stores charge.</text:p></office:text></office:body></office:document-content>")


class Readers(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.d)

    def p(self, name):
        return os.path.join(self.d, name)

    @unittest.skipUnless(shutil.which(bf.pdftotext()), "pdftotext (poppler) is not installed")
    def test_pdf_keeps_its_pages(self):
        tiny_pdf(self.p("b.pdf"), ["First page about diodes", "Second page about transistors"])
        pages = bf.pages(self.p("b.pdf"))
        self.assertEqual(len(pages), 2)
        self.assertIn("diodes", pages[0]); self.assertIn("transistors", pages[1])

    def test_epub_follows_the_spine(self):
        epub(self.p("b.epub"))
        pages = bf.pages(self.p("b.epub"))
        self.assertEqual(len(pages), 2)
        self.assertTrue(pages[0].startswith("Chapter One")); self.assertIn("Kirchhoff", pages[1])

    def test_html_drops_scripts_and_markup(self):
        write(self.p("b.html"), "<html><head><title>x</title><script>var a=1;</script></head><body><h2>GPIO</h2><p>Pins &amp; ports</p></body></html>")
        self.assertEqual(bf.pages(self.p("b.html")), ["GPIO\n\nPins & ports"])

    def test_fictionbook_sections_and_plain_xml(self):
        write(self.p("b.fb2"), '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><body><section><p>One</p></section><section><p>Two</p></section></body></FictionBook>')
        self.assertEqual(bf.pages(self.p("b.fb2")), ["One", "Two"])
        write(self.p("b.xml"), "<book><chapter><title>Timers</title><para>A timer counts.</para></chapter></book>")
        self.assertEqual(bf.pages(self.p("b.xml")), ["Timers\n\nA timer counts."])

    def test_office_and_rtf(self):
        docx(self.p("b.docx")); odt(self.p("b.odt"))
        self.assertEqual(bf.pages(self.p("b.docx")), ["The UART sends bytes.\n\nSecond paragraph."])
        self.assertEqual(bf.pages(self.p("b.odt")), ["Capacitors\n\nA capacitor stores charge."])
        write(self.p("b.rtf"), r"{\rtf1\ansi{\fonttbl{\f0 Times;}}\f0\fs24 Resistance is futile\par Second line caf\'e9}")
        self.assertEqual(bf.pages(self.p("b.rtf")), ["Resistance is futile\nSecond line café"])
        write(self.p("c.rtf"), r"{\rtf1{\*\generator Writer;}{\info{\title T}}{\colortbl;\red0;}Braces \{ok\} and \\ stay}")
        self.assertEqual(bf.pages(self.p("c.rtf")), ["Braces {ok} and \\ stay"])

    def test_markdown_is_cut_at_headings_and_long_text_by_size(self):
        write(self.p("b.md"), "# One\ntext a\n\n# Two\ntext b\n")
        self.assertEqual(bf.pages(self.p("b.md")), ["# One\ntext a", "# Two\ntext b"])
        write(self.p("b.txt"), "\n\n".join(["word " * 200] * 10))
        pages = bf.pages(self.p("b.txt"))
        self.assertGreater(len(pages), 2); self.assertTrue(all(len(p) <= bf.PAGE_CHARS + 1000 for p in pages))

    def test_a_program_that_fails_is_not_taken_for_a_scanned_book(self):
        done = lambda code, out=b"": subprocess.CompletedProcess([], code, out, b"May not be a PDF file\r\n")
        with mock.patch.object(bf.subprocess, "run", return_value=done(1)), self.assertRaisesRegex(ValueError, r"exit 1\): May not be a PDF"):
            bf.pdf_pages("x.pdf")
        with mock.patch.object(bf.subprocess, "run", return_value=done(0, b"\f\f")): self.assertEqual(bf.pdf_pages("x.pdf"), [])
        with mock.patch.object(bf.subprocess, "run", return_value=done(1, b"some\f")): self.assertEqual(bf.pdf_pages("x.pdf"), ["some"])

    def test_scan_walks_subfolders_and_skips_archives_indexes_and_ignored(self):
        for f in ("Pdfs/a.pdf", "deep/x/b.epub", "c.html", "kiwix/w.zim", "index/i.txt", "media/m.htm", "notes.json", ".hidden/h.txt"):
            write(self.p(f), "x")
        write(self.p(".cosignore"), "# not books\nmedia/\n")
        found, missing = bf.scan(self.d)
        self.assertEqual(sorted(os.path.relpath(f, self.d).replace(os.sep, "/") for f in found), ["Pdfs/a.pdf", "c.html", "deep/x/b.epub"])
        self.assertEqual(missing, [])


@unittest.skipUnless(shutil.which(bf.pdftotext()), "pdftotext (poppler) is not installed")
class BooksIndex(unittest.TestCase):
    def test_new_changed_and_removed_books(self):
        home = tempfile.mkdtemp()
        try:
            books = os.path.join(home, "Books")
            tiny_pdf(os.path.join(books, "Pdfs", "Diodes.pdf"), ["about diodes", "more"])
            epub(os.path.join(books, "Epubs", "Circuits.epub"))
            write(os.path.join(books, "a", "Same.md"), "# A\none"); write(os.path.join(books, "b", "Same.md"), "# B\ntwo, long enough for a book")
            run = lambda: subprocess.run([sys.executable, os.path.join(REPO, "bin", "books-index"), books, "--no-kb"],
                                         env=dict(os.environ, HOME=home, USERPROFILE=home, POPPLER_DIR=os.path.dirname(bf.pdftotext())), capture_output=True, text=True)
            r = run(); self.assertEqual(r.returncode, 0, r.stderr)
            out = os.path.join(home, ".local/share/llm-models/books-text")
            self.assertEqual(sorted(f for f in os.listdir(out) if not f.startswith(".")), ["Circuits.txt", "Diodes.txt", "a - Same.txt", "b - Same.txt"])
            self.assertEqual(open(os.path.join(out, "Diodes.txt")).read().split("\f")[0].strip(), "about diodes")
            self.assertIn("4 new or changed", r.stdout)
            self.assertIn("0 new or changed", run().stdout)                          # nothing changed: nothing read
            os.remove(os.path.join(books, "Epubs", "Circuits.epub"))
            r = run(); self.assertIn("1 removed", r.stdout); self.assertFalse(os.path.exists(os.path.join(out, "Circuits.txt")))
        finally:
            shutil.rmtree(home)

    def test_a_notebook_outside_the_books_folder_is_read_with_the_books(self):
        home = tempfile.mkdtemp()
        try:
            books, notes = os.path.join(home, "Books"), os.path.join(home, "data", "COS notebook")
            write(os.path.join(books, "Diodes.md"), "# Diodes\none")
            write(os.path.join(notes, "2026-12", "Notebook 2026-12-22 what-is-i2c.md"), "# What is I2C?\nA bus.")
            env = dict(os.environ, HOME=home, USERPROFILE=home, LOOKUP_NOTEBOOK=notes)
            r = subprocess.run([sys.executable, os.path.join(REPO, "bin", "books-index"), books, "--no-kb"], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            out = os.path.join(home, ".local/share/llm-models/books-text")
            self.assertEqual(sorted(f for f in os.listdir(out) if not f.startswith(".")), ["Diodes.txt", "Notebook 2026-12-22 what-is-i2c.txt"])
        finally:
            shutil.rmtree(home)


if __name__ == "__main__":
    unittest.main()
