#!/usr/bin/env python3
"""lkbooks: turn the Books library and the ESP-IDF docs into citable chunks. PDF, EPUB and Markdown have readers of
their own here (tables, headings); every other format bin/_bookfmt.py reads (HTML, XML, DOCX, ODT, RTF, plain text,
DjVu, calibre formats) is chunked from its pages. The whole folder is read, as books-index reads it.

  lkbooks.py BOOKS_DIR OUT_DIR [--idf DOCS_DIR] [--rules books-classes.tsv] [--notebook NOTES_DIR]

NOTES_DIR is COS's notebook when it is kept outside BOOKS_DIR; its notes are read like the books.

Writes OUT_DIR/docs.tsv (id, title, file, kind, language, class, pages, duplicate-of) and OUT_DIR/chunks.tsv
(doc, page, part, kind, head, text). Nothing is hidden: every extracted character is in some chunk. PDF pages are PDF
page numbers; EPUB "pages" are reading-order sections. Originals are only read.
"""
import concurrent.futures as cf, hashlib, html, os, posixpath, re, subprocess, sys, unicodedata, zipfile
from collections import Counter
from html.parser import HTMLParser

sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "..", "bin"))
import _bookfmt as bookfmt  # noqa: E402  (shared with books-index)

SIZE, HARD = 900, 1500
LANGS = {"es": "el la los las de que en por una para con se del como pero más este está son al lo su".split(),
         "de": "der die das und ist nicht ein eine den dem mit für auf von zu sich des auch als wird".split(),
         "fr": "le la les des est une dans que pour qui sur avec pas vous nous ce plus sont au aux".split(),
         "pt": "o a os as uma em não que para com do da dos das é mais como por se".split(),
         "en": "the of and to in is that for it as with are this be on by or from at an which".split()}


def language(t):
    w = Counter(re.findall(r"[^\W\d_]+", t.lower()))
    n = max(1, sum(w.values()))
    s = {k: sum(w[x] for x in v) / n for k, v in LANGS.items()}
    best = max(s, key=lambda k: s[k])
    return best if s[best] > 0.06 else "en"


def tidy(t):
    t = unicodedata.normalize("NFC", t.replace("­", "").replace("ﬁ", "fi").replace("ﬂ", "fl").replace("ﬀ", "ff").replace("ﬃ", "ffi").replace("ﬄ", "ffl"))
    return re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", " ", t)


# ---------------------------------------------------------------------------------------------- PDF

def pdf_text(path, layout):
    try:
        r = subprocess.run([bookfmt.pdftotext()] + (["-layout"] if layout else []) + ["-enc", "UTF-8", path, "-"], capture_output=True, timeout=600)
        return [tidy(p) for p in r.stdout.decode("utf8", "replace").split("\f")]     # split first: tidy() drops \f
    except subprocess.TimeoutExpired:
        return []


def tabular(page):
    """Is this page mostly a table (rows of three or more columns), rather than prose?"""
    lines = [l for l in page.split("\n") if l.strip()]
    if len(lines) < 6: return False
    cols = [len(re.split(r" {3,}", l.strip())) for l in lines]
    return sum(c >= 3 for c in cols) / len(lines) > 0.25


def furniture(pages):
    """Running headers and footers: first/last lines that repeat (digits ignored)."""
    c = Counter()
    key = lambda l: re.sub(r"\d+", "#", l.strip().lower())
    for p in pages:
        ls = [l for l in p.split("\n") if l.strip()]
        for l in set(map(key, ls[:2] + ls[-2:])): c[l] += 1
    need = max(6, len(pages) * 0.06)
    return {k for k, v in c.items() if v >= need and len(k) < 120}, key


HEAD = re.compile(r"^(?:(?:chapter|section|appendix|cap[ií]tulo|kapitel)\s+[\dA-Z]+\b.{0,80}|\d{1,2}(?:\.\d{1,3}){1,4}\.?\s+[A-ZÀ-Þ(][^.]{2,80})$", re.I)


