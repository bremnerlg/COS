"""The code sandbox on Windows: a program runs in an AppContainer inside a job object (bin/sandbox uses bubblewrap on
Linux).

Two locks hold a program, and Windows opens a file or registry key only when both allow it:
- The AppContainer reads and writes only what names it: its work folder, the sandbox's own Python (make_python), and what
  Windows opens to the most restricted apps (Windows and Program Files; it is a "less privileged" container).
- In its token the user's own identity counts only for refusals, so what is open to the user alone stays closed. The
  container needs a capability to read the registry (Python does not start without), which without this would open
  HKEY_CURRENT_USER and any key in its Environment.

It has no network, not even this computer's own services,
because it is given no network capability. Each run is a container of its own, so two runs cannot read each other's
work folders. The job ends every program of the run together and limits memory, processes and the use of the desktop.

A run that cannot be set up raises OSError and starts nothing. Standard library only.
"""
import ctypes, os, shutil, socket, subprocess, sys, tempfile, threading, uuid

import cosplat

TIMED_OUT = 124                                  # the exit code of a run that was stopped (as timeout's on Linux)
MAX_PROCESSES = 64
READ_REGISTRY = "registryRead"                   # Windows' capability to read the registry
EVERY_USER = "*S-1-5-32-545"                     # the group Users
PROFILE = "cos.sandbox."                         # the containers' names: this, the process id and a random part
TOOLS = "cosSandboxTools"                        # the capability that opens the sandbox's Python and its packages
SYSTEM_VARIABLES = ("SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "NUMBER_OF_PROCESSORS",
                    "PROCESSOR_ARCHITECTURE", "ProgramFiles", "ProgramData", "OS", "LOCALAPPDATA")
PYTHON_LEFT_OUT = ("__pycache__", "site-packages", "test", "tests", "idlelib", "tkinter", "turtledemo", "ensurepip")
PYTHON_FOLDERS = ("DLLs", "Lib")
PACKAGES_LINK = "cos-packages.pth"               # names the cartridges' site-packages folder in the sandbox's Python
SITE_CUSTOMIZE = """# Made by lib/winbox.py. A folder made with mode 0o700 (tempfile's) is open to the user but not to the sandbox's
# container, so the mode is left out: the container's folders are private already.
import os

_mkdir = os.mkdir


def mkdir(path, mode=0o777, *, dir_fd=None):
    return _mkdir(path, dir_fd=dir_fd)


os.mkdir = mkdir
"""

EXTENDED_STARTUPINFO, CREATE_UNICODE, CREATE_NO_WINDOW = 0x80000, 0x400, 0x08000000
USE_STD_HANDLES = 0x100
ATTRIBUTE_CAPABILITIES, ATTRIBUTE_HANDLES, ATTRIBUTE_JOBS, ATTRIBUTE_ALL_APPS = 0x20009, 0x20002, 0x2000D, 0x2000F
OPT_OUT = 1                                      # of what is open to all apps
TOKEN_ACCESS = 0x0001 | 0x0002 | 0x0008 | 0x0080 # assign to a process, duplicate, query, change its defaults
NO_PRIVILEGES = 0x1                              # leaves only the one that lets a program pass through folders
TOKEN_USER, TOKEN_DEFAULT_ACCESS, TOKEN_LOGON = 1, 6, 28
JOB_LIMITS_CLASS, JOB_UI_CLASS = 9, 4
LIMIT_PROCESSES, LIMIT_JOB_MEMORY, LIMIT_NO_ERROR_BOX, LIMIT_KILL_ON_CLOSE = 0x8, 0x200, 0x400, 0x2000
UI_ALL = 0xFF                                    # no clipboard data, other programs' windows, desktop settings, sign-out
GROUP_ENABLED = 0x4
WAIT_TIMEOUT = 0x102


class SidAndAttributes(ctypes.Structure):
    _fields_ = [("sid", ctypes.c_void_p), ("attributes", ctypes.c_ulong)]


