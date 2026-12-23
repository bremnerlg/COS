"""COS's installer for Windows 10 and 11, run by install.ps1 once it has found a Python:

  python -X utf8 windows.py install --repo REPO --cores N --ram-mib N [--backend B] [--model SLOT=ID ...]
                                    [--data DIR] [--books DIR] [--archives KEY ...] [--index | --no-index] [--voice | --no-voice]
                                    [--lookup-tools DIR] [--skip STEP ...] [--dry-run] [--yes]

It lays COS out the way the Linux installer does, under the user's home folder:

  ~/.local/share/cartridges          the cartridges, and their Python environment (venv)
  ~/.local/share/cos/agent           Pi's settings for COS (AGENTS.md, models.json, settings.json)
  ~/.local/share/cos/pi              Pi and its packages (manifests/pi/package-lock.json)
  ~/.local/share/llm-models          the models and their llama-server profiles (profiles/SLOT.conf)
  ~/.local/opt/llama.cpp-TAG/FLAVOR  llama.cpp's Windows build (cpu, vulkan, cuda12 or cuda13)
  ~/.local/opt/node-vVERSION-win-ARCH  COS's own Node
  ~/.local/opt/poppler-VERSION       pdftotext, which reads the PDF books
  ~/.local/opt/cos-sandbox-python    the Python that runs the models' code, isolated (cartridges/lib/winbox.py)
  ~/.local/bin                       COS's commands: NAME.exe beside each script
  ~/.config/cos/env                  KEY="value" settings the commands read (LLAMA_DIR, COS_NODE, LOOKUP_BOOKS, ...)
  ~/.config/cos/answers.env          the choices cos-doctor checks for
  ~/.config/cos/windows-install.json the choices made, reused when the installer runs again
  ~/cos-data (or --data)             the Kiwix archives (kiwix), the indexes (index) and COS's notebook

Without --yes a person at a terminal is asked for every choice not given as an option (wizard.py); a later run shows the
saved choices and asks whether to change them.

Steps, in order: files, python, llama, node_pi, git_bash, models, search_tools, sandbox, voice, env, launchers, path, archives, index.
The large downloads and the indexing come last, when COS already runs. --skip leaves any step out. The .exe commands are made the way pip makes its own (distlib's launcher with a zipped __main__.py), so Windows
runs them like any program, Node's spawn included: the extensions start ~/.local/bin/qwen-server and Windows finds
qwen-server.exe.
Every download is checked against the sha256 its manifest pins. Standard library only.
"""
import argparse, importlib.util, io, json, os, re, shutil, subprocess, sys, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import agent, library, wizard                                   # noqa: E402 (the modules beside this one)
from library import fetch, log                                  # noqa: E402

STEPS = ("files", "python", "llama", "node_pi", "git_bash", "models", "search_tools", "sandbox", "voice", "env", "launchers", "path", "archives",
         "index")
SLOTS = ("core", "fast", "abl", "uabl")
DEFAULT_SLOTS = {"core": "qwen35-4b"}                    # the tuned 4B: fits a 4 GB card, and runs on a CPU
BACKENDS = ("auto", "cpu", "vulkan", "cuda12", "cuda13")
CUDA13_DRIVER = 580                                       # the oldest NVIDIA driver (major version) CUDA 13 runs on
PI_PROMPT_TOKENS = 8000                                   # Pi's fixed prompt, as lib/steps.sh counts it
SYSTEM_RAM_MIB = 4096                                     # memory a GPU that shares RAM always leaves to the system
# llama-server --verbose --list-devices: "ggml_vulkan: 0 = NAME (DRIVER) | uma: 1 | ..." (uma: it shares the RAM), and
# "  Vulkan0: NAME (18408 MiB, 17640 MiB free)"
VULKAN_UMA = re.compile(r"ggml_vulkan: (\d+) = .*\| uma: ([01]) ")
VULKAN_MEMORY = re.compile(r"^\s*Vulkan(\d+): .*\((\d+) MiB, \d+ MiB free\)\s*$", re.M)
# the scripts that run on Windows, each started by NAME.exe beside it: the repo's bin/ (in ~/.local/bin), and the
# cartridges' tools (in ~/.local/share/cartridges)
COMMANDS = ("cos", "qwen-server", "cos-job", "cos-tour", "cos-chat", "cos-doctor", "cos-index", "books-index", "book-search",
            "ccheck")
CARTRIDGE_COMMANDS = ("bin/kb", "bin/library-map", "bin/ecalc", "bin/isa", "lookup/bin/lookup", "lookup/bin/lookup-build",
                      "bin/sandbox", "bin/pyrun", "bin/crun", "bin/verify", "bin/mcheck", "bin/vote", "bin/cart-eval")
VOICE_COMMAND = ("cos-voice", "lib/winvoice.py")           # the voice program of Windows; bin/cos-voice is the Linux one
SPEECH_MODELS = ("base", "vad")                           # of manifests/voice-models.tsv: recognition, voice detection
LOOKUP_LINK = "bin/lookup"                                # a link to lookup/bin/lookup, which Windows checks out as text
COS_TRAIN_DIR = ("cartridges", "train")                   # cos-train.exe runs python -m ct.cli from this folder
GIT_WINGET_ID = "Git.Git"                                 # Git for Windows, which brings Git Bash for Pi's bash tool


def read_env(path):
    """KEY=VALUE lines of a file (versions.env), comments and blank lines skipped."""
    out = {}
    with open(path, encoding="utf8") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                out[key] = value
    return out


def read_tsv(path):
    """The rows of a tab-separated manifest, comment lines skipped."""
    with open(path, encoding="utf8") as f:
        return [line.rstrip("\n").split("\t") for line in f if line.strip() and not line.startswith("#")]