def paragraphs(page):
    """Prose page -> paragraphs, with hyphenation undone."""
    out = []
    for block in re.split(r"\n\s*\n", page):
        ls = [l.strip() for l in block.split("\n") if l.strip()]
        if not ls: continue
        cur = ls[0]
        for l in ls[1:]:
            if re.search(r"[^\W\d_]-$", cur) and re.match(r"[a-zà-ÿ]", l): cur = cur[:-1] + l
            else: cur += " " + l
        out.append(re.sub(r"[ \t]+", " ", cur))
    return out


def table_lines(page):
    return [re.sub(r"\s{3,}", " | ", l.strip()) for l in page.split("\n") if l.strip()]


def split_long(t):
    """Pieces of at most HARD characters, cut at sentence ends where possible."""
    while len(t) > HARD:
        cut = max(t.rfind(". ", 400, SIZE + 300), t.rfind("; ", 400, SIZE + 300))
        if cut < 0: cut = t.rfind(" ", 400, SIZE + 300)
        if cut < 0: cut = SIZE
        yield t[:cut + 1].strip()
        t = t[cut + 1:].strip()
    if t: yield t


def pack(parts, joiner):
    """Joins small parts into chunks of about SIZE characters."""
    out, cur = [], ""
    for p in parts:
        for q in split_long(p):
            if cur and len(cur) + len(q) > SIZE: out.append(cur); cur = q
            else: cur = cur + joiner + q if cur else q
    if cur: out.append(cur)
    return out


def pdf_chunks(path):
    raw, lay = pdf_text(path, False), pdf_text(path, True)
    if len(raw) != len(lay): lay = raw
    while raw and not raw[-1].strip() and not lay[-1].strip(): raw.pop(); lay.pop()
    junk, key = furniture(raw)
    chunks, head = [], ""
    for n, (r, l) in enumerate(zip(raw, lay), 1):
        table = tabular(l)
        src = "\n".join(x for x in (l if table else r).split("\n") if key(x) not in junk)
        parts, group, k = table_lines(src) if table else paragraphs(src), [], 0
        for p in parts + [None]:                      # a heading starts a new chunk and labels what follows it
            if p is None or (len(p) < 110 and HEAD.match(p)):
                for t in pack(group, "\n"):
                    chunks.append((n, k, "table" if table else "p", head[:100], t)); k += 1
                group = []
                if p is None: break
                head = p
            group.append(p)
    return chunks, len(raw)


# --------------------------------------------------------------------------------------------- EPUB