class SecurityCapabilities(ctypes.Structure):
    _fields_ = [("container", ctypes.c_void_p), ("capabilities", ctypes.POINTER(SidAndAttributes)),
                ("count", ctypes.c_ulong), ("reserved", ctypes.c_ulong)]


class StartupInfo(ctypes.Structure):
    _fields_ = [("cb", ctypes.c_ulong), ("reserved", ctypes.c_wchar_p), ("desktop", ctypes.c_wchar_p),
                ("title", ctypes.c_wchar_p), ("numbers", ctypes.c_ulong * 7), ("flags", ctypes.c_ulong),
                ("show", ctypes.c_ushort), ("cb2", ctypes.c_ushort), ("reserved2", ctypes.c_void_p),
                ("stdin", ctypes.c_void_p), ("stdout", ctypes.c_void_p), ("stderr", ctypes.c_void_p),
                ("attributes", ctypes.c_void_p)]


class ProcessInformation(ctypes.Structure):
    _fields_ = [("process", ctypes.c_void_p), ("thread", ctypes.c_void_p), ("pid", ctypes.c_ulong), ("tid", ctypes.c_ulong)]


class JobLimits(ctypes.Structure):
    _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64), ("flags", ctypes.c_ulong),
                ("min_set", ctypes.c_size_t), ("max_set", ctypes.c_size_t), ("processes", ctypes.c_ulong),
                ("affinity", ctypes.c_size_t), ("priority", ctypes.c_ulong), ("scheduling", ctypes.c_ulong),
                ("io", ctypes.c_uint64 * 6), ("process_memory", ctypes.c_size_t), ("job_memory", ctypes.c_size_t),
                ("peak_process", ctypes.c_size_t), ("peak_job", ctypes.c_size_t)]


def _api():
    """(kernel32, advapi32, userenv, kernelbase) with the argument types the calls here need"""
    k, a, u, b = (ctypes.WinDLL(n, use_last_error=True) for n in ("kernel32", "advapi32", "userenv", "kernelbase"))
    p, d, w = ctypes.c_void_p, ctypes.c_ulong, ctypes.c_wchar_p
    k.CreateJobObjectW.argtypes, k.CreateJobObjectW.restype = [p, w], p
    k.SetInformationJobObject.argtypes = [p, ctypes.c_int, p, d]
    k.TerminateJobObject.argtypes = [p, ctypes.c_uint]
    k.InitializeProcThreadAttributeList.argtypes = [p, d, d, ctypes.POINTER(ctypes.c_size_t)]
    k.UpdateProcThreadAttribute.argtypes = [p, d, ctypes.c_size_t, p, ctypes.c_size_t, p, p]
    k.DeleteProcThreadAttributeList.argtypes, k.DeleteProcThreadAttributeList.restype = [p], None
    k.GetCurrentProcess.restype = p
    k.WaitForSingleObject.argtypes = [p, d]
    k.GetExitCodeProcess.argtypes = [p, ctypes.POINTER(d)]
    k.CloseHandle.argtypes = [p]
    a.ConvertSidToStringSidW.argtypes = [p, ctypes.POINTER(p)]
    a.OpenProcessToken.argtypes = [p, d, ctypes.POINTER(p)]
    a.GetTokenInformation.argtypes = [p, ctypes.c_int, p, d, ctypes.POINTER(d)]
    a.SetTokenInformation.argtypes = [p, ctypes.c_int, p, d]
    a.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [w, d, ctypes.POINTER(p), p]
    a.GetSecurityDescriptorDacl.argtypes = [p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(p), ctypes.POINTER(ctypes.c_int)]
    a.CreateRestrictedToken.argtypes = [p, d, d, p, d, p, d, p, ctypes.POINTER(p)]
    a.CreateProcessAsUserW.argtypes = [p, w, w, p, p, ctypes.c_int, d, p, w, p, p]
    u.CreateAppContainerProfile.argtypes = [w, w, w, p, d, ctypes.POINTER(p)]
    u.DeleteAppContainerProfile.argtypes = [w]
    u.GetAppContainerFolderPath.argtypes = [w, ctypes.POINTER(p)]
    b.DeriveCapabilitySidsFromName.argtypes = [w, ctypes.POINTER(ctypes.POINTER(p)), ctypes.POINTER(d),
                                               ctypes.POINTER(ctypes.POINTER(p)), ctypes.POINTER(d)]
    return k, a, u, b