def layout(home, versions, arch):
    """Every path the installer writes, under HOME, for the pinned VERSIONS and the machine's ARCH (x64 or arm64)."""
    share = os.path.join(home, ".local", "share")
    return {
        "home": home,
        "cartridges": os.path.join(share, "cartridges"),
        "venv": os.path.join(share, "cartridges", "venv"),
        "agent": os.path.join(share, "cos", "agent"),
        "pi": os.path.join(share, "cos", "pi"),
        "models": os.path.join(share, "llm-models"),
        "llama": os.path.join(home, ".local", "opt", f"llama.cpp-{versions['LLAMA_TAG']}"),
        "node": os.path.join(home, ".local", "opt", f"node-v{versions['NODE_VERSION']}-win-{arch}"),
        "bin": os.path.join(home, ".local", "bin"),
        "config": os.path.join(home, ".config", "cos"),
        "cache": os.path.join(home, ".cache", "cos"),
        "deployed": os.path.join(share, "cos", "training", "deployed.json"),
    }


def unzip_whole(archives, folder, inside=""):
    """The zip ARCHIVES unpacked together into FOLDER, which appears only once every one is unpacked: an interrupted
    run leaves FOLDER.part, which the next run starts again, never a FOLDER with files missing that would be taken for
    a finished one. INSIDE names the archives' one top folder when FOLDER is to hold what is in it."""
    part = folder + ".part"
    shutil.rmtree(part, ignore_errors=True)
    for archive in archives:
        with zipfile.ZipFile(archive) as z:                       # zipfile drops absolute and ".." parts of names
            z.extractall(part)
    shutil.rmtree(folder, ignore_errors=True)                     # an unfinished one an earlier installer left
    os.replace(os.path.join(part, inside) if inside else part, folder)
    shutil.rmtree(part, ignore_errors=True)


def machine_arch():
    """x64 or arm64: the Windows builds this machine runs (PROCESSOR_ARCHITECTURE is AMD64 or ARM64)."""
    return "arm64" if os.environ.get("PROCESSOR_ARCHITECTURE", "").upper() == "ARM64" else "x64"


def copy_tree(src, dest):
    """SRC's files copied over DEST (files only in DEST are kept), without Python's byte-code caches."""
    shutil.copytree(src, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))


