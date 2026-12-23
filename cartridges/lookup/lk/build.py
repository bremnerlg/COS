"""lookup-build: (re)build the lookup indexes for the Kiwix archives and the books.

  lookup-build pass KEY...      full pass over the archive (text, metadata, aliases); minutes
  lookup-build embed KEY...     1-bit vectors on the GPU; resumable; hours for so and wp
  lookup-build publish KEY...   move finished files into the index folder's KEY/ (atomic, file by file) with a manifest
  lookup-build all [KEY...]     everything, for archives whose published index is missing or out of date
  lookup-build status
  lookup-build clean KEY...     delete scratch text once KEY is published (frees disk space)

Scratch files stay in ~/.local/state/lookup/build (local, never synced). Published files are immutable and portable.
"""
import filecmp, hashlib, json, os, shutil, subprocess, sys, time, urllib.request
from contextlib import contextmanager

from . import conf, svc
from .conf import cosplat

BUILD = os.environ.get("LOOKUP_BUILD") or os.path.join(conf.STATE, "build")
PORT = 9951                                     # the embedding server's, while an index is embedded
VEC_BYTES, ID_BYTES, META_BYTES, ALIAS_BYTES = 48, 4, 24, 16    # one row of vec1.bin, ids.u32, meta.bin, alias.bin
VECTOR_FILES = ("vec1.bin", "ids.u32", "mean.f32", "bonus.u8")
# the published files, vectors last, so a half-synced copy on another machine is simply "keyword only"
PUBLISHED = ("books.xapian", "docs.tsv", "meta.bin", "alias.bin", "inlinks.u32", "tags.txt", "dups.tsv", "zim.uuid",
             "mean.f32", "ids.u32", "bonus.u8", "vec1.bin")
SCRATCH = ("text.tsv", "chunks.tsv", "vec1.bin", "books.xapian")     # what clean deletes
IDF_DOCS = os.path.join(conf.HOME, ".espressif", "v6.1", "esp-idf", "docs", "en")
SERVER_START_SECONDS = 60                       # how long the embedding server may take to answer
REPLACE_SECONDS = 10                            # how long a published file may stay in use while it is replaced


class BuildError(Exception):
    """An index that cannot be built or published; the message says why."""


def kind_of(key):
    """The source's kind: wp (articles), se (Stack Exchange) or bk (the books)."""
    if key not in conf.SOURCES: raise BuildError(f"{key}: no such source in sources.tsv")
    return conf.SOURCES[key]["kind"]


def zim_of(key):
    """The newest archive of a source in the archive folder, or "" (the books have none)."""
    if kind_of(key) == "bk": return ""
    try:
        found = sorted(f for f in os.listdir(conf.ZIMS) if f.startswith(conf.SOURCES[key]["prefix"]) and f.endswith(".zim"))
    except OSError:
        found = []
    return os.path.join(conf.ZIMS, found[-1]) if found else ""


def uuid_of(zim):
    """The UUID in a ZIM file's header, as hex: it changes with every version of an archive."""
    with open(zim, "rb") as f:
        f.seek(8)
        return f.read(16).hex()


def size(folder, name, row=1):
    """How many rows of ROW bytes a file in FOLDER holds (0 without the file)."""
    try:
        return os.path.getsize(os.path.join(folder, name)) // row
    except OSError:
        return 0


def read(folder, name):
    """A small text file's content without its line end, or ""."""
    try:
        with open(os.path.join(folder, name), encoding="utf8") as f:
            return f.read().strip()
    except OSError:
        return ""


def remove(folder, names):
    """Delete the named files of FOLDER that exist."""
    for name in names:
        try:
            os.remove(os.path.join(folder, name))
        except FileNotFoundError:
            pass


def tool(name):
    """The path of a compiled lookup tool."""
    return os.path.join(conf.ROOT, "bin", cosplat.exe(name))


def run(argv):
    """Run one step's program with its output shown; raises BuildError when it fails."""
    try:
        code = subprocess.run(argv).returncode
    except OSError as e:
        raise BuildError(f"{argv[0]}: {e}") from None
    if code != 0: raise BuildError(f"{os.path.basename(argv[0])} failed (exit {code})")


def notebook_args():
    """lkbooks.py's option for COS's notebook when it is kept outside the books folder."""
    notes, books = os.path.normpath(cosplat.notebook_dir(conf.BOOKS)), os.path.normpath(conf.BOOKS)
    outside = not os.path.normcase(notes).startswith(os.path.normcase(books) + os.sep)
    return ["--notebook", notes] if outside else []


def do_pass(key):
    """The full pass over a source: its text and metadata, into BUILD/KEY."""
    out = os.path.join(BUILD, key)
    if kind_of(key) == "bk":
        os.makedirs(out, exist_ok=True)
        remove(out, VECTOR_FILES)
        run([cosplat.venv_python(), "-I", "-B", "-X", "utf8", os.path.join(conf.ROOT, "src", "lkbooks.py"), conf.BOOKS, out,
             "--idf", IDF_DOCS, "--rules", os.path.join(conf.ROOT, "books-classes.tsv"), *notebook_args()])
        run([tool("lkbooks"), out])
        return
    zim = zim_of(key)
    if not zim: raise BuildError(f"{key}: no archive")
    os.makedirs(out, exist_ok=True)
    remove(out, VECTOR_FILES)                                        # belong to the previous text
    run([tool("lkbuild"), kind_of(key), zim, out])