def _check(ok, what):
    """Raise the last Windows error, naming WHAT, unless OK."""
    if not ok:
        code = ctypes.get_last_error()
        raise OSError(code, f"{what}: {ctypes.FormatError(code).strip()}")


def _sid_text(sid):
    """S-1-... for a SID"""
    text = ctypes.c_void_p()
    _check(_api()[1].ConvertSidToStringSidW(sid, ctypes.byref(text)), "the sandbox's identity")
    return ctypes.wstring_at(text.value)


def capability_sid(name):
    """The SID of the capability NAME"""
    groups, sids = ctypes.POINTER(ctypes.c_void_p)(), ctypes.POINTER(ctypes.c_void_p)()
    n_groups, n = ctypes.c_ulong(), ctypes.c_ulong()
    _check(_api()[3].DeriveCapabilitySidsFromName(name, ctypes.byref(groups), ctypes.byref(n_groups), ctypes.byref(sids),
                                                  ctypes.byref(n)), "the sandbox's capability")
    return ctypes.c_void_p(sids[0])


def _icacls(folder, *args):
    """Change FOLDER's permissions, or raise OSError."""
    program = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "icacls.exe")
    r = subprocess.run([program, folder, *args, "/Q"], capture_output=True, text=True, errors="replace",
                       creationflags=CREATE_NO_WINDOW)
    if r.returncode != 0: raise OSError(f"the permissions of {folder}: {(r.stderr or r.stdout).strip()}")


def allow_reading(folder):
    """Let sandboxed programs read and run what is in FOLDER."""
    _icacls(folder, "/grant", f"*{_sid_text(capability_sid(TOOLS))}:(OI)(CI)(RX)", f"{EVERY_USER}:(OI)(CI)(RX)")


def make_python(dest, base, packages):
    """The sandbox's Python in DEST: a copy of BASE's runtime (a python.exe outside a virtual environment) that also finds
    the PACKAGES folder. The copy keeps the permissions of the user's own Python as they are. Returns its python.exe."""
    source, python = os.path.dirname(base), os.path.join(dest, "python.exe")
    version, record = f"{EVERY_USER}\n{sys.version}\n{source}\n{packages}\n{SITE_CUSTOMIZE}", os.path.join(dest, "made-from.txt")
    try:
        with open(record, encoding="utf8") as f:
            if f.read() == version:
                if packages: allow_reading(packages)                 # the folder may be a new one
                return python
    except OSError:
        pass
    shutil.rmtree(dest, ignore_errors=True)
    os.makedirs(dest)
    for name in os.listdir(source):
        if name.lower().endswith((".dll", ".exe")): shutil.copy2(os.path.join(source, name), dest)
    for name in PYTHON_FOLDERS:
        shutil.copytree(os.path.join(source, name), os.path.join(dest, name), ignore=shutil.ignore_patterns(*PYTHON_LEFT_OUT))
    site = os.path.join(dest, "Lib", "site-packages")
    os.makedirs(site)
    with open(os.path.join(site, "sitecustomize.py"), "w", encoding="utf8") as f: f.write(SITE_CUSTOMIZE)
    if packages:
        with open(os.path.join(site, PACKAGES_LINK), "w", encoding="utf8") as f: f.write(os.path.relpath(packages, site) + "\n")
        allow_reading(packages)
    allow_reading(dest)
    with open(record, "w", encoding="utf8") as f: f.write(version)
    return python