def nvidia_gpu():
    """(VRAM in MiB, driver major version) of the first NVIDIA GPU, from nvidia-smi; None without one."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.total,driver_version", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=30).stdout
        vram, driver = [v.strip() for v in out.splitlines()[0].split(",")]
        return int(vram), int(driver.split(".")[0])
    except (OSError, subprocess.SubprocessError, IndexError, ValueError):
        return None


def vulkan_present():
    """The Vulkan loader is installed (a GPU driver with Vulkan put vulkan-1.dll in System32)."""
    system = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "vulkan-1.dll")
    return os.path.isfile(system)


def choose_backend(requested, nvidia, vulkan):
    """The llama.cpp build to try first: the one asked for, else CUDA on an NVIDIA GPU (13 on a driver new enough for
    it, else 12), else Vulkan when a driver provides it, else the CPU build."""
    if requested != "auto": return requested
    if nvidia: return "cuda13" if nvidia[1] >= CUDA13_DRIVER else "cuda12"
    return "vulkan" if vulkan else "cpu"


def backend_chain(backend):
    """The builds tried in order when one does not run here: CUDA, then Vulkan, then the CPU (as on Linux)."""
    return {"cuda12": ["cuda12", "vulkan", "cpu"], "cuda13": ["cuda13", "vulkan", "cpu"],
            "vulkan": ["vulkan", "cpu"]}.get(backend, ["cpu"])


def llama_runs(folder):
    """llama-server.exe in FOLDER starts and reports its version (its DLLs are beside it)."""
    exe = os.path.join(folder, "llama-server.exe")
    try:
        return subprocess.run([exe, "--version"], capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def list_devices(folder):
    """What llama-server.exe in FOLDER says about the GPUs it sees; "" when it does not run."""
    try:
        p = subprocess.run([os.path.join(folder, "llama-server.exe"), "--verbose", "--list-devices"], capture_output=True,
                           text=True, encoding="utf8", errors="replace", timeout=60)
    except (OSError, subprocess.SubprocessError):
        return ""
    return p.stdout + "\n" + p.stderr


def vulkan_gpu(devices):
    """The GPU the Vulkan build should use, from list_devices' text: (llama.cpp's device name, whether it shares the
    RAM, its memory in MiB). A card comes before graphics built into the CPU, then the one with the most memory. None
    when Vulkan sees no GPU."""
    shared = {m[1]: m[2] == "1" for m in VULKAN_UMA.finditer(devices)}
    found = [(f"Vulkan{m[1]}", shared.get(m[1], False), int(m[2])) for m in VULKAN_MEMORY.finditer(devices)]
    return min(found, key=lambda gpu: (gpu[1], -gpu[2]), default=None)


def model_device(flavor, folder, nvidia, ram_mib, devices=list_devices):
    """Where the models run with the installed build: (LLAMA_DEVICE, COS_TIER, the memory in MiB a model may use there).
    A card gives its VRAM; graphics that share the RAM give half of it and leave SYSTEM_RAM_MIB to the system (as
    lib/sys.sh's gpu_budget). LLAMA_DEVICE is "" where llama.cpp's own choice is right (CUDA, or no GPU)."""
    if flavor.startswith("cuda"): return "", "gpu", nvidia[0] if nvidia else 0
    gpu = vulkan_gpu(devices(folder)) if flavor == "vulkan" else None
    if not gpu: return "", "cpu", 0
    name, shares_ram, memory = gpu
    if shares_ram: return name, "igpu", max(0, min(memory, ram_mib // 2, ram_mib - SYSTEM_RAM_MIB))
    return name, "gpu", memory


def install_llama(repo, paths, versions, arch, backend, dry_run=False, runs=llama_runs):
    """llama.cpp's Windows build for the first flavor of BACKEND's chain that has a build for ARCH and runs here,
    unpacked into ~/.local/opt/llama.cpp-TAG/FLAVOR (CUDA builds with their runtime DLLs). Returns (flavor, folder)."""
    assets = {(r[0], r[1]): r for r in read_tsv(os.path.join(repo, "manifests", "llama-assets-windows.tsv"))}
    base = f"https://github.com/ggml-org/llama.cpp/releases/download/{versions['LLAMA_TAG']}/"
    for flavor in backend_chain(backend):
        row = assets.get((flavor, arch))
        if not row: continue
        folder = os.path.join(paths["llama"], flavor)
        if not os.path.isfile(os.path.join(folder, "llama-server.exe")):
            archives = [os.path.join(paths["cache"], file) for file in (row[2], row[4]) if file != "-"]
            for archive, sha in zip(archives, (row[3], row[5])): fetch(base + os.path.basename(archive), archive, sha, dry_run)
            if not dry_run: unzip_whole(archives, folder)          # the build and, for CUDA, its runtime DLLs
        if dry_run:
            log(f"[dry-run] llama.cpp {flavor} in {folder}"); return flavor, folder
        if runs(folder):
            log(f"llama.cpp {versions['LLAMA_TAG']}: {flavor}"); return flavor, folder
        log(f"llama.cpp {flavor} does not run here; trying the next build")
    sys.exit(f"no llama.cpp build runs on this machine ({', '.join(backend_chain(backend))} tried)")


def ngl_ctx(size, need, layers, vram):
    """(GPU layers, context) for a model without a tuned profile that fits: all layers at 24K when the VRAM holds the
    model, else as many layers as fit (none at 1 GiB or less) at 16K. The same rule as lib/catalog.sh's ngl_ctx."""
    if vram >= need: return 999, 24576
    if vram <= 1024: return 0, 16384
    return max(0, min(layers, int(layers * (vram - 1024) / size))), 16384


def chat_template(file):
    """The COS chat template for a model FILE (templates/chat; the same rule as lib/catalog.sh's chat_template)."""
    return "qwen4.jinja" if os.path.basename(file).startswith("Qwen4") else "qwen3.5.jinja"


def model_files(repo, row):
    """(file below the models folder, size in MiB, URL, SHA-256) of every file of catalogue ROW: its own, then its
    further parts (manifests/model-parts.tsv)."""
    parts = read_tsv(os.path.join(repo, "manifests", "model-parts.tsv"))
    return [(row[6], int(row[3]), row[7], row[8])] + [(p[2], int(p[1]), p[3], p[4]) for p in parts if p[0] == row[0]]


def render_profile(repo, row, slot, vram, ram_mib, cores, models):
    """The llama-server profile for the model of catalogue ROW (manifests/models.tsv) in SLOT: its tuned profile when
    the VRAM fits it, else the generic one sized for the VRAM, or the CPU one when no layer fits on a GPU. The same
    templates and substitutions as lib/catalog.sh's render_profile, with this system's path separators."""
    _id, _slot, label, size, need, layers, file, _url, _sha, tpl = row[:10]
    size, need, layers = int(size), int(need), int(layers)
    ckpt = 12 if ram_mib >= 14336 else 6                           # context checkpoints: ~50 MiB each
    model = os.path.join(models, *file.split("/"))
    chat = os.path.join(models, "profiles", chat_template(file))
    tuned = os.path.join(repo, "templates", tpl + ".conf.in")
    if tpl.startswith("profiles/") and os.path.isfile(tuned) and vram >= need:
        text = open(tuned, encoding="utf8").read()
        pairs = {"@MODELS@": models, "@MODEL@": model, "@LABEL@": label, "@CHAT@": chat, "@CKPT@": str(ckpt)}
    else:
        ngl, ctx = ngl_ctx(size, need, layers, vram)
        if not (tpl.startswith("generic") and os.path.isfile(os.path.join(repo, "templates", tpl + ".conf.in"))):
            tpl = "generic"
        if ngl == 0: tpl = "generic-cpu"
        text = open(os.path.join(repo, "templates", tpl + ".conf.in"), encoding="utf8").read()
        pairs = {"@MODEL@": model, "@SLOT@": slot, "@LABEL@": label, "@NGL@": str(ngl), "@CTX@": str(ctx),
                 "@CHAT@": chat, "@CKPT@": str(ckpt), "@THREADS@": str(cores)}
    for key, value in pairs.items():
        text = text.replace(key, value)
    return text


def install_models(repo, paths, slots, vram, ram_mib, cores, dry_run=False):
    """Each chosen slot's model downloaded and its profile written to profiles/SLOT.conf; a skipped slot's profile
    is removed. Then Pi's /model picker lists the slots that have a model (agent.pi_models)."""
    catalogue = {r[0]: r for r in read_tsv(os.path.join(repo, "manifests", "models.tsv")) if len(r) >= 10}
    profiles = os.path.join(paths["models"], "profiles")
    if dry_run:
        for slot in SLOTS: log(f"[dry-run] {slot}: {slots.get(slot, 'skip')}")
        return
    os.makedirs(profiles, exist_ok=True)
    chats = os.path.join(repo, "templates", "chat")
    for name in os.listdir(chats):                                 # the profiles' chat templates
        if name.endswith(".jinja"): shutil.copy(os.path.join(chats, name), os.path.join(profiles, name))
    pairs = []
    for slot in SLOTS:
        conf = os.path.join(profiles, f"{slot}.conf")
        model_id = slots.get(slot, "skip")
        if model_id == "skip":
            if os.path.exists(conf): os.remove(conf)
            continue
        if model_id not in catalogue: sys.exit(f"no model {model_id} in manifests/models.tsv")
        row = catalogue[model_id]
        for file, _size, url, sha in model_files(repo, row): fetch(url, os.path.join(paths["models"], *file.split("/")), sha)
        text = render_profile(repo, row, slot, vram, ram_mib, cores, paths["models"])
        with open(conf, "w", encoding="utf8") as f:
            f.write(text)
        ctx = next((l.split()[1] for l in text.splitlines() if l.startswith("ctx-size ")), "8192")
        pairs.append(f"{slot}={ctx}")
    if pairs:
        os.environ["COS_AGENT_FILE"] = os.path.join(paths["config"], "agent.json")
        os.environ["COS_DEPLOYED_FILE"] = paths["deployed"]
        agent.pi_models(os.path.join(repo, "pi-agent", "models.json"), os.path.join(paths["agent"], "models.json"),
                        os.path.join(paths["agent"], "settings.json"), str(PI_PROMPT_TOKENS), profiles, *pairs)


def install_files(repo, paths):
    """The cartridges, COS's commands and Pi's settings for COS copied into place. The person's settings.json and
    AGENTS.md are kept and merged into the new ones (agent.merge)."""
    copy_tree(os.path.join(repo, "cartridges"), paths["cartridges"])
    copy_tree(os.path.join(repo, "bin"), paths["bin"])
    save = os.path.join(paths["cache"], "pi-agent-user")
    shutil.rmtree(save, ignore_errors=True)
    os.makedirs(save)
    for name in ("settings.json", "AGENTS.md"):
        if os.path.isfile(os.path.join(paths["agent"], name)):
            shutil.copy(os.path.join(paths["agent"], name), os.path.join(save, name))
    copy_tree(os.path.join(repo, "pi-agent"), paths["agent"])
    agent.merge(os.path.join(repo, "pi-agent"), paths["agent"], save)


def venv_python(paths):
    """The Python of the cartridges' environment, on Windows' venv layout."""
    return os.path.join(paths["venv"], "Scripts", "python.exe")


def install_python(repo, paths):
    """The cartridges' Python environment, with every package pinned by hash in manifests/requirements.txt."""
    if not os.path.isfile(venv_python(paths)):
        subprocess.run([sys.executable, "-m", "venv", paths["venv"]], check=True)
    subprocess.run([venv_python(paths), "-m", "pip", "install", "-q", "--disable-pip-version-check", "--require-hashes",
                    "-r", os.path.join(repo, "manifests", "requirements.txt")], check=True)


def install_node_pi(repo, paths, versions, arch):
    """COS's own Node (unpacked into ~/.local/opt) and Pi with the exact packages of manifests/pi/package-lock.json,
    each checked against its hash in the lock; install scripts are skipped (Pi's packages need none)."""
    node_exe = os.path.join(paths["node"], "node.exe")
    if not os.path.isfile(node_exe):
        name = os.path.basename(paths["node"]) + ".zip"
        archive = os.path.join(paths["cache"], name)
        fetch(f"https://nodejs.org/dist/v{versions['NODE_VERSION']}/{name}", archive,
              versions[f"NODE_SHA256_WIN_{arch.upper()}"])
        unzip_whole([archive], paths["node"], inside=os.path.basename(paths["node"]))    # its one folder: node-vVERSION-win-ARCH
    os.makedirs(paths["pi"], exist_ok=True)
    for name in ("package.json", "package-lock.json"):
        shutil.copy(os.path.join(repo, "manifests", "pi", name), os.path.join(paths["pi"], name))
    npm = os.path.join(paths["node"], "node_modules", "npm", "bin", "npm-cli.js")
    env = {**os.environ, "PATH": os.pathsep.join([paths["node"], os.environ.get("PATH", "")])}
    subprocess.run([node_exe, npm, "ci", "--prefix", paths["pi"], "--omit=dev", "--ignore-scripts", "--no-audit",
                    "--no-fund"], check=True, env=env)


def install_search_tools(repo, paths, versions, arch, local, dry_run=False):
    """What the library needs besides Python: pdftotext, the compiled lookup tools, and the embedding model and rerankers
    (manifests/lookup-models.tsv)."""
    models = library_models(repo, paths)
    if dry_run:
        log(f"[dry-run] pdftotext, the search tools and {len(models)} search models"); return
    library.install_poppler(paths, versions, paths["cache"])
    rows = read_tsv(os.path.join(repo, "manifests", "lookup-tools-windows.tsv"))
    library.install_lookup_tools(rows, arch, os.path.join(paths["cartridges"], "lookup", "bin"), paths["cache"], local)
    for url, dest, sha in models: fetch(url, dest, sha)


MAKE_SANDBOX = """import os, sys
sys.path.insert(0, sys.argv[1])
import winbox
python = winbox.make_python(sys.argv[2], sys._base_executable, sys.argv[3])
winbox.check(python)
"""


def install_sandbox(paths, dry_run=False):
    """The sandbox's Python, which pyrun and the other checkers need. It is kept only when a program in it could not get
    out, so without a sandbox that holds nothing runs the models' code."""
    folder = os.path.join(paths["home"], ".local", "opt", "cos-sandbox-python")
    if dry_run: log(f"[dry-run] the code sandbox in {folder}"); return
    packages = os.path.join(paths["cartridges"], "venv", "Lib", "site-packages")
    r = subprocess.run([venv_python(paths), "-X", "utf8", "-c", MAKE_SANDBOX, os.path.join(paths["cartridges"], "lib"), folder, packages],
                       capture_output=True, encoding="utf8", errors="replace")
    if r.returncode == 0: log("the code sandbox holds: no network, no access to your files"); return
    shutil.rmtree(folder, ignore_errors=True)
    log("the code sandbox does not work here, so COS will not run code: " + ((r.stderr.strip().splitlines() or ["no message"])[-1]))


def speech_models(repo, paths):
    """{id: (address, path, sha256)} of whisper.cpp's speech models"""
    return {r[0]: (r[2], os.path.join(paths["models"], "whisper", r[1]), r[3])
            for r in read_tsv(os.path.join(repo, "manifests", "voice-models.tsv"))}


def install_voice(repo, paths, versions, wanted, dry_run=False):
    """Voice on: whisper.cpp with its models, espeak-ng, sox, the presets and vocabulary, and Pi's first voice settings
    (replies spoken, listening for the assistant's name; later choices made in Pi are kept). Voice off: Pi has no voice
    extension and there is no cos-voice; downloads stay for a later yes."""
    extension, command = os.path.join(paths["agent"], "extensions", "voice"), os.path.join(paths["bin"], VOICE_COMMAND[0])
    if dry_run: log(f"[dry-run] voice: {'whisper.cpp, espeak-ng and sox' if wanted else 'off'}"); return
    if not wanted:
        shutil.rmtree(extension, ignore_errors=True)
        for name in (command, command + ".exe"):
            if os.path.isfile(name): os.remove(name)
        return
    library.install_voice_programs(paths, versions, paths["cache"])
    models = speech_models(repo, paths)
    for name in SPEECH_MODELS: fetch(*models[name])
    share = os.path.join(paths["home"], ".local", "share", "cos-voice")
    os.makedirs(share, exist_ok=True)
    shutil.copy(os.path.join(repo, "manifests", "voices.tsv"), share)
    shutil.rmtree(os.path.join(share, "vocab"), ignore_errors=True)
    shutil.copytree(os.path.join(repo, "manifests", "voice-vocab"), os.path.join(share, "vocab"))
    settings = os.path.join(paths["config"], "voice.json")
    if not os.path.exists(settings):
        with open(settings, "w", encoding="utf8") as f: json.dump({"speak": True, "preset": "robot", "wake": True}, f, indent=2)


def voice_env(repo, paths, versions):
    """The VOICE_* lines of the env file"""
    models = speech_models(repo, paths)
    values = {"VOICE_STT": "auto", "VOICE_PRESET": "robot", "VOICE_DOMAINS": "electronics embedded computing",
              "VOICE_MODEL": models["base"][1], "VOICE_VAD": models["vad"][1], **library.voice_folders(paths["home"], versions)}
    return "".join(f'{name}="{value}"\n' for name, value in values.items())


def library_models(repo, paths):
    """[(address, path, sha256)] of the lookup's own small models."""
    return [(r[1], os.path.join(paths["models"], "lookup", r[0]), r[2])
            for r in read_tsv(os.path.join(repo, "manifests", "lookup-models.tsv"))]


def poppler_dir(paths, versions):
    """The folder of the installed pdftotext, or "" (then the one on the PATH is used)."""
    folder = os.path.join(paths["home"], ".local", "opt", f"poppler-{versions['POPPLER_VERSION']}", "bin")
    return folder if os.path.isfile(os.path.join(folder, "pdftotext.exe")) else ""


def answers_text(chosen):
    """~/.config/cos/answers.env, the file install.sh keeps its answers in: what cos-doctor expects to find."""
    yes = {True: "yes", False: "no"}
    return "\n".join(["# written by COS install.ps1", f"DATA_DIR={chosen['data']}", f"BOOKS_DIR={chosen['books']}",
                      f"KIWIX={' '.join(chosen['archives'])}", f"LOOKUP_BUILD={yes[chosen['index']]}", f"VOICE={yes[chosen['voice']]}",
                      "DEVTOOLS=no", "DESKTOP=no"]) + "\n"


def build_indexes(paths, archives):
    """The books' text and kb index and, with ARCHIVES, every lookup index that is missing (cos-index)."""
    cos_index = [venv_python(paths), "-X", "utf8", os.path.join(paths["bin"], "cos-index")]
    env = {**os.environ, "PYTHONUTF8": "1"}
    if subprocess.run([*cos_index, "books"], env=env).returncode != 0:
        log("indexing the books failed: run cos-index books later")
    if archives and subprocess.run([*cos_index, "archives"], env=env).returncode != 0:
        log("indexing stopped: run cos-index to continue")


def env_text(paths, llama_folder, device, tier, chosen, poppler):
    """~/.config/cos/env: the settings COS's commands read (cosplat.setting)."""
    where = library.folders(chosen["data"], chosen["books"])
    lines = ["# written by COS install.ps1",
             f'LLAMA_DIR="{llama_folder}"', f'LLAMA_DEVICE="{device}"',
             f'COS_NODE="{paths["node"]}"', f'COS_AGENT_DIR="{paths["agent"]}"', f'COS_TIER="{tier}"',
             f'LOOKUP_BOOKS="{where["books"]}"', f'LOOKUP_ZIMS="{where["zims"]}"', f'LOOKUP_INDEX="{where["index"]}"',
             f'LOOKUP_NOTEBOOK="{where["notebook"]}"', f'POPPLER_DIR="{poppler}"']
    return "\n".join(lines) + "\n"


def find_console_launcher(paths, arch):
    """The console-program launcher pip itself builds NAME.exe commands from (distlib's t64.exe, or t64-arm.exe on
    ARM64): from the Python running the installer, else from the cartridges' venv. None when neither has pip."""
    name = "t64-arm.exe" if arch == "arm64" else "t64.exe"
    folders = []
    spec = importlib.util.find_spec("pip")
    if spec and spec.submodule_search_locations:
        folders.append(os.path.join(spec.submodule_search_locations[0], "_vendor", "distlib"))
    folders.append(os.path.join(paths["venv"], "Lib", "site-packages", "pip", "_vendor", "distlib"))
    return next((os.path.join(f, name) for f in folders if os.path.isfile(os.path.join(f, name))), None)


def launcher_exe(launcher, python, main):
    """A NAME.exe the way pip makes console commands: the launcher, a #! line naming PYTHON, and a zip holding MAIN as
    __main__.py. The launcher runs PYTHON on the .exe itself, which runs the zip's __main__.py. -X utf8: Pi reads what
    a command prints as UTF-8, and a book title need not fit Windows' own code page."""
    zipped = io.BytesIO()
    with zipfile.ZipFile(zipped, "w") as z:
        z.writestr("__main__.py", main)
    return launcher + b'#!"' + python.encode("utf8") + b'" -X utf8\n' + zipped.getvalue()


# __main__.py of each script command's .exe: the script of the same name beside it (~/.local/bin/cos for cos.exe), run
# as if started directly, so the .exe never needs rebuilding when the script changes. PYTHONUTF8: the Python programs
# it starts use UTF-8 too
SCRIPT_MAIN = """import os, runpy, sys
os.environ.setdefault("PYTHONUTF8", "1")
script = {script}
sys.argv[0] = script
runpy.run_path(script, run_name="__main__")
"""


def launchers(paths):
    """{path of the .exe: its __main__.py} for each Windows command: the scripts, and cos-train, which runs the training
    cartridge's CLI (python -m ct.cli with its folder on the module path)."""
    beside = SCRIPT_MAIN.format(script="os.path.splitext(os.path.abspath(sys.argv[0]))[0]")
    out = {os.path.join(paths["bin"], name + ".exe"): beside for name in COMMANDS}
    for name in CARTRIDGE_COMMANDS: out[os.path.join(paths["cartridges"], *name.split("/")) + ".exe"] = beside
    lookup = os.path.join(paths["cartridges"], "lookup", "bin", "lookup")
    out[os.path.join(paths["cartridges"], *LOOKUP_LINK.split("/")) + ".exe"] = SCRIPT_MAIN.format(script=repr(lookup))
    train = os.path.join(paths["home"], ".local", "share", *COS_TRAIN_DIR)
    name, script = VOICE_COMMAND
    if os.path.isdir(os.path.join(paths["agent"], "extensions", "voice")):
        out[os.path.join(paths["bin"], name + ".exe")] = SCRIPT_MAIN.format(
            script=repr(os.path.join(paths["cartridges"], *script.split("/"))))
    out[os.path.join(paths["bin"], "cos-train.exe")] = ("import runpy, sys\n"
                        f"sys.path.insert(0, {train!r})\n"
                        "sys.argv[0] = 'cos-train'\n"
                        "runpy.run_module('ct.cli', run_name='__main__', alter_sys=True)\n")
    return out


def write_launchers(paths, python, launcher):
    """NAME.exe for each command (see launchers), from LAUNCHER (the launcher program's bytes) and PYTHON, replacing
    the .cmd launchers of earlier installs. A running .exe cannot be overwritten but can be renamed, so one in use is
    moved aside to NAME.exe.old (removed next time)."""
    for dest, main in launchers(paths).items():
        for stale in (dest + ".old", os.path.splitext(dest)[0] + ".cmd"):
            try: os.remove(stale)
            except OSError: pass
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest + ".new", "wb") as f:
            f.write(launcher_exe(launcher, python, main))
        try:
            os.replace(dest + ".new", dest)
        except PermissionError:
            os.replace(dest, dest + ".old")
            os.replace(dest + ".new", dest)


