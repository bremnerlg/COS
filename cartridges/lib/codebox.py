"""What the tools that check code share (pyrun, crun, ccheck, verify): running a program in the sandbox, the sandbox's
Python, output cut to a small model's context, and Visual Studio's C compiler on Windows. Standard library only."""
import glob, os, subprocess, sys

import cosplat

BIN = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "bin")
TIMED_OUT = (124, 137)                           # the sandbox's exit codes for a program it stopped
VSWHERE = r"Microsoft Visual Studio\Installer\vswhere.exe"
VC_TOOLS = "Microsoft.VisualStudio.Component.VC.Tools.x86.x64"
SDK_KEY = r"SOFTWARE\WOW6432Node\Microsoft\Microsoft SDKs\Windows\v10.0"
NO_COMPILER = ("FAIL: no C compiler here: the user can install Visual Studio Build Tools with its C++ workload "
               "(winget install Microsoft.VisualStudio.2022.BuildTools). Do not retry; say the code is unchecked.")


def sandboxed(argv, work, seconds, memory_mib, env=None):
    """(exit code, output) of ARGV run in the sandbox in WORK"""
    p = subprocess.run([sys.executable, os.path.join(BIN, "sandbox"), "-t", str(seconds), "-m", str(memory_mib), work, *argv],
                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    return p.returncode, p.stdout.decode("utf8", "replace").replace("\r\n", "\n").strip("\n")


def python():
    """The Python that runs scripts in the sandbox, with the cartridges' packages: on Windows the sandbox's own copy, which
    the installer makes (COS_SANDBOX_PYTHON names another)."""
    if not cosplat.WINDOWS: return cosplat.venv_python()
    return os.environ.get("COS_SANDBOX_PYTHON") or cosplat.home(".local", "opt", "cos-sandbox-python", "python.exe")


def show(text, limit):
    """Print the first LIMIT lines of TEXT and how many there are."""
    lines = text.split("\n")
    print("\n".join(lines[:limit]))
    if len(lines) > limit: print(f"... ({len(lines)} lines total, output truncated)")


def msvc():
    """(cl.exe, the environment it needs, the folder of its run-time DLLs) of the newest Visual Studio, or None"""
    program = os.path.join(os.environ.get("ProgramFiles(x86)", ""), VSWHERE)
    if not os.path.isfile(program): return None
    found = subprocess.run([program, "-latest", "-products", "*", "-requires", VC_TOOLS, "-property", "installationPath", "-utf8"],
                           capture_output=True, encoding="utf8").stdout.strip()
    tools = sorted(glob.glob(os.path.join(glob.escape(found), "VC", "Tools", "MSVC", "*"))) if found else []
    sdk = _windows_sdk()
    if not tools or not sdk: return None
    folder = os.path.join(tools[-1], "bin", "Hostx64", "x64")
    root, version = sdk
    include = [os.path.join(tools[-1], "include"), *(os.path.join(root, "Include", version, n) for n in ("ucrt", "um", "shared"))]
    lib = [os.path.join(tools[-1], "lib", "x64"), *(os.path.join(root, "Lib", version, n, "x64") for n in ("ucrt", "um"))]
    env = {**os.environ, "INCLUDE": os.pathsep.join(include), "LIB": os.pathsep.join(lib), "VSLANG": "1033",
           "PATH": os.pathsep.join([folder, os.environ.get("PATH", "")])}
    return os.path.join(folder, "cl.exe"), env, folder


def _windows_sdk():
    """(folder, version) of the newest Windows SDK, or None"""
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, SDK_KEY) as key: root = winreg.QueryValueEx(key, "InstallationFolder")[0]
    except OSError:
        return None
    versions = [v for v in os.listdir(os.path.join(root, "Include")) if os.path.isdir(os.path.join(root, "Include", v, "ucrt"))]
    return (root, max(versions, key=lambda v: [int(n) for n in v.split(".") if n.isdigit()])) if versions else None