ESCAPES = """import os, socket, sys, winreg
secret, port, reached = sys.argv[1], int(sys.argv[2]), []
for name, attempt in (("a file of the user", lambda: open(secret).read()),
                      ("a folder of the user", lambda: os.listdir(os.path.dirname(secret))),
                      ("the user's registry", lambda: winreg.EnumKey(winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Software"), 0)),
                      ("a network service", lambda: socket.create_connection(("127.0.0.1", port), 2))):
    try: attempt(); reached.append(name)
    except OSError: pass
print("reached " + ", ".join(reached) if reached else "closed")
"""


def check(python):
    """Try to get out of the sandbox with PYTHON, its Python. Raises OSError unless every attempt was refused."""
    work, private = tempfile.mkdtemp(prefix="cos-sandbox-"), tempfile.mkdtemp(prefix=".cos-sandbox-", dir=os.path.expanduser("~"))
    server = socket.create_server(("127.0.0.1", 0))
    try:
        with open(os.path.join(work, "main.py"), "w", encoding="utf8") as f: f.write(ESCAPES)
        with open(os.path.join(private, "secret"), "w", encoding="utf8") as f: f.write("secret")
        command = [sys.executable, "-c", "import sys; sys.path.insert(0, sys.argv.pop(1)); import winbox; "
                   "sys.exit(winbox.run(sys.argv[2:], sys.argv[1], 60, 1024))", os.path.dirname(os.path.abspath(__file__)), work,
                   python, "-I", "main.py", os.path.join(private, "secret"), str(server.getsockname()[1])]
        r = subprocess.run(command, capture_output=True, text=True, errors="replace")
        if r.returncode != 0 or r.stdout.strip() != "closed":
            raise OSError(f"the sandbox does not hold: {(r.stdout + r.stderr).strip() or r.returncode}")
    finally:
        server.close()
        for folder in (work, private): shutil.rmtree(folder, ignore_errors=True)


def environment(work, python):
    """The variables a sandboxed program gets: Windows' own, and WORK as its home. Nothing of the caller's, which may hold
    keys. (From LOCALAPPDATA Windows sets the program's temporary folder, one of its container's own.)"""
    env = {k: os.environ[k] for k in SYSTEM_VARIABLES if k in os.environ}
    root = env.get("SystemRoot", r"C:\Windows")
    env.update({name: work for name in ("HOME", "USERPROFILE", "APPDATA")})
    env["PATH"] = os.pathsep.join([*([os.path.dirname(python)] if python else []), os.path.join(root, "System32"), root])
    env.update({"PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"})
    return env


def _token():
    """(a token of this user's that a program can be started with, the SID of this sign-in). The token has no privileges
    and its user counts only for refusals; the sign-in's SID, which it keeps, is what the work folder is opened to."""
    k, a = _api()[:2]
    own, limited, size = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_ulong()
    _check(a.OpenProcessToken(k.GetCurrentProcess(), TOKEN_ACCESS, ctypes.byref(own)), "the sandbox's token")
    try:
        def information(kind):
            a.GetTokenInformation(own, kind, None, 0, ctypes.byref(size))
            found = ctypes.create_string_buffer(size.value)
            _check(a.GetTokenInformation(own, kind, found, size, ctypes.byref(size)), "the sandbox's token")
            return found
        user, logon = information(TOKEN_USER), information(TOKEN_LOGON)
        refused = SidAndAttributes.from_buffer(user)
        first = ctypes.c_void_p.from_buffer(logon, ctypes.sizeof(ctypes.c_void_p))        # after the number of groups
        _check(a.CreateRestrictedToken(own, NO_PRIVILEGES, 1, ctypes.byref(SidAndAttributes(refused.sid, 0)), 0, None, 0, None,
                                       ctypes.byref(limited)), "the sandbox's token")
        sign_in = _sid_text(first)
        # what the program makes (processes, pipes) is open to the sign-in too: Windows' console host, which has the same
        # token, could not serve the program otherwise
        descriptor, access, flag = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_int()
        _check(a.ConvertStringSecurityDescriptorToSecurityDescriptorW(f"D:(A;;GA;;;{sign_in})(A;;GA;;;SY)", 1, ctypes.byref(descriptor), None)
               and a.GetSecurityDescriptorDacl(descriptor, ctypes.byref(flag), ctypes.byref(access), ctypes.byref(flag))
               and a.SetTokenInformation(limited, TOKEN_DEFAULT_ACCESS, ctypes.byref(access), ctypes.sizeof(access)), "the sandbox's token")
        return limited, "*" + sign_in
    finally:
        k.CloseHandle(own)