# A text longer than a slot's tokens is found by halving its batch and then cut (lkembed.embed). At 256 tokens that happened
# to one book passage in seven; with 512 the books were embedded 1.7 times as fast (Arc 140V).
EMBED_SLOTS, EMBED_TOKENS = 32, 512


@contextmanager
def embedding_server():
    """The embedding model on the GPU, on PORT, for as long as the with block runs."""
    os.makedirs(BUILD, exist_ok=True)
    log_path = os.path.join(BUILD, "embed-server.log")
    argv = [svc.helper_server(), "-m", os.path.join(conf.MODELS, conf.EMBED_MODEL), "--embedding", "--pooling", "mean",
            "--embd-normalize", "2", "-ngl", "99", *(["--device", conf.LLAMA_DEVICE] if conf.LLAMA_DEVICE else []),
            "-c", str(EMBED_SLOTS * EMBED_TOKENS), "-b", "2048", "-ub", "2048", "-np", str(EMBED_SLOTS), "--host", "127.0.0.1", "--port", str(PORT)]
    env = dict(os.environ)
    if not cosplat.WINDOWS: env["LD_LIBRARY_PATH"] = conf.LLAMA      # Windows finds the DLLs beside the program
    with open(log_path, "wb") as log:
        # on Linux named llama-embed, so that qwen-server (which matches its own folder) never mistakes it for its model
        server = subprocess.Popen(["llama-embed", *argv[1:]] if not cosplat.WINDOWS else argv, executable=argv[0],
                                  stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, env=env)
    try:
        end = time.time() + SERVER_START_SECONDS
        while True:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2) as r:
                    if r.status == 200: break
            except OSError:
                pass
            if server.poll() is not None or time.time() > end:
                raise BuildError("embedding server failed:\n" + "\n".join(read(BUILD, "embed-server.log").splitlines()[-3:]))
            time.sleep(1)
        yield
    finally:
        server.terminate()
        server.wait()


def do_embed(keys):
    """1-bit vectors for each source's text; continues where an interrupted run stopped."""
    with embedding_server():
        for key in keys:
            run([cosplat.venv_python(), "-I", "-B", "-X", "utf8", os.path.join(conf.ROOT, "src", "lkembed.py"),
                 kind_of(key), os.path.join(BUILD, key), "--port", str(PORT)])


def stop_lookupd():
    """End the lookup daemon; the next lookup starts it again with the files published by then."""
    for pid in cosplat.pids_by_program(svc.LOOKUPD): cosplat.terminate(pid)


def put_file(src, dest):
    """Replace DEST by SRC (on the same disk) in one step. Windows refuses while the daemon has DEST mapped, so there it
    is stopped, again when a lookup starts it in between."""
    end = time.time() + REPLACE_SECONDS
    while True:
        try:
            os.replace(src, dest)
            return
        except PermissionError:
            if not cosplat.WINDOWS or time.time() > end: raise
            stop_lookupd()
            time.sleep(0.2)


def model_sha256(folder):
    """The embedding model's hash, recorded with the vectors it made (None without vectors or the model)."""
    path = os.path.join(conf.MODELS, conf.EMBED_MODEL)
    if not size(folder, "vec1.bin", VEC_BYTES) or not os.path.exists(path): return None
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""): h.update(block)
    return h.hexdigest()


def write_manifest(key, folder, zim):
    """FOLDER/manifest.json: what the published index holds and the archive it belongs to. Returns it."""
    books = os.path.exists(os.path.join(folder, "books.xapian"))
    documents = None
    if books:
        with open(os.path.join(folder, "docs.tsv"), "rb") as f: documents = sum(1 for _ in f)
    text = "title (tags)" if size(folder, "meta.bin", META_BYTES) else "book, section. chunk" if books else "title. first paragraph"
    m = {"format": 1, "source": key, "archive": "Books library" if books else os.path.basename(zim),
         "archive_uuid": None if books else read(folder, "zim.uuid"), "documents": documents,
         "built": time.strftime("%Y-%m-%d"), "meta_rows": size(folder, "meta.bin", META_BYTES),
         "alias_rows": size(folder, "alias.bin", ALIAS_BYTES), "vectors": size(folder, "vec1.bin", VEC_BYTES),
         "vector": {"dims": 384, "bits": 1, "bit_order": "little", "model": conf.EMBED_MODEL,
                    "model_sha256": model_sha256(folder), "pooling": "mean", "text": text},
         "note": "little-endian, no paths; valid only with the archive that has this UUID"}
    path = os.path.join(folder, "manifest.json")
    with open(path + ".new", "w", encoding="utf8") as f: json.dump(m, f, indent=1)
    os.replace(path + ".new", path)
    return m


