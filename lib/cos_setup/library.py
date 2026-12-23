"""The library's part of COS's Windows installer: downloads that resume, the disk-space check, the Kiwix archives, the
search tools and pdftotext, and the folders everything goes in. Standard library only; windows.py runs these steps."""
import hashlib, os, re, shutil, struct, subprocess, sys, time, urllib.error, urllib.parse, urllib.request, zipfile

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(REPO, "cartridges", "lib"))
import cosplat                                                   # noqa: E402 (the platform layer of COS's commands)

CHUNK = 1 << 20                                           # download and hashing block size
MIB, GIB = 1 << 20, 1 << 30
TIMEOUT_S = 60                                            # how long a download may stay silent before it is resumed
TRIES = 8                                                 # attempts in a row that may bring nothing before giving up
RETRY_S = 5                                               # pause before resuming, times the attempts that failed
PROGRESS_S = 30                                           # time between two progress lines of a long download
KEEP_FREE = 10 * GIB                                      # disk space the downloads always leave free
INDEX_SHARE = 0.12                                        # an archive's index (with scratch files), as a share of its size
ZIM_MAGIC = 0x044D495A
ZIM_HEADER = 80                                           # bytes; the checksum's position, at 72, is 16 before the end
SAMPLE_S = 3                                              # how long each mirror's speed is measured
MIRROR = re.compile(r"<(https?://[^>]+)>; *rel=duplicate")   # a mirror's address in a Link header (RFC 6249)
REDIRECTS = 5                                             # how many redirects lead to the server that lists the mirrors
SHA256 = re.compile(r"[0-9a-f]{64}")
LOOKUP_TOOLS = ("lkbuild", "lkbooks", "lkdump", "lookupd")
USER_AGENT = {"User-Agent": "cos-installer"}


def log(text):
    """One line of progress for the person watching the install."""
    print(text, flush=True)


def human(size):
    """A size in bytes as a person reads it."""
    return f"{size / GIB:.1f} GB" if size >= GIB else f"{size / MIB:.0f} MB"