def _private_folder(who):
    """The folder Windows made for the container WHO, where its temporary files go"""
    path = ctypes.c_void_p()
    result = _api()[2].GetAppContainerFolderPath(who.lstrip("*"), ctypes.byref(path))
    if result != 0: raise OSError(f"the sandbox's folder: {ctypes.FormatError(result).strip()}")
    return ctypes.wstring_at(path.value)


def _new_container():
    """(name, SID) of a new container. Windows keeps a profile for each, a folder and registry keys, until _delete."""
    _delete_left_over()
    name, sid = f"{PROFILE}{os.getpid()}.{uuid.uuid4().hex[:16]}", ctypes.c_void_p()
    result = _api()[2].CreateAppContainerProfile(name, "COS sandbox", "A program COS runs", None, 0, ctypes.byref(sid))
    if result != 0: raise OSError(f"the sandbox's container: {ctypes.FormatError(result).strip()}")
    return name, sid


def _delete_left_over():
    """Delete the containers of runs that were killed."""
    packages = os.path.join(os.environ.get("LOCALAPPDATA", ""), "Packages")
    for name in (os.listdir(packages) if os.path.isdir(packages) else ()):
        pid = name[len(PROFILE):].split(".")[0]
        if name.startswith(PROFILE) and pid.isdigit() and not cosplat.pid_alive(int(pid)): _api()[2].DeleteAppContainerProfile(name)


def _job(k, memory_mib):
    """A job object whose programs end with it, limited as the module says"""
    job = k.CreateJobObjectW(None, None)
    _check(job, "the sandbox's job")
    limits = JobLimits(flags=LIMIT_PROCESSES | LIMIT_NO_ERROR_BOX | LIMIT_KILL_ON_CLOSE | (LIMIT_JOB_MEMORY if memory_mib else 0),
                       processes=MAX_PROCESSES, job_memory=memory_mib << 20)
    ui = ctypes.c_ulong(UI_ALL)
    _check(k.SetInformationJobObject(job, JOB_LIMITS_CLASS, ctypes.byref(limits), ctypes.sizeof(limits)), "the sandbox's limits")
    _check(k.SetInformationJobObject(job, JOB_UI_CLASS, ctypes.byref(ui), ctypes.sizeof(ui)), "the sandbox's desktop limits")
    return job


