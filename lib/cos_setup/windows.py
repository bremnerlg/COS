"""COS's installer for Windows 10 and 11, run by install.ps1 once it has found a Python:

  python -X utf8 windows.py install --repo REPO --cores N --ram-mib N [--backend B] [--model SLOT=ID ...]
                                    [--skip STEP ...] [--dry-run] [--yes]

It lays COS out the way the Linux installer does, under the user's home folder:

  ~/.local/share/cartridges          the cartridges, and their Python environment (venv)
  ~/.local/share/cos/agent           Pi's settings for COS (AGENTS.md, models.json, settings.json)
  ~/.local/share/cos/pi              Pi and its packages (manifests/pi/package-lock.json)
  ~/.local/share/llm-models          the models and their llama-server profiles (profiles/SLOT.conf)
  ~/.local/opt/llama.cpp-TAG/FLAVOR  llama.cpp's Windows build (cpu, vulkan, cuda12 or cuda13)
  ~/.local/opt/node-vVERSION-win-ARCH  COS's own Node
  ~/.local/bin                       cos, qwen-server, cos-job and cos-train: NAME.exe beside each script
  ~/.config/cos/env                  KEY="value" settings the commands read (LLAMA_DIR, COS_NODE, ...)
  ~/.config/cos/windows-install.json the choices made, reused when the installer runs again

Steps, in order: files, python, llama, node_pi, git_bash, models, env, launchers, path. --skip leaves any of them
out. The .exe commands are made the way pip makes its own (distlib's launcher with a zipped __main__.py), so Windows
runs them like any program, Node's spawn included: the extensions start ~/.local/bin/qwen-server and Windows finds
qwen-server.exe.
Every download is checked against the sha256 its manifest pins. Standard library only.
"""
import argparse, hashlib, importlib.util, io, json, os, re, shutil, subprocess, sys, urllib.request, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import agent                                                    # noqa: E402 (the module beside this one)

STEPS = ("files", "python", "llama", "node_pi", "git_bash", "models", "env", "launchers", "path")
SLOTS = ("core", "fast", "abl", "uabl")
DEFAULT_SLOTS = {"core": "qwen35-4b"}                    # the tuned 4B: fits a 4 GB card, and runs on a CPU
BACKENDS = ("auto", "cpu", "vulkan", "cuda12", "cuda13")
CUDA13_DRIVER = 580                                       # the oldest NVIDIA driver (major version) CUDA 13 runs on
PI_PROMPT_TOKENS = 8000                                   # Pi's fixed prompt, as lib/steps.sh counts it
CHUNK = 1 << 20                                           # download and hashing block size
SYSTEM_RAM_MIB = 4096                                     # memory a GPU that shares RAM always leaves to the system
# llama-server --verbose --list-devices: "ggml_vulkan: 0 = NAME (DRIVER) | uma: 1 | ..." (uma: it shares the RAM), and
# "  Vulkan0: NAME (18408 MiB, 17640 MiB free)"
VULKAN_UMA = re.compile(r"ggml_vulkan: (\d+) = .*\| uma: ([01]) ")
VULKAN_MEMORY = re.compile(r"^\s*Vulkan(\d+): .*\((\d+) MiB, \d+ MiB free\)\s*$", re.M)
# the scripts of the repo's bin/ that run on Windows, each started by NAME.exe beside it in ~/.local/bin
COMMANDS = ("cos", "qwen-server", "cos-job")
COS_TRAIN_DIR = ("cartridges", "train")                   # cos-train.exe runs python -m ct.cli from this folder
GIT_WINGET_ID = "Git.Git"                                 # Git for Windows, which brings Git Bash for Pi's bash tool


def log(text):
    """One line of progress for the person watching the install."""
    print(text, flush=True)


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


def machine_arch():
    """x64 or arm64: the Windows builds this machine runs (PROCESSOR_ARCHITECTURE is AMD64 or ARM64)."""
    return "arm64" if os.environ.get("PROCESSOR_ARCHITECTURE", "").upper() == "ARM64" else "x64"