def do_publish(key):
    """Copy the finished files of BUILD/KEY into the index folder. Incomplete vectors are refused; without any, the
    index is published for keyword search and vectors of an earlier text are removed from it."""
    built, dest, zim = os.path.join(BUILD, key), os.path.join(conf.INDEX, key), zim_of(key)
    if kind_of(key) != "bk" and (not zim or read(built, "zim.uuid") != uuid_of(zim)):
        raise BuildError(f"{key}: build belongs to another archive version")
    if kind_of(key) == "bk" and not os.path.exists(os.path.join(built, "books.xapian")):
        raise BuildError(f"{key}: not built yet (lookup-build pass {key})")
    ids, vectors = (os.path.exists(os.path.join(built, f)) for f in ("ids.u32", "vec1.bin"))
    if ids != vectors: raise BuildError(f"{key}: incomplete vector files, not published")
    if ids and size(built, "vec1.bin") != size(built, "ids.u32", ID_BYTES) * VEC_BYTES:
        raise BuildError(f"{key}: vectors incomplete, not published")
    os.makedirs(dest, exist_ok=True)
    for name in PUBLISHED:
        src, to = os.path.join(built, name), os.path.join(dest, name)
        if (name in VECTOR_FILES and not vectors) or not os.path.exists(src): continue
        if os.path.exists(to) and filecmp.cmp(src, to, shallow=False): continue
        part = os.path.join(dest, f".{name}.new")                    # complete before it takes the name
        shutil.copyfile(src, part)
        put_file(part, to)
    if not vectors:
        if cosplat.WINDOWS: stop_lookupd()
        remove(dest, VECTOR_FILES)
    m = write_manifest(key, dest, zim)
    print(f"{key}: published ({m['meta_rows']} meta, {m['alias_rows']} alias, {m['vectors']} vectors)", flush=True)
    stop_lookupd()


def published_keyword(key):
    """The index folder has a keyword index for this archive (vectors are checked by current)."""
    folder = os.path.join(conf.INDEX, key)
    if kind_of(key) == "bk": return os.path.exists(os.path.join(folder, "books.xapian"))
    zim = zim_of(key)
    if not zim or read(folder, "zim.uuid") != uuid_of(zim): return False
    return os.path.exists(os.path.join(folder, "meta.bin" if kind_of(key) == "se" else "alias.bin"))


def current(key):
    """The published keyword index matches the archive, its vectors are complete and its manifest agrees with them."""
    folder = os.path.join(conf.INDEX, key)
    if not published_keyword(key): return False
    try:
        with open(os.path.join(folder, "manifest.json"), encoding="utf8") as f: m = json.load(f)
    except (OSError, ValueError):
        return False
    vectors = size(folder, "vec1.bin", VEC_BYTES)
    if not vectors or vectors != size(folder, "ids.u32", ID_BYTES) or m.get("vectors") != vectors: return False
    return all(m.get(field) == size(folder, name, row) for name, row, field in
               (("meta.bin", META_BYTES, "meta_rows"), ("alias.bin", ALIAS_BYTES, "alias_rows"))
               if os.path.exists(os.path.join(folder, name)))


def do_all(keys):
    """Bring the named sources (all by default) up to date: first every keyword index, so all of them can be searched
    soon, then the vectors, which take hours for the large archives. A source without an archive is left out."""
    todo = []
    for key in keys or [k for k in conf.SOURCES if kind_of(k) == "bk" and os.path.isdir(conf.BOOKS) or zim_of(k)]:
        if current(key): print(f"{key}: up to date", flush=True); continue
        # a published keyword index with its scratch text can finish embedding without another pass
        if not published_keyword(key) or not os.path.exists(os.path.join(BUILD, key, "text.tsv")):
            do_pass(key)
            do_publish(key)
        todo.append(key)
    todo.sort(key=lambda k: size(os.path.join(BUILD, k), "text.tsv"))    # the small ones first
    for key in todo:
        do_embed([key])
        do_publish(key)


def do_clean(key):
    """Delete a published source's scratch text."""
    if not current(key): print(f"{key}: not published yet, kept"); return
    remove(os.path.join(BUILD, key), SCRATCH)
    print(f"{key}: scratch removed")


def status():
    """One line per source: up to date, needs building, or no archive."""
    for key in conf.SOURCES:
        name = "books" if kind_of(key) == "bk" else os.path.basename(zim_of(key))
        if not name: print(f"{key}: no archive")
        else: print(f"{key}: {'up to date' if current(key) else 'needs building'} ({name})")


def main(argv):
    """Run one command; returns the exit code."""
    cmd, keys = argv[0] if argv else "status", argv[1:]
    if cmd in ("all", "embed", "pass"): cosplat.stay_awake()
    try:
        if cmd == "status": status()
        elif cmd == "all": do_all(keys)
        elif cmd == "embed" and keys: do_embed(keys)
        elif cmd in ("pass", "publish", "clean"):
            for key in keys: {"pass": do_pass, "publish": do_publish, "clean": do_clean}[cmd](key)
        else: print(__doc__); return 2
    except BuildError as e:
        print(e, file=sys.stderr); return 1
    return 0