def _start(k, argv, work, env, token, container, job, handles):
    """ARGV started with TOKEN in CONTAINER (a SID) and JOB, with HANDLES as its standard input, output and error. Returns its process
    handle."""
    capabilities = (SidAndAttributes * 2)(*((capability_sid(name), GROUP_ENABLED) for name in (TOOLS, READ_REGISTRY)))
    security = SecurityCapabilities(container, capabilities, len(capabilities), 0)
    inherited, jobs = (ctypes.c_void_p * len(handles))(*handles), (ctypes.c_void_p * 1)(job)
    size = ctypes.c_size_t()
    values = ((ATTRIBUTE_CAPABILITIES, security), (ATTRIBUTE_HANDLES, inherited), (ATTRIBUTE_JOBS, jobs),
              (ATTRIBUTE_ALL_APPS, ctypes.c_ulong(OPT_OUT)))
    k.InitializeProcThreadAttributeList(None, len(values), 0, ctypes.byref(size))
    attributes = ctypes.create_string_buffer(size.value)
    _check(k.InitializeProcThreadAttributeList(attributes, len(values), 0, ctypes.byref(size)), "the sandbox")
    try:
        for key, value in values:
            _check(k.UpdateProcThreadAttribute(attributes, 0, key, ctypes.byref(value), ctypes.sizeof(value), None, None), "the sandbox")
        info = StartupInfo(cb=ctypes.sizeof(StartupInfo), flags=USE_STD_HANDLES, stdin=handles[0], stdout=handles[1],
                           stderr=handles[2], attributes=ctypes.addressof(attributes))
        block = ctypes.create_unicode_buffer("".join(f"{name}={env[name]}\0" for name in sorted(env, key=str.upper)) + "\0")
        started = ProcessInformation()
        _check(_api()[1].CreateProcessAsUserW(token, None, subprocess.list2cmdline(argv), None, None, True,
                                              EXTENDED_STARTUPINFO | CREATE_UNICODE | CREATE_NO_WINDOW, block, work,
                                              ctypes.byref(info), ctypes.byref(started)), argv[0])
        k.CloseHandle(started.thread)
        return started.process
    finally:
        k.DeleteProcThreadAttributeList(attributes)


def _relay(source, sink):
    """Copy what the program writes to SINK until it is closed; what a closed SINK refuses is dropped."""
    with os.fdopen(source, "rb", buffering=0) as f:
        while block := f.read(65536):
            try: sink.write(block); sink.flush()
            except (OSError, ValueError): pass


def run(argv, work, seconds, memory_mib):
    """Run ARGV in a new sandbox with WORK as its folder, relaying its output. Returns its exit code, or TIMED_OUT when it
    was stopped after SECONDS. MEMORY_MIB limits all its programs together (0: no limit)."""
    import msvcrt
    k, _, userenv, _ = _api()
    token, sign_in = _token()
    profile, container = _new_container()
    who = "*" + _sid_text(container)
    python = argv[0] if os.path.basename(argv[0]).lower() == "python.exe" else ""
    job, process, theirs, readers = _job(k, memory_mib), None, [], []
    try:
        _icacls(work, "/grant", f"{who}:(OI)(CI)(M)", f"{sign_in}:(OI)(CI)(M)")
        _icacls(_private_folder(who), "/grant", f"{sign_in}:(OI)(CI)(M)", "/T")
        try:
            theirs.append(os.open(os.devnull, os.O_RDONLY))
            for sink in (sys.stdout.buffer, sys.stderr.buffer):
                ours, end = os.pipe()
                theirs.append(end)
                readers.append(threading.Thread(target=_relay, args=(ours, sink), daemon=True))
            for fd in theirs: os.set_inheritable(fd, True)
            process = _start(k, argv, work, environment(work, python), token, container, job, [msvcrt.get_osfhandle(fd) for fd in theirs])
        finally:
            for fd in theirs: os.close(fd)
            for r in readers: r.start()
        stopped = k.WaitForSingleObject(process, int(seconds * 1000)) == WAIT_TIMEOUT
        code = ctypes.c_ulong()
        if not stopped: _check(k.GetExitCodeProcess(process, ctypes.byref(code)), "the program's exit code")
        k.TerminateJobObject(job, TIMED_OUT)                         # also what the program left running
        for r in readers: r.join()
        return TIMED_OUT if stopped else ctypes.c_long(code.value).value     # as sys.exit takes it
    finally:
        if process: k.CloseHandle(process)
        k.CloseHandle(job); k.CloseHandle(token)
        try: _icacls(work, "/remove", who, sign_in)
        finally: userenv.DeleteAppContainerProfile(profile)
