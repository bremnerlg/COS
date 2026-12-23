"""bookfmt: the user's book files as text pages, for the two book indexes (books-index for kb, lkbooks for lookup).

Every reader returns a list of pages (str). PDF and DjVu pages are the document's pages; other formats have no pages,
so they are cut at chapters, sections or headings, and long stretches every PAGE_CHARS characters.

  Format                                   Reader
  .pdf                                     pdftotext (poppler)
  .epub                                    built in: reading order from the OPF spine, one page per chapter file
  .html .htm .xhtml                        built in
  .xml .fb2 (FictionBook, DocBook, TEI…)   built in; FictionBook sections become pages
  .txt .md .markdown .rst .tex .org .adoc  built in, cut at headings
  .docx .odt                               built in (the document XML inside the zip)
  .rtf                                     built in (control words dropped)
  .djvu .djv                               djvutxt (djvulibre), when installed
  .mobi .azw .azw3 .chm .lit .pdb .lrf     ebook-convert (calibre), when installed

Nothing here needs the network.
"""
import fnmatch, os, re, shutil, subprocess, sys, tempfile, zipfile
import xml.etree.ElementTree as ET
from html.parser import HTMLParser

sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), os.pardir, "lib"))
import cosplat  # noqa: E402

PAGE_CHARS = 4000
BUILT_IN = {".pdf", ".epub", ".html", ".htm", ".xhtml", ".xml", ".fb2", ".txt", ".md", ".markdown", ".rst", ".tex",
            ".org", ".adoc", ".docx", ".odt", ".rtf"}
NEEDS_TOOL = {".djvu": "djvutxt", ".djv": "djvutxt", ".mobi": "ebook-convert", ".azw": "ebook-convert",
              ".azw3": "ebook-convert", ".chm": "ebook-convert", ".lit": "ebook-convert", ".pdb": "ebook-convert",
              ".lrf": "ebook-convert"}
FORMATS = BUILT_IN | set(NEEDS_TOOL)
# folders inside the books folder that are not books: Kiwix archives and the search indexes built there
SKIP_DIRS = {"kiwix", "index"}
IGNORE_FILE = ".cosignore"          # glob patterns, one per line, relative to the books folder


def supported(path):
    """FORMAT is readable here (a converter it needs is installed)"""
    ext = os.path.splitext(path)[1].lower()
    return ext in BUILT_IN or (ext in NEEDS_TOOL and shutil.which(NEEDS_TOOL[ext]) is not None)


def scan(books):
    """(readable files, files skipped because a converter is missing) under BOOKS, sorted; SKIP_DIRS, hidden
    folders and the patterns in BOOKS/.cosignore are left out"""
    try:
        pats = [l.strip() for l in open(os.path.join(books, IGNORE_FILE), encoding="utf8") if l.strip() and not l.startswith("#")]
    except OSError:
        pats = []
    found, missing = [], []
    for root, dirs, files in os.walk(books):
        rel_root = os.path.relpath(root, books)
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and not (rel_root == "." and d in SKIP_DIRS)
                         and not any(fnmatch.fnmatch(os.path.normpath(os.path.join(rel_root, d)), p.rstrip("/")) for p in pats))
        for f in sorted(files):
            rel = os.path.normpath(os.path.join(rel_root, f))
            ext = os.path.splitext(f)[1].lower()
            if ext not in FORMATS or any(fnmatch.fnmatch(rel, p) or fnmatch.fnmatch(f, p) for p in pats): continue
            (found if supported(f) else missing).append(os.path.join(root, f))
    return found, missing


def tidy(t):
    t = t.replace("\r\n", "\n").replace("\r", "\n").replace("\u00ad", "")
    t = re.sub(r"[ \t\u00a0]+", " ", t)
    return re.sub(r"\n\s*\n\s*(\n\s*)+", "\n\n", t).strip()