class Blocks(HTMLParser):
    BLOCK = {"p", "div", "li", "tr", "blockquote", "pre", "section", "article", "dd", "dt", "td", "th", "br", "table", "ul", "ol"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.buf, self.skip, self.h, self.pre = [], "", 0, None, 0

    def flush(self):
        t = self.buf if self.pre else re.sub(r"\s+", " ", self.buf)
        if t.strip(): self.out.append((self.h, t.strip("\n") if self.pre else t.strip()))
        self.buf = ""

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"): self.skip += 1
        elif re.fullmatch(r"h[1-6]", tag): self.flush(); self.h = int(tag[1])
        elif tag == "sup": self.buf += "^" if re.search(r"[\w)]$", self.buf) else ""
        elif tag in self.BLOCK:
            if tag in ("td", "th") and self.buf.strip(): self.buf += " | "
            elif tag not in ("td", "th"): self.flush()
            if tag == "pre": self.pre += 1

    def handle_endtag(self, tag):
        if tag in ("script", "style"): self.skip = max(0, self.skip - 1)
        elif re.fullmatch(r"h[1-6]", tag): self.flush(); self.h = None
        elif tag in self.BLOCK and tag not in ("td", "th"):
            self.flush()
            if tag == "pre": self.pre = max(0, self.pre - 1)

    def handle_data(self, d):
        if not self.skip: self.buf += d


def epub_chunks(path):
    z = zipfile.ZipFile(path)
    names = set(z.namelist())
    opf = re.search(r'full-path="([^"]+)"', z.read("META-INF/container.xml").decode("utf8", "ignore")).group(1)
    x = z.read(opf).decode("utf8", "ignore")
    items = {}
    for m in re.finditer(r"<item\b[^>]*>", x):
        i, h = re.search(r'\bid="([^"]+)"', m.group(0)), re.search(r'\bhref="([^"]+)"', m.group(0))
        if i and h: items[i.group(1)] = posixpath.normpath(posixpath.join(posixpath.dirname(opf), html.unescape(h.group(1))))
    order = [items[i] for i in re.findall(r'<itemref\b[^>]*\bidref="([^"]+)"', x) if i in items]
    if not order: order = sorted(n for n in names if n.lower().endswith((".xhtml", ".html", ".htm")))
    from urllib.parse import unquote
    chunks = []
    for n, f in enumerate(order, 1):
        f = f if f in names else unquote(f)
        if f not in names or not f.lower().endswith((".xhtml", ".html", ".htm", ".xml")): continue
        b = Blocks()
        b.feed(tidy(z.read(f).decode("utf8", "replace")))
        b.flush()
        head, parts, k = "", [], 0

        def emit():
            nonlocal parts, k
            for t in pack(parts, "\n"): chunks.append((n, k, "p", head[:100], t)); k += 1
            parts = []
        for h, t in b.out:
            if h: emit(); head = t
            parts.append(t)
        emit()
    return chunks, len(order)


# --------------------------------------------------------------------------------- Markdown and ESP-IDF docs

def md_chunks(path):
    head, parts, chunks, k = "", [], [], 0
    for block in re.split(r"\n\s*\n", tidy(open(path, encoding="utf8", errors="replace").read())):
        b = block.strip()
        if not b: continue
        if b.startswith("#"):
            for t in pack(parts, "\n"): chunks.append((1, k, "p", head[:100], t)); k += 1
            head, parts = b.split("\n")[0].lstrip("# ").strip(), []
        parts.append(b)
    for t in pack(parts, "\n"): chunks.append((1, k, "p", head[:100], t)); k += 1
    return chunks, 1


def rst_chunks(path):
    lines = tidy(open(path, encoding="utf8", errors="replace").read()).split("\n")
    secs, buf, title = [], [], ""
    i = 0
    while i < len(lines):
        if i + 1 < len(lines) and lines[i].strip() and re.fullmatch(r"([=\-~^*#+\"'`.])\1{2,}", lines[i + 1].strip()) and len(lines[i + 1].strip()) >= len(lines[i].strip()) - 2:
            if buf: secs.append((title, "\n".join(buf)))
            title, buf = re.sub(r":\w+:`([^`]*)`", r"\1", lines[i].strip()), []
            i += 2; continue
        if not re.fullmatch(r"([=\-~^*#+])\1{2,}", lines[i].strip()): buf.append(lines[i])
        i += 1
    if buf: secs.append((title, "\n".join(buf)))
    chunks = []
    for n, (h, body) in enumerate(secs, 1):
        body = re.sub(r":(?:cpp:)?\w+:`~?([^`<]*)(?: <[^`]*>)?`", r"\1", body)
        for k, t in enumerate(pack([b for b in re.split(r"\n\s*\n", body) if b.strip()], "\n")): chunks.append((n, k, "p", h[:100], t))
    return chunks, len(secs)


def text_chunks(path):
    """any other format: its pages from bookfmt, packed in paragraphs"""
    pages = bookfmt.pages(path)
    chunks = []
    for pg, t in enumerate(pages, 1):
        for k, c in enumerate(pack([b for b in re.split(r"\n\s*\n", tidy(t)) if b.strip()], "\n")): chunks.append((pg, k, "p", "", c))
    return chunks, len(pages)


# --------------------------------------------------------------------------------------------------- driver

def relative(path, folder):
    """PATH as seen from FOLDER; on Windows a path on another drive has no such form and stays whole"""
    try:
        return os.path.relpath(path, folder)
    except ValueError:
        return path


def work(job):
    kind, path, _ = job
    try:
        ch, pages = {"pdf": pdf_chunks, "epub": epub_chunks, "md": md_chunks, "idf": rst_chunks}.get(kind, text_chunks)(path)
        return job, ch, pages, None
    except Exception as e:                                        # noqa: BLE001 - reported in the summary
        return job, [], 0, f"{type(e).__name__}: {e}"


def main():
    books, out = sys.argv[1], sys.argv[2]
    get = lambda k: sys.argv[sys.argv.index(k) + 1] if k in sys.argv else None
    rules = []
    for l in open(get("--rules"), encoding="utf8"):
        if l.strip() and not l.startswith("#"): c, rx = l.rstrip("\n").split("\t", 1); rules.append((c, re.compile(rx, re.I)))
    jobs, seen = [], {}
    found, missing = bookfmt.scan(books)
    notes = get("--notebook")
    if notes and os.path.isdir(notes): found += bookfmt.scan(notes)[0]
    for p in found:
        f = os.path.basename(p)
        if os.path.getsize(p) < 200: continue
        h = hashlib.md5(open(p, "rb").read()).hexdigest()
        if h in seen: print(f"identical file skipped: {f} = {seen[h]}"); continue
        seen[h] = f
        stem, ext = os.path.splitext(f)
        jobs.append((ext[1:].lower(), p, re.sub(r" - Unknown(_\d)?$", "", stem, flags=re.I)))
    if missing: print(f"{len(missing)} books need a converter that is not installed (djvulibre or calibre)")
    idf = get("--idf")
    if idf and os.path.isdir(idf):
        for r, _, fs in sorted(os.walk(idf)):
            rel = os.path.relpath(r, idf)
            if rel.split(os.sep)[0] not in ("api-reference", "api-guides", "hw-reference", "get-started", "security"): continue
            for f in sorted(fs):
                if f.endswith(".rst"): jobs.append(("idf", os.path.join(r, f), "ESP-IDF v6.1 docs: " + os.path.join(rel, f)[:-4]))
    os.makedirs(out, exist_ok=True)
    owner = {}
    results = []
    with cf.ProcessPoolExecutor(max(2, (os.cpu_count() or 4) - 2)) as ex:
        for r in ex.map(work, jobs, chunksize=1): results.append(r)
    total = chars = 0
    empty, failed = [], []
    with open(f"{out}/docs.tsv", "w", encoding="utf8") as df, open(f"{out}/chunks.tsv", "w", encoding="utf8") as cfh:
        for did, (job, ch, pages, err) in enumerate(results, 1):
            kind, path, title = job
            if err: failed.append(f"{title}: {err}"); continue
            n = sum(len(c[4]) for c in ch)
            if n < 60 * max(1, pages) and kind == "pdf": empty.append(f"{title} ({pages} pages)")
            if not ch: continue
            hs = [hashlib.md5(re.sub(r"\W+", "", c[4].lower()).encode()).digest()[:8] for c in ch if len(c[4]) > 200]
            c = Counter(owner[h] for h in hs if h in owner)
            d = c.most_common(1)[0][0] if c and c.most_common(1)[0][1] > 0.4 * len(hs) else 0
            for h in hs: owner.setdefault(h, did)
            lang = language(" ".join(x[4] for x in ch[len(ch) // 4:len(ch) // 4 + 60]))
            cls = "standard" if kind == "idf" else next(c for c, rx in rules if rx.search(title))
            rel = "esp-idf:" + os.path.relpath(path, idf) if kind == "idf" else relative(path, books)
            df.write("\t".join(map(str, (did, title.replace("\t", " "), rel, kind, lang, cls, pages, d))) + "\n")
            for pg, k, kd, head, t in ch:
                cfh.write(f"{did}\t{pg}\t{k}\t{kd}\t{head.replace(chr(9), ' ').replace(chr(10), ' ')}\t" + t.replace("\t", " ").replace("\\", "\\\\").replace("\n", "\\n") + "\n")
                total += 1; chars += len(t)
    print(f"{len(results)} documents, {total} chunks, {chars / 1e6:.0f} M characters")
    if failed: print("unreadable:", *failed, sep="\n  ")
    if empty: print("no text layer (need OCR):", *empty, sep="\n  ")


# guarded: worker processes import this file (Python 3.14 starts them with forkserver)
if __name__ == "__main__":
    main()