def find_bash(env, exists=os.path.isfile, which=shutil.which):
    """Git Bash (or another bash.exe) for Pi's bash tool: (path, whether Pi needs shellPath to find it). Pi itself
    looks in Program Files and on PATH (skipping System32's WSL bash.exe); a per-user Git for Windows goes to
    %LOCALAPPDATA%\\Programs\\Git, which Pi does not look in. (None, False) when there is none."""
    for var in ("ProgramFiles", "ProgramFiles(x86)"):
        if env.get(var) and exists(os.path.join(env[var], "Git", "bin", "bash.exe")):
            return os.path.join(env[var], "Git", "bin", "bash.exe"), False
    on_path = which("bash.exe")
    system = os.path.join(env.get("SystemRoot", r"C:\Windows"), "System32").lower()
    if on_path and not os.path.dirname(on_path).lower().startswith(system):
        return on_path, False
    if env.get("LOCALAPPDATA"):
        user = os.path.join(env["LOCALAPPDATA"], "Programs", "Git", "bin", "bash.exe")
        if exists(user): return user, True
    return None, False


def install_git_bash(paths, yes):
    """Pi's bash tool runs commands through Git Bash on Windows. Find it, offer to install Git for Windows for this
    user with winget when it is missing (installed without asking with --yes), and point Pi's settings at it
    (shellPath) when Pi would not find it by itself. Pi still chats without it; only its bash tool needs it."""
    bash, needs_setting = find_bash(os.environ)
    if not bash:
        if not shutil.which("winget"):
            log("Git Bash is missing and winget is not here: install Git for Windows for Pi's bash tool"); return
        if not yes and input("Pi's bash tool needs Git Bash. Install Git for Windows for you only with winget? [Y/n] ")\
                .strip().lower() not in ("", "y", "yes"):
            log("Git Bash not installed: Pi's bash tool stays unavailable until Git for Windows is"); return
        subprocess.run(["winget", "install", "--id", GIT_WINGET_ID, "--exact", "--scope", "user", "--silent",
                        "--accept-package-agreements", "--accept-source-agreements"], check=False)
        bash, needs_setting = find_bash(os.environ)
        if not bash:
            log("Git for Windows did not install: Pi's bash tool stays unavailable"); return
    log(f"Git Bash: {bash}")
    if not needs_setting: return
    settings_path = os.path.join(paths["agent"], "settings.json")
    try:
        settings = json.load(open(settings_path, encoding="utf8"))
    except (OSError, ValueError):
        settings = {}
    if settings.get("shellPath") and os.path.isfile(settings["shellPath"]): return   # the person's own choice stays
    settings["shellPath"] = bash
    with open(settings_path, "w", encoding="utf8") as f:
        json.dump(settings, f, indent=2); f.write("\n")