def split_size(text):
    """a long text in pages of about PAGE_CHARS characters, cut at paragraph ends"""
    out, cur = [], ""
    for para in re.split(r"\n\s*\n", text):
        if cur and len(cur) + len(para) > PAGE_CHARS: out.append(cur); cur = para
        else: cur = f"{cur}\n\n{para}" if cur else para
    if cur: out.append(cur)
    return out


def split_headings(text, heading):
    """pages at each line that matches HEADING (a regex), then by size"""
    parts, cur = [], []
    for line in text.split("\n"):
        if re.match(heading, line) and "".join(cur).strip(): parts.append("\n".join(cur)); cur = []
        cur.append(line)
    if "".join(cur).strip(): parts.append("\n".join(cur))
    return [p for part in parts for p in split_size(tidy(part)) if p.strip()]


class _Text(HTMLParser):
    """visible text of HTML/XHTML, with line breaks at block elements"""
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "pre", "blockquote", "dt", "dd", "table"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "head"): self.skip += 1
        elif tag in self.BLOCK: self.out.append("\n\n" if tag != "br" else "\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style", "head"): self.skip = max(0, self.skip - 1)
        elif tag in self.BLOCK: self.out.append("\n\n")

    def handle_data(self, d):
        if not self.skip: self.out.append(d)


def html_text(markup):
    p = _Text()
    p.feed(markup); p.close()
    return tidy("".join(p.out))


def pdftotext():
    """poppler's pdftotext: the one the installer put in POPPLER_DIR (Windows), else the one on the PATH"""
    folder = cosplat.setting("POPPLER_DIR")
    return os.path.join(folder, cosplat.exe("pdftotext")) if folder else "pdftotext"


def pdf_pages(path):
    """a PDF's pages; a program that fails without giving any text is an error, not a scanned book"""
    r = subprocess.run([pdftotext(), "-layout", "-enc", "UTF-8", path, "-"], capture_output=True, timeout=600)
    pages = [tidy(p) for p in r.stdout.decode("utf8", "replace").split("\f")]
    while pages and not pages[-1]: pages.pop()
    if not pages and r.returncode != 0:
        said = " ".join(r.stderr.decode("utf8", "replace").split())
        raise ValueError(f"pdftotext failed (exit {r.returncode}){': ' + said if said else ''}")
    return pages


def epub_pages(path):
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        order = []
        try:                                                      # reading order: container -> OPF -> spine
            root = ET.fromstring(z.read("META-INF/container.xml")).find(".//{*}rootfile").get("full-path")
            opf = ET.fromstring(z.read(root))
            base = os.path.dirname(root)
            items = {i.get("id"): i.get("href") for i in opf.iter() if i.tag.endswith("item")}
            order = [os.path.normpath(os.path.join(base, items[r.get("idref")])).replace(os.sep, "/")
                     for r in opf.iter() if r.tag.endswith("itemref") and r.get("idref") in items]
        except (KeyError, ET.ParseError, AttributeError, TypeError):
            pass
        order = [n for n in order if n in names] or sorted(n for n in names if n.lower().endswith((".xhtml", ".html", ".htm")))
        pages = []
        for n in order:
            t = html_text(z.read(n).decode("utf8", "replace"))
            pages.extend(split_size(t) if t else [])
        return pages


def xml_pages(path):
    tree = ET.parse(path)
    root = tree.getroot()
    if root.tag.endswith("FictionBook"):                       # FB2: top-level sections of each body
        secs = [s for b in root if b.tag.endswith("body") for s in b if s.tag.endswith("section")]
        if secs:
            return [p for s in secs for p in split_size(tidy("\n\n".join(x.strip() for x in s.itertext() if x.strip())))]
    text = "\n\n".join(x.strip() for x in root.itertext() if x.strip())
    return split_size(tidy(text))