def sha256_of(path):
    """The sha256 of a file, read in blocks."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(CHUNK), b""):
            h.update(block)
    return h.hexdigest()


def fetch(url, dest, sha, dry_run=False):
    """DEST downloaded from URL unless it is already there with the pinned SHA. A download that does not match is
    kept as DEST.bad and stops the install."""
    name = os.path.basename(dest)
    if os.path.isfile(dest) and sha256_of(dest) == sha:
        log(f"ok (present): {name}"); return
    if dry_run:
        log(f"[dry-run] download {url}"); return
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    log(f"downloading {name}")
    part = dest + ".part"
    with urllib.request.urlopen(url) as r, open(part, "wb") as f:
        shutil.copyfileobj(r, f, CHUNK)
    if sha256_of(part) != sha:
        os.replace(part, dest + ".bad")
        sys.exit(f"checksum mismatch for {name} (kept as {name}.bad)")
    os.replace(part, dest)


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
            for file, sha in ((row[2], row[3]), (row[4], row[5])):
                if file == "-": continue
                archive = os.path.join(paths["cache"], file)
                fetch(base + file, archive, sha, dry_run)
                if dry_run: continue
                with zipfile.ZipFile(archive) as z:               # zipfile drops absolute and ".." parts of names
                    z.extractall(folder)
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


def render_profile(repo, row, slot, vram, ram_mib, cores, models):
    """The llama-server profile for the model of catalogue ROW (manifests/models.tsv) in SLOT: its tuned profile when
    the VRAM fits it, else the generic one sized for the VRAM, or the CPU one when no layer fits on a GPU. The same
    templates and substitutions as lib/catalog.sh's render_profile, with this system's path separators."""
    _id, _slot, label, size, need, layers, file, _url, _sha, tpl = row[:10]
    size, need, layers = int(size), int(need), int(layers)
    ckpt = 12 if ram_mib >= 14336 else 6                           # context checkpoints: ~50 MiB each
    model = os.path.join(models, *file.split("/"))
    chat = os.path.join(models, "profiles", "qwen3.5.jinja")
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
    shutil.copy(os.path.join(repo, "templates", "chat", "qwen3.5.jinja"), os.path.join(profiles, "qwen3.5.jinja"))
    pairs = []
    for slot in SLOTS:
        conf = os.path.join(profiles, f"{slot}.conf")
        model_id = slots.get(slot, "skip")
        if model_id == "skip":
            if os.path.exists(conf): os.remove(conf)
            continue
        if model_id not in catalogue: sys.exit(f"no model {model_id} in manifests/models.tsv")
        row = catalogue[model_id]
        fetch(row[7], os.path.join(paths["models"], *row[6].split("/")), row[8])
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
        with zipfile.ZipFile(archive) as z:                       # the archive's one folder is node-vVERSION-win-ARCH
            z.extractall(os.path.dirname(paths["node"]))
    os.makedirs(paths["pi"], exist_ok=True)
    for name in ("package.json", "package-lock.json"):
        shutil.copy(os.path.join(repo, "manifests", "pi", name), os.path.join(paths["pi"], name))
    npm = os.path.join(paths["node"], "node_modules", "npm", "bin", "npm-cli.js")
    env = {**os.environ, "PATH": os.pathsep.join([paths["node"], os.environ.get("PATH", "")])}
    subprocess.run([node_exe, npm, "ci", "--prefix", paths["pi"], "--omit=dev", "--ignore-scripts", "--no-audit",
                    "--no-fund"], check=True, env=env)


def env_text(paths, llama_folder, device, tier):
    """~/.config/cos/env: the settings COS's commands read (cosplat.setting)."""
    lines = ["# written by COS install.ps1",
             f'LLAMA_DIR="{llama_folder}"', f'LLAMA_DEVICE="{device}"',
             f'COS_NODE="{paths["node"]}"', f'COS_AGENT_DIR="{paths["agent"]}"', f'COS_TIER="{tier}"']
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
    __main__.py. The launcher runs PYTHON on the .exe itself, which runs the zip's __main__.py."""
    zipped = io.BytesIO()
    with zipfile.ZipFile(zipped, "w") as z:
        z.writestr("__main__.py", main)
    return launcher + b'#!"' + python.encode("utf8") + b'"\n' + zipped.getvalue()


# __main__.py of each script command's .exe: the script of the same name beside it (~/.local/bin/cos for cos.exe), run
# as if started directly, so the .exe never needs rebuilding when the script changes
SCRIPT_MAIN = """import os, runpy, sys
script = os.path.splitext(os.path.abspath(sys.argv[0]))[0]
sys.argv[0] = script
runpy.run_path(script, run_name="__main__")
"""


def launchers(paths):
    """{NAME: __main__.py} for each Windows command's .exe in ~/.local/bin: the scripts, and cos-train, which runs the
    training cartridge's CLI (python -m ct.cli with its folder on the module path)."""
    out = {name: SCRIPT_MAIN for name in COMMANDS}
    train = os.path.join(paths["home"], ".local", "share", *COS_TRAIN_DIR)
    out["cos-train"] = ("import runpy, sys\n"
                        f"sys.path.insert(0, {train!r})\n"
                        "sys.argv[0] = 'cos-train'\n"
                        "runpy.run_module('ct.cli', run_name='__main__', alter_sys=True)\n")
    return out


def write_launchers(paths, python, launcher):
    """NAME.exe for each command (see launchers), from LAUNCHER (the launcher program's bytes) and PYTHON, replacing
    the .cmd launchers of earlier installs. A running .exe cannot be overwritten but can be renamed, so one in use is
    moved aside to NAME.exe.old (removed next time)."""
    for name, main in launchers(paths).items():
        dest = os.path.join(paths["bin"], name + ".exe")
        for stale in (dest + ".old", os.path.join(paths["bin"], name + ".cmd")):
            try: os.remove(stale)
            except OSError: pass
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