def path_has(value, folder):
    """Whether the PATH VALUE (";"-separated, %VARIABLES% allowed) lists FOLDER, ignoring case and a trailing "\\"."""
    same = lambda p: os.path.normcase(os.path.normpath(os.path.expandvars(p)))
    return any(same(p) == same(folder) for p in value.split(";") if p.strip())


def add_to_user_path(folder):
    """FOLDER added to the user's PATH in the registry (HKCU\\Environment) when missing, and running programs told
    (WM_SETTINGCHANGE), so a new terminal finds COS's commands. Returns True when it was added."""
    import ctypes, winreg                                          # Windows only
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
        try:
            value, kind = winreg.QueryValueEx(key, "Path")
        except FileNotFoundError:
            value, kind = "", winreg.REG_EXPAND_SZ
        if path_has(value, folder): return False
        winreg.SetValueEx(key, "Path", 0, kind, ";".join([p for p in value.split(";") if p] + [folder]))
    HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG, TIMEOUT_MS = 0xFFFF, 0x1A, 0x2, 5000
    ctypes.windll.user32.SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, "Environment", SMTO_ABORTIFHUNG,
                                             TIMEOUT_MS, None)
    return True


def choices(saved, args, home):
    """This run's choices: the ones given on the command line, else the ones of the last install, else the defaults (the
    core slot's 4B model, the build that suits the GPU, the data folder ~/cos-data, no archives and no books). Returns
    (the choices, the names of the given ones)."""
    out = {"backend": saved.get("backend") or "auto", "slots": dict(saved.get("slots") or DEFAULT_SLOTS),
           "data": saved.get("data") or os.path.join(home, "cos-data"), "books": saved.get("books") or "",
           "archives": list(saved.get("archives") or []), "index": bool(saved.get("index")),
           "voice": bool(saved.get("voice"))}
    given = {name for name in ("data", "books", "archives", "index", "voice") if getattr(args, name) is not None}
    if args.backend != "auto": out["backend"] = args.backend
    for name in ("data", "books"):
        if name in given: out[name] = os.path.abspath(os.path.expanduser(getattr(args, name))) if getattr(args, name) else ""
    if out["books"] and not os.path.isdir(out["books"]): sys.exit(f"--books: there is no folder {out['books']}")
    if "archives" in given: out["archives"] = [k.strip() for item in args.archives for k in item.split(",") if k.strip()]
    for name in ("index", "voice"):
        if name in given: out[name] = getattr(args, name)
    for pair in args.model:
        given.add("slots")
        for item in (i.strip() for i in pair.split(",") if i.strip()):
            slot, _, model_id = (part.strip() for part in item.partition("="))
            if slot not in SLOTS or not model_id: sys.exit(f"--model: SLOT=ID with SLOT one of {', '.join(SLOTS)}")
            out["slots"][slot] = model_id
    return out, given