def docx_pages(path):
    with zipfile.ZipFile(path) as z:
        root = ET.fromstring(z.read("word/document.xml"))
    paras = ["".join(t.text or "" for t in p.iter() if t.tag.endswith("}t")) for p in root.iter() if p.tag.endswith("}p")]
    return split_size(tidy("\n\n".join(paras)))


def odt_pages(path):
    with zipfile.ZipFile(path) as z:
        root = ET.fromstring(z.read("content.xml"))
    paras = ["".join(p.itertext()) for p in root.iter() if p.tag.endswith("}p") or p.tag.endswith("}h")]
    return split_size(tidy("\n\n".join(paras)))


RTF_SKIP = {"fonttbl", "colortbl", "stylesheet", "info", "pict", "header", "footer", "headerl", "headerr", "footerl",
            "footerr", "listtable", "listoverridetable", "rsidtbl", "generator", "xmlnstbl", "themedata", "datastore"}


def rtf_pages(path):
    s = open(path, encoding="latin-1", errors="replace").read()
    out, i, depth, skip_at = [], 0, 0, None              # skip_at: depth of a group whose text is not the document's
    while i < len(s):
        c = s[i]
        if c == "{":
            depth += 1; i += 1
            m = re.match(r"\\(\*\\)?([a-zA-Z]+)", s[i:])
            if skip_at is None and m and (m[1] or m[2] in RTF_SKIP): skip_at = depth
        elif c == "}":
            if skip_at == depth: skip_at = None
            depth -= 1; i += 1
        elif c == "\\":
            m = re.match(r"\\([a-zA-Z]+)(-?\d+)? ?|\\'([0-9a-fA-F]{2})|\\(.)", s[i:])
            if skip_at is None:
                if m[1] in ("par", "line"): out.append("\n")
                elif m[1] == "tab": out.append("\t")
                elif m[3]: out.append(bytes.fromhex(m[3]).decode("cp1252", "replace"))
                elif m[4] and m[4] in "{}\\": out.append(m[4])
            i += len(m[0])
        else:
            if skip_at is None and c not in "\r\n": out.append(c)
            i += 1
    return split_size(tidy("".join(out)))


def plain_pages(path):
    t = tidy(open(path, encoding="utf8", errors="replace").read())
    ext = os.path.splitext(path)[1].lower()
    heading = {".md": r"#{1,3} ", ".markdown": r"#{1,3} ", ".org": r"\*{1,2} ", ".adoc": r"={1,3} ",
               ".tex": r"\\(chapter|section)\b"}.get(ext)
    return split_headings(t, heading) if heading else split_size(t)


def djvu_pages(path):
    r = subprocess.run(["djvutxt", path], capture_output=True, timeout=600)
    pages = [tidy(p) for p in r.stdout.decode("utf8", "replace").split("\f")]
    while pages and not pages[-1]: pages.pop()
    return pages


def calibre_pages(path):
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, "book.txt")
        subprocess.run(["ebook-convert", path, out], capture_output=True, timeout=900, check=True)
        return split_size(tidy(open(out, encoding="utf8", errors="replace").read()))


READERS = {".pdf": pdf_pages, ".epub": epub_pages, ".html": lambda p: split_size(html_text(open(p, encoding="utf8", errors="replace").read())),
           ".xml": xml_pages, ".fb2": xml_pages, ".docx": docx_pages, ".odt": odt_pages, ".rtf": rtf_pages,
           ".djvu": djvu_pages, ".djv": djvu_pages}
READERS[".htm"] = READERS[".xhtml"] = READERS[".html"]
for _e in (".txt", ".md", ".markdown", ".rst", ".tex", ".org", ".adoc"): READERS[_e] = plain_pages
for _e in (".mobi", ".azw", ".azw3", ".chm", ".lit", ".pdb", ".lrf"): READERS[_e] = calibre_pages


def pages(path):
    """the text pages of a book file (raises on an unreadable file)"""
    return READERS[os.path.splitext(path)[1].lower()](path)