def sha256_of(path):
    """The sha256 of a file, read in blocks."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(CHUNK), b""):
            h.update(block)
    return h.hexdigest()


def open_url(url, start=0):
    """URL opened for reading, from byte START when the server can."""
    headers = {**USER_AGENT, **({"Range": f"bytes={start}-"} if start else {})}
    return urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=TIMEOUT_S)


def remote_size(url):
    """The size of the file at URL in bytes, or 0 when the server does not say."""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=USER_AGENT, method="HEAD"), timeout=TIMEOUT_S) as r:
            return int(r.headers.get("Content-Length") or 0)
    except (OSError, ValueError):
        return 0


class _Stay(urllib.request.HTTPRedirectHandler):
    """Leaves redirects to the caller, who wants the headers that come with them."""

    def redirect_request(self, *args): return None


def mirrors(url):
    """The addresses of URL's mirrors that its server names in Link headers (Kiwix's does), or []."""
    opener = urllib.request.build_opener(_Stay)
    for _ in range(REDIRECTS):
        try:
            with opener.open(urllib.request.Request(url, headers=USER_AGENT, method="HEAD"), timeout=TIMEOUT_S): return []
        except urllib.error.HTTPError as e:
            found = MIRROR.findall(", ".join(e.headers.get_all("Link") or []))
            if found or not e.headers.get("Location"): return found
            url = urllib.parse.urljoin(url, e.headers["Location"])
        except OSError:
            return []
    return []


def speed(url):
    """Bytes a second that URL's server sends, measured for SAMPLE_S; 0 when it does not answer."""
    start, got = time.monotonic(), 0
    try:
        with open_url(url) as r:
            while time.monotonic() - start < SAMPLE_S and (block := r.read(CHUNK // 16)): got += len(block)
    except OSError:
        return 0
    return got / max(time.monotonic() - start, 0.001)


def by_speed(url):
    """The addresses to download URL from, the fastest mirror first and URL itself last."""
    found = mirrors(url)
    if not found: return [url]
    log(f"measuring {len(found)} mirrors")
    speeds = {m: speed(m) for m in found}
    best = sorted(found, key=speeds.get, reverse=True)
    log(f"  {urllib.parse.urlsplit(best[0]).hostname}: {human(speeds[best[0]])} a second")
    return best + [url]


def receive(url, part):
    """Add what is missing of URL to the file PART. Returns whether the file is complete; a connection that breaks
    raises OSError and leaves what has arrived in PART."""
    have = os.path.getsize(part) if os.path.exists(part) else 0
    try:
        r = open_url(url, have)
    except urllib.error.HTTPError as e:
        if e.code == 416 and have: return True                      # nothing is left to send
        raise
    with r:
        resumed = have and getattr(r, "status", None) == 206
        total = int(r.headers.get("Content-Length") or 0) + (have if resumed else 0)
        done, shown = have if resumed else 0, time.monotonic()
        with open(part, "ab" if resumed else "wb") as f:
            while block := r.read(CHUNK):
                f.write(block); done += len(block)
                if time.monotonic() - shown > PROGRESS_S:
                    shown = time.monotonic()
                    log(f"  {human(done)}" + (f" of {human(total)} ({done / total:.0%})" if total else ""))
    return not total or done >= total


def fetch(url, dest, sha, dry_run=False, sources=()):
    """DEST downloaded from URL unless it is already there with the pinned SHA. An interrupted download is kept as
    DEST.part and continues from there, also in a later run. One that does not match is kept as DEST.bad and stops the
    install. Without a SHA (a Kiwix archive that has none published) only the length is checked. SOURCES are mirrors to use
    in place of URL; when one fails, the next one continues."""
    name = os.path.basename(dest)
    if os.path.isfile(dest) and (not sha or sha256_of(dest) == sha):
        log(f"ok (present): {name}"); return
    if dry_run:
        log(f"[dry-run] download {url}"); return
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    part, failed, sources = dest + ".part", 0, list(sources or [url])
    log(f"downloading {name}" + (" (continuing)" if os.path.exists(part) else ""))
    while True:
        before = os.path.getsize(part) if os.path.exists(part) else 0
        try:
            if receive(sources[0], part): break
            error = "the connection closed early"
        except urllib.error.HTTPError as e:
            if e.code < 500 and len(sources) == 1: sys.exit(f"{url}: {e}")      # asking again would not help
            error = e
        except OSError as e:
            error = e
        failed = 0 if os.path.exists(part) and os.path.getsize(part) > before else failed + 1
        if failed >= TRIES: sys.exit(f"could not download {name}: {error}. Run the installer again to continue")
        log(f"  {error}: continuing"); time.sleep(RETRY_S * failed)
        sources.append(sources.pop(0))
    if sha:
        if os.path.getsize(part) > GIB: log(f"checking {name}")
        if sha256_of(part) != sha:
            os.replace(part, dest + ".bad")
            sys.exit(f"checksum mismatch for {name} (kept as {name}.bad)")
    os.replace(part, dest)


def folders(data, books):
    """The library's folders: the data folder and, in it, the archives, the indexes and COS's notebook. The books stay
    where they are; without a books folder, books can be put in the data folder itself."""
    return {"data": data, "books": books or data, "zims": os.path.join(data, "kiwix"), "index": os.path.join(data, "index"),
            "notebook": os.path.join(data, "COS notebook")}


def kiwix_rows(rows):
    """manifests/kiwix.tsv as {key: (folder's address, archive prefix, label)}."""
    return {r[0]: (r[1], r[2], r[3]) for r in rows}


def kiwix_latest(listing, prefix):
    """The newest PREFIX_YYYY-MM.zim named in a download.kiwix.org folder listing (HTML), or ""."""
    return max(re.findall(rf'"({re.escape(prefix)}_\d{{4}}-\d{{2}}[a-z]?\.zim)"', listing), default="")


def kiwix_sha(url):
    """The sha256 Kiwix publishes next to an archive (URL.sha256), or "" when there is none."""
    try:
        with open_url(url + ".sha256") as r:
            m = SHA256.match(r.read(200).decode("ascii", "replace"))
    except OSError:
        return ""
    return m[0] if m else ""


def complete_zim(path):
    """Whether PATH is a whole Kiwix archive: its header names the length it should have."""
    try:
        with open(path, "rb") as f: header = f.read(ZIM_HEADER)
        return len(header) == ZIM_HEADER and struct.unpack_from("<I", header)[0] == ZIM_MAGIC \
            and struct.unpack_from("<Q", header, 72)[0] + 16 == os.path.getsize(path)
    except OSError:
        return False


def present_zim(folder, prefix):
    """The newest whole PREFIX*.zim in FOLDER, or ""."""
    names = sorted((n for n in (os.listdir(folder) if os.path.isdir(folder) else [])
                    if n.startswith(prefix) and n.endswith(".zim")), reverse=True)
    return next((n for n in names if complete_zim(os.path.join(folder, n))), "")


def plan_archives(rows, keys, zims):
    """[(address, file, size)] of the archives of KEYS that are not in the folder ZIMS yet, the latest dump of each. An
    archive that is there stays, also when a newer dump exists."""
    known, plan = kiwix_rows(rows), []
    for key in keys:
        if key not in known: sys.exit(f"no archive {key} in manifests/kiwix.tsv")
        address, prefix, _label = known[key]
        have = present_zim(zims, prefix)
        if have: log(f"ok (present): {have}"); continue
        try:
            with open_url(address) as r: name = kiwix_latest(r.read().decode("utf8", "replace"), prefix)
        except OSError as e:
            sys.exit(f"{address}: {e}")
        if not name: sys.exit(f"no {prefix} archive at {address}")
        plan.append((address + name, name, remote_size(address + name)))
    return plan


def missing_bytes(size, dest):
    """How much of a download of SIZE bytes to DEST is still to come."""
    if os.path.exists(dest): return 0
    part = dest + ".part"
    return max(0, size - (os.path.getsize(part) if os.path.exists(part) else 0))


def check_space(folder, need):
    """Stop the install when NEED more bytes in FOLDER would leave less than KEEP_FREE on its disk."""
    while not os.path.isdir(folder): folder = os.path.dirname(folder)
    free = shutil.disk_usage(folder).free
    if need: log(f"disk space: {human(need)} needed, {human(free)} free in {folder}")
    if need and free - need < KEEP_FREE:
        sys.exit(f"not enough disk space in {folder}: {human(need)} needed, {human(free)} free, and {human(KEEP_FREE)} stays free")


def install_archives(plan, zims):
    """Download the planned archives into the folder ZIMS and check each against the sha256 Kiwix publishes."""
    check_space(zims, sum(int(missing_bytes(size, os.path.join(zims, name)) + size * INDEX_SHARE) for _u, name, size in plan))
    if plan: cosplat.stay_awake()
    for url, name, size in plan:
        log(f"{name}: {human(size)}")
        fetch(url, os.path.join(zims, name), kiwix_sha(url), sources=by_speed(url))


def unpack(archive, root, folders):
    """What the zip ARCHIVE holds under FOLDERS ({folder in the zip: folder below ROOT}) into ROOT."""
    with zipfile.ZipFile(archive) as z:
        for item in z.infolist():
            inside = next((f for f in folders if item.filename.startswith(f)), None)
            if item.is_dir() or inside is None: continue
            dest = os.path.join(root, *(folders[inside] + item.filename[len(inside):]).split("/"))
            if not os.path.abspath(dest).startswith(os.path.join(root, "")): continue
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with z.open(item) as src, open(dest, "wb") as out: shutil.copyfileobj(src, out)


def install_poppler(paths, versions, cache):
    """poppler's pdftotext, which reads the PDF books; returns the folder it is in."""
    version = versions["POPPLER_VERSION"]
    root = os.path.join(paths["home"], ".local", "opt", f"poppler-{version}")
    inside = f"poppler-{version.split('-')[0]}/Library/"
    if not os.path.isfile(os.path.join(root, "bin", "pdftotext.exe")):
        archive = os.path.join(cache, f"poppler-{version}.zip")
        fetch(f"https://github.com/oschwartz10612/poppler-windows/releases/download/v{version}/Release-{version}.zip",
              archive, versions["POPPLER_SHA256_WIN_X64"])
        # the programs and their DLLs, and the character tables of East Asian PDFs (share/poppler)
        unpack(archive, root, {inside + "bin/": "bin/", inside + "share/poppler/": "share/poppler/"})
    return os.path.join(root, "bin")


def voice_folders(home, versions):
    """The folders of the voice programs: {setting: folder}"""
    opt = os.path.join(home, ".local", "opt")
    return {"VOICE_WHISPER_DIR": os.path.join(opt, f"whisper.cpp-{versions['WHISPER_WIN_BUILD']}"),
            "VOICE_ESPEAK_DIR": os.path.join(opt, f"espeak-ng-{versions['ESPEAK_VERSION']}", "eSpeak NG"),
            "VOICE_SOX_DIR": os.path.join(opt, f"sox-{versions['SOX_VERSION']}")}


def install_voice_programs(paths, versions, cache):
    """whisper.cpp, espeak-ng and sox, unpacked without administrator rights. (Their x64 builds also run on arm64.)"""
    folders = voice_folders(paths["home"], versions)
    whisper, espeak, sox = (folders[k] for k in ("VOICE_WHISPER_DIR", "VOICE_ESPEAK_DIR", "VOICE_SOX_DIR"))
    if not os.path.isfile(os.path.join(whisper, "whisper-cli.exe")):
        build = versions["WHISPER_WIN_BUILD"]
        archive = os.path.join(cache, f"whisper-{build}-x64.zip")
        fetch(f"https://github.com/ggml-org/whisper.cpp/releases/download/{build}/whisper-bin-x64.zip", archive, versions["WHISPER_SHA256_WIN_X64"])
        unpack(archive, whisper, {"Release/" + name: name for name in ("whisper-cli.exe", "whisper.dll", "ggml", "parakeet.dll", "llama.dll")})
    if not os.path.isfile(os.path.join(espeak, "espeak-ng.exe")):
        version = versions["ESPEAK_VERSION"]
        package, root = os.path.join(cache, f"espeak-ng-{version}.msi"), os.path.dirname(espeak)
        fetch(f"https://github.com/espeak-ng/espeak-ng/releases/download/{version}/espeak-ng.msi", package, versions["ESPEAK_SHA256_WIN_X64"])
        # /a unpacks the package; msiexec reads its command line itself, so the quotes go where it wants them
        r = subprocess.run(f'msiexec.exe /a "{package}" /qn TARGETDIR="{root}"')
        if r.returncode != 0 or not os.path.isfile(os.path.join(espeak, "espeak-ng.exe")): sys.exit(f"espeak-ng could not be unpacked (msiexec {r.returncode})")
        copy = os.path.join(root, os.path.basename(package))             # msiexec leaves the package there too
        for name in (copy, os.path.join(root, "espeak-ng.msi")):
            if os.path.isfile(name): os.remove(name)
    if not os.path.isfile(os.path.join(sox, "sox.exe")):
        version = versions["SOX_VERSION"]
        archive = os.path.join(cache, f"sox-{version}-win32.zip")
        fetch(f"https://downloads.sourceforge.net/project/sox/sox/{version}/sox-{version}-win32.zip", archive, versions["SOX_SHA256_WIN"])
        unpack(archive, sox, {f"sox-{version}/": ""})
    return folders


def install_lookup_tools(rows, arch, bin_dir, cache, local=""):
    """The lookup's compiled tools into BIN_DIR: from the folder LOCAL (built from cartridges/lookup/src) when given,
    else the build manifests/lookup-tools-windows.tsv pins for ARCH. Returns whether they are installed."""
    if local:
        missing = [t for t in LOOKUP_TOOLS if not os.path.isfile(os.path.join(local, t + ".exe"))]
        if missing: sys.exit(f"no {', '.join(t + '.exe' for t in missing)} in {local}")
        for tool in LOOKUP_TOOLS: put_program(os.path.join(local, tool + ".exe"), os.path.join(bin_dir, tool + ".exe"))
        log(f"search tools: from {local}"); return True
    row = next((r for r in rows if r[0] == arch), None)
    if not row:
        if have_lookup_tools(bin_dir): log("ok (present): search tools"); return True
        log(f"no search tools are published for {arch}: the library stays off (docs/WINDOWS.md tells how to build them)")
        return False
    archive = os.path.join(cache, row[1])
    fetch(row[2], archive, row[3])
    unpacked = os.path.join(cache, "lookup-tools")
    shutil.rmtree(unpacked, ignore_errors=True)
    with zipfile.ZipFile(archive) as z: z.extractall(unpacked)
    return install_lookup_tools(rows, arch, bin_dir, cache, unpacked)


def have_lookup_tools(bin_dir):
    """Whether every compiled lookup tool is in BIN_DIR."""
    return all(os.path.isfile(os.path.join(bin_dir, t + ".exe")) for t in LOOKUP_TOOLS)


def put_program(src, dest):
    """SRC copied over the program DEST. A running .exe cannot be overwritten but can be renamed, so one in use is moved
    aside to DEST.old (removed next time)."""
    try: os.remove(dest + ".old")
    except OSError: pass
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    shutil.copyfile(src, dest + ".new")
    try:
        os.replace(dest + ".new", dest)
    except PermissionError:
        os.replace(dest, dest + ".old")
        os.replace(dest + ".new", dest)