def ask_choices(repo, chosen, given, saved, memory):
    """The choices after asking a person about the ones not GIVEN: all of them the first time, and later only when the
    person wants to change the saved ones."""
    if saved:
        print("\nYour choices of the last time:")
        for slot in SLOTS: print(f"  {slot:<9}{chosen['slots'].get(slot, 'skip')}")
        for name in ("data", "books"): print(f"  {name:<9}{chosen[name] or 'none'}")
        print(f"  {'archives':<9}{' '.join(chosen['archives']) or 'none'}")
        print(f"  {'voice':<9}{'yes' if chosen['voice'] else 'no'}")
        if not wizard.ask_yes("Change them?", False): return chosen
    return wizard.run(chosen, given, [r for r in read_tsv(os.path.join(repo, "manifests", "models.tsv")) if len(r) >= 10],
                      read_tsv(os.path.join(repo, "manifests", "kiwix.tsv")), memory)


def check_model_space(repo, paths, slots):
    """Stop before the first download when the models would not fit on the disk (the archives have their own check)."""
    rows = {r[0]: r for r in read_tsv(os.path.join(repo, "manifests", "models.tsv")) if len(r) >= 10}
    need = sum(library.missing_bytes(size * library.MIB, os.path.join(paths["models"], *file.split("/")))
               for m in slots.values() if m in rows for file, size, _url, _sha in model_files(repo, rows[m]))
    library.check_space(paths["models"], need)