def add_to_user_path(folder):
    """FOLDER added to the user's PATH in the registry (HKCU\\Environment) when missing, and running programs told
    (WM_SETTINGCHANGE), so a new terminal finds COS's commands. Returns True when it was added."""
    import ctypes, winreg                                          # Windows only
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
        try:
            value, kind = winreg.QueryValueEx(key, "Path")
        except FileNotFoundError:
            value, kind = "", winreg.REG_EXPAND_SZ
        parts = [p for p in value.split(";") if p]
        if any(os.path.normcase(os.path.expandvars(p)) == os.path.normcase(folder) for p in parts): return False
        winreg.SetValueEx(key, "Path", 0, kind, ";".join(parts + [folder]))
    HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG, TIMEOUT_MS = 0xFFFF, 0x1A, 0x2, 5000
    ctypes.windll.user32.SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, "Environment", SMTO_ABORTIFHUNG,
                                             TIMEOUT_MS, None)
    return True


def choices(saved, backend, models):
    """The backend and slot models for this run: the ones given on the command line, else the ones of the last
    install, else the defaults (the core slot's 4B model, the build that suits the GPU)."""
    slots = dict(saved.get("slots") or DEFAULT_SLOTS)
    for pair in models:
        for item in pair.split(","):
            slot, _, model_id = item.partition("=")
            if slot not in SLOTS or not model_id: sys.exit(f"--model: SLOT=ID with SLOT one of {', '.join(SLOTS)}")
            slots[slot] = model_id
    if backend == "auto" and saved.get("backend"): backend = saved["backend"]
    return backend, slots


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
    backend, slots = choices(saved, args.backend, args.model)
    run = [s for s in STEPS if s not in args.skip]
    if not args.dry_run:
        for d in (paths["config"], paths["cache"], paths["bin"]):
            os.makedirs(d, exist_ok=True)
    nvidia = nvidia_gpu()
    log(f"COS for Windows ({arch}): {args.cores} cores, {args.ram_mib} MiB RAM; steps: {', '.join(run)}")

    if "files" in run and not args.dry_run: install_files(repo, paths)
    if "python" in run and not args.dry_run:
        log("installing the cartridges' Python packages (a few minutes)")
        install_python(repo, paths)
    flavor, llama_folder = saved.get("flavor", "cpu"), saved.get("llama_dir", os.path.join(paths["llama"], "cpu"))
    if "llama" in run:
        flavor, llama_folder = install_llama(repo, paths, versions, arch, choose_backend(backend, nvidia, vulkan_present()),
                                             args.dry_run)
    device, tier, vram = model_device(flavor, llama_folder, nvidia, args.ram_mib)
    if not args.dry_run:                                            # a dry run has no llama.cpp to ask
        log(f"the models run on the {'CPU' if tier == 'cpu' else f'GPU ({device or flavor}), using up to {vram} MiB'}")
    if "node_pi" in run and not args.dry_run:
        log("installing Node and Pi")
        install_node_pi(repo, paths, versions, arch)
    if "git_bash" in run and not args.dry_run: install_git_bash(paths, args.yes)
    if "models" in run: install_models(repo, paths, slots, vram, args.ram_mib, args.cores, args.dry_run)
    if args.dry_run:
        log("[dry-run] nothing was changed"); return
    if "env" in run:
        with open(os.path.join(paths["config"], "env"), "w", encoding="utf8") as f:
            f.write(env_text(paths, llama_folder, device, tier))
    if "launchers" in run:
        launcher = find_console_launcher(paths, arch)
        if not launcher: sys.exit("no pip in this Python or the cartridges' venv, so COS's commands cannot be made")
        with open(launcher, "rb") as f:
            write_launchers(paths, venv_python(paths) if os.path.isfile(venv_python(paths)) else sys.executable, f.read())
    if "path" in run and add_to_user_path(paths["bin"]):
        log(f"{paths['bin']} is on your PATH from the next terminal you open")
    with open(state_file, "w", encoding="utf8") as f:
        json.dump({"backend": backend, "slots": slots, "flavor": flavor, "llama_dir": llama_folder}, f, indent=2)
    log("COS is installed: open a new terminal and run cos")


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
    i.add_argument("--skip", action="append", default=[], choices=STEPS, help="a step to leave out")
    i.add_argument("--dry-run", action="store_true", help="say what would be done; change nothing")
    i.add_argument("--yes", action="store_true", help="install what is missing (Git for Windows) without asking")
    args = p.parse_args(argv)
    install(args)


if __name__ == "__main__":
    main(sys.argv[1:])