def install(args):
    """Run the install steps in order (see the module's docstring)."""
    repo, home, arch = os.path.abspath(args.repo), os.path.expanduser("~"), machine_arch()
    versions = read_env(os.path.join(repo, "manifests", "versions.env"))
    paths = layout(home, versions, arch)
    state_file = os.path.join(paths["config"], "windows-install.json")
    try:
        saved = json.load(open(state_file, encoding="utf8"))
    except (OSError, ValueError):
        saved = {}
    chosen, given = choices(saved, args, home)
    run = [s for s in STEPS if s not in args.skip]
    if not args.dry_run:
        for d in (paths["config"], paths["cache"], paths["bin"]):
            os.makedirs(d, exist_ok=True)
    nvidia = nvidia_gpu()
    log(f"COS for Windows ({arch}): {args.cores} cores, {args.ram_mib} MiB RAM; steps: {', '.join(run)}")
    if not (args.yes or args.dry_run) and wizard.person_present():
        chosen = ask_choices(repo, chosen, given, saved, nvidia[0] if nvidia else args.ram_mib // 2)
    slots, where = chosen["slots"], library.folders(chosen["data"], chosen["books"])
    if "models" in run and not args.dry_run: check_model_space(repo, paths, slots)

    if "files" in run and not args.dry_run: install_files(repo, paths)
    if "python" in run and not args.dry_run:
        log("installing the cartridges' Python packages (a few minutes)")
        install_python(repo, paths)
    flavor, llama_folder = saved.get("flavor", "cpu"), saved.get("llama_dir", os.path.join(paths["llama"], "cpu"))
    if "llama" in run:
        flavor, llama_folder = install_llama(repo, paths, versions, arch, choose_backend(chosen["backend"], nvidia, vulkan_present()),
                                             args.dry_run)
    device, tier, vram = model_device(flavor, llama_folder, nvidia, args.ram_mib)
    if not args.dry_run:                                            # a dry run has no llama.cpp to ask
        log(f"the models run on the {'CPU' if tier == 'cpu' else f'GPU ({device or flavor}), using up to {vram} MiB'}")
    if "node_pi" in run and not args.dry_run:
        log("installing Node and Pi")
        install_node_pi(repo, paths, versions, arch)
    if "git_bash" in run and not args.dry_run: install_git_bash(paths, args.yes)
    if "models" in run: install_models(repo, paths, slots, vram, args.ram_mib, args.cores, args.dry_run)
    if "search_tools" in run: install_search_tools(repo, paths, versions, arch, args.lookup_tools, args.dry_run)
    if "sandbox" in run: install_sandbox(paths, args.dry_run)
    if "voice" in run: install_voice(repo, paths, versions, chosen["voice"], args.dry_run)
    if args.dry_run:
        if "archives" in run: log(f"[dry-run] archives in {where['zims']}: {' '.join(chosen['archives']) or 'none'}")
        log("[dry-run] nothing was changed"); return
    if "env" in run:
        os.makedirs(where["data"], exist_ok=True)
        with open(os.path.join(paths["config"], "env"), "w", encoding="utf8") as f:
            f.write(env_text(paths, llama_folder, device, tier, chosen, poppler_dir(paths, versions)))
            if chosen["voice"]: f.write(voice_env(repo, paths, versions))
        with open(os.path.join(paths["config"], "answers.env"), "w", encoding="utf8") as f: f.write(answers_text(chosen))
    if "launchers" in run:
        launcher = find_console_launcher(paths, arch)
        if not launcher: sys.exit("no pip in this Python or the cartridges' venv, so COS's commands cannot be made")
        with open(launcher, "rb") as f:
            write_launchers(paths, venv_python(paths) if os.path.isfile(venv_python(paths)) else sys.executable, f.read())
    if "path" in run and add_to_user_path(paths["bin"]):
        log(f"{paths['bin']} is on your PATH from the next terminal you open")
    with open(state_file, "w", encoding="utf8") as f:
        json.dump({**chosen, "flavor": flavor, "llama_dir": llama_folder}, f, indent=2)
    log("COS is installed: open a new terminal and run cos")
    if "archives" in run and chosen["archives"]:
        rows = read_tsv(os.path.join(repo, "manifests", "kiwix.tsv"))
        library.install_archives(library.plan_archives(rows, chosen["archives"], where["zims"]), where["zims"])
    if "index" in run and (chosen["books"] or chosen["index"]):
        build_indexes(paths, chosen["index"] and library.have_lookup_tools(os.path.join(paths["cartridges"], "lookup", "bin")))


def main(argv):
    """Parse the command line and run the install."""
    p = argparse.ArgumentParser(prog="windows.py", description="COS's installer for Windows (run by install.ps1)")
    sub = p.add_subparsers(dest="command", required=True)
    i = sub.add_parser("install", help="install or update COS")
    i.add_argument("--repo", required=True, help="the COS checkout or release folder")
    i.add_argument("--cores", type=int, required=True, help="physical CPU cores (llama.cpp's threads on a CPU)")
    i.add_argument("--ram-mib", type=int, required=True, help="the machine's memory in MiB")
    i.add_argument("--backend", choices=BACKENDS, default="auto", help="the llama.cpp build (default: suits the GPU)")
    i.add_argument("--model", action="append", default=[], help="SLOT=ID (or SLOT=skip), comma-separated or repeated")
    i.add_argument("--data", help="the folder of the archives, the indexes and the notebook (default: ~/cos-data)")
    i.add_argument("--books", help="your books folder, read where it is (empty: none)")
    i.add_argument("--archives", action="append", help="Kiwix archives, KEYs of manifests/kiwix.tsv, comma-separated or repeated")
    i.add_argument("--index", action=argparse.BooleanOptionalAction, default=None, help="build the archives' indexes now")
    i.add_argument("--voice", action=argparse.BooleanOptionalAction, default=None, help="dictation and spoken replies")
    i.add_argument("--lookup-tools", default="", help="a folder with search tools built from cartridges/lookup/src")
    i.add_argument("--skip", action="append", default=[], choices=STEPS, help="a step to leave out")
    i.add_argument("--dry-run", action="store_true", help="say what would be done; change nothing")
    i.add_argument("--yes", action="store_true", help="install what is missing (Git for Windows) without asking")
    args = p.parse_args(argv)
    install(args)


if __name__ == "__main__":
    main(sys.argv[1:])
