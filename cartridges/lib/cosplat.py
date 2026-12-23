"""cosplat: everything COS's Python does differently on Linux and Windows, in one place.

COS keeps the same folder layout on both systems, under the home folder (%USERPROFILE% on Windows):
~/.config/cos (settings, env file, server key), ~/.local/bin (commands), ~/.local/share/cartridges (the cartridges and
their Python environment), ~/.local/share/llm-models, ~/.local/opt (llama.cpp and other prebuilt tools) and
~/.local/state. Only the runtime folder differs: $XDG_RUNTIME_DIR (or a private /tmp/cos-<uid>) on Linux and
%LOCALAPPDATA%\\cos\\run on Windows.

The module uses the standard library only (ctypes for the few Windows calls), so every command can import it before
COS's Python environment exists. Scripts find it at ../cartridges/lib beside them in the repository, or at
~/.local/share/cartridges/lib once installed (see find_lib in the scripts).
"""
import os, re, signal, stat, subprocess, sys, time

WINDOWS = os.name == "nt"
HOME = os.path.expanduser("~")
ENV_LINE = re.compile(r'^([A-Z_][A-Z0-9_]*)="?([^"]*)"?$')   # KEY="value" lines of ~/.config/cos/env
NOTEBOOK = "COS notebook"                                     # the notebook's folder in the books folder
LOCK_POLL_SECONDS = 0.1                                       # how often a blocking lock retries on Windows
PIPE_PREFIX = "\\\\.\\pipe\\cos-"                             # named pipes: \\.\pipe\cos-<name>-<user>

# Windows API constants (winnt.h, winbase.h, tlhelp32.h)
_SYNCHRONIZE = 0x00100000
_PROCESS_TERMINATE = 0x0001
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_PROCESS_COMMAND_LINE_INFORMATION = 60   # NtQueryInformationProcess's class for the command line (Windows 8.1 and later)
_WAIT_TIMEOUT = 0x102
_ERROR_PIPE_BUSY = 231
_ERROR_PIPE_CONNECTED = 535
_PIPE_ACCESS_DUPLEX = 0x3
_FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000
_PIPE_REJECT_REMOTE_CLIENTS = 0x8
_PIPE_UNLIMITED_INSTANCES = 255
_PIPE_BUFFER = 65536                                          # bytes a pipe holds before a writer waits
_TOKEN_QUERY = 0x8
_TOKEN_USER = 1
_SDDL_REVISION_1 = 1
_TH32CS_SNAPPROCESS = 0x2
_CREATE_NEW_PROCESS_GROUP = 0x00000200
_CREATE_BREAKAWAY_FROM_JOB = 0x01000000
_CREATE_NO_WINDOW = 0x08000000
_MAX_PATH_CHARS = 32768
# the AUMID toasts are shown under when COS's Start-menu shortcut is missing: Windows PowerShell's, always registered
_POWERSHELL_AUMID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"
COS_AUMID = "COS.CentralOperatingSystem"                      # set on the Start-menu shortcut by the installer


def home(*parts):
    """A path under the user's home folder.

    Args:
        *parts: path components below the home folder, e.g. ".config", "cos".

    Returns:
        The joined path.
    """
    return os.path.join(HOME, *parts)


def config_dir():
    """COS's settings folder: ~/.config/cos on both systems."""
    return home(".config", "cos")


def env_path():
    """COS's env file, KEY="value" lines written by the installer: ~/.config/cos/env."""
    return os.path.join(config_dir(), "env")


def state_dir(*parts):
    """A folder under the state folder: $XDG_STATE_HOME, else ~/.local/state.

    Args:
        *parts: path components below the state folder, e.g. "qwen-server".

    Returns:
        The joined path (not created).
    """
    return os.path.join(os.environ.get("XDG_STATE_HOME") or home(".local", "state"), *parts)


def cartridges_dir(*parts):
    """A path under the installed cartridges folder, ~/.local/share/cartridges."""
    return home(".local", "share", "cartridges", *parts)


def venv_python():
    """The Python of COS's environment (~/.local/share/cartridges/venv), on either system's layout."""
    if WINDOWS:
        return cartridges_dir("venv", "Scripts", "python.exe")
    return cartridges_dir("venv", "bin", "python")


def exe(name):
    """The file name of a program: NAME on Linux, NAME.exe on Windows."""
    return name + ".exe" if WINDOWS and not name.lower().endswith(".exe") else name


def env_file(path=None):
    """Read COS's env file into a dict.

    Only KEY="value" (or KEY=value) lines count; comments and anything else are skipped, so the file is never run as
    code. A missing or unreadable file gives an empty dict.

    Args:
        path: the file to read; defaults to ~/.config/cos/env.

    Returns:
        A dict of the keys and values.
    """
    values = {}
    try:
        with open(path or env_path(), encoding="utf-8", errors="replace") as fh:
            for line in fh:
                m = ENV_LINE.match(line.strip())
                if m:
                    values[m.group(1)] = m.group(2)
    except OSError:
        pass
    return values


def setting(key, default=None, path=None):
    """One setting: the environment first, then the env file, then the default.

    Args:
        key: the setting's name, e.g. "LLAMA_DIR".
        default: returned when neither the environment nor the env file sets it (or sets it empty).
        path: the env file to read; defaults to ~/.config/cos/env.

    Returns:
        The value as a string, or default.
    """
    return os.environ.get(key) or env_file(path).get(key) or default


def notebook_dir(books):
    """The folder of COS's own notes (answers it found by searching, background research).

    "COS notebook" in the books folder, unless LOOKUP_NOTEBOOK names another folder. The env file's LOOKUP_NOTEBOOK
    belongs to the env file's books folder, so it never leaks into a caller's own books folder (tests).

    Args:
        books: the books folder.

    Returns:
        The notebook's path (it may not exist yet).
    """
    chosen = os.environ.get("LOOKUP_NOTEBOOK")
    if not chosen:
        env = env_file()
        same = os.path.normcase(os.path.normpath(env.get("LOOKUP_BOOKS") or "-")) == os.path.normcase(os.path.normpath(books))
        chosen = env.get("LOOKUP_NOTEBOOK") if same else ""
    return chosen or os.path.join(books, NOTEBOOK)


def runtime_base():
    """The per-user runtime folder that COS's runtime files go under (not created; see private_dir).

    Linux: $XDG_RUNTIME_DIR, else /tmp/cos-<uid>. Windows: %LOCALAPPDATA%\\cos\\run, which only this user can read.
    """
    if WINDOWS:
        return os.path.join(os.environ.get("LOCALAPPDATA") or home("AppData", "Local"), "cos", "run")
    return os.environ.get("XDG_RUNTIME_DIR") or f"/tmp/cos-{os.getuid()}"


def private_dir(path):
    """Make a folder only this user can use, or check that an existing one is.

    On Linux the folder must be a real folder (not a link), owned by this user, with no access for group or others;
    a missing folder is made with mode 700. A folder in a shared /tmp that another user made first is refused, so
    nobody can read or replace COS's runtime files. On Windows the folder must be a real folder (not a junction or
    link); it lives under %LOCALAPPDATA%, whose access list already admits only this user.

    Args:
        path: the folder.

    Returns:
        path.

    Raises:
        OSError: the folder cannot be made, or is not private.
    """
    os.makedirs(path, mode=0o700, exist_ok=True)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode):
        raise OSError(f"{path} is not a folder")
    if WINDOWS:
        if getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise OSError(f"{path} is a link, not a folder")
        return path
    if st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise OSError(f"{path} is not private to this user (owner {st.st_uid}, mode {stat.S_IMODE(st.st_mode):o})")
    return path


def runtime_dir():
    """Make and check COS's runtime folder (runtime_base) and return it.

    A $XDG_RUNTIME_DIR given by the login session is trusted to be private and only has to be this user's real
    folder; the /tmp/cos-<uid> fallback, and the Windows folder, must pass private_dir.

    Returns:
        The folder.

    Raises:
        OSError: the folder cannot be made, or is not this user's.
    """
    base = runtime_base()
    if WINDOWS or not os.environ.get("XDG_RUNTIME_DIR"):
        return private_dir(base)
    os.makedirs(base, mode=0o700, exist_ok=True)
    st = os.lstat(base)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        raise OSError(f"{base} must be a folder owned by you")
    return base


def user_tag():
    """This user's name reduced to letters, digits, '-' and '_', for names shared on the machine (pipe names)."""
    if WINDOWS:
        name = os.environ.get("USERNAME") or "user"
    else:
        name = str(os.getuid())
    return re.sub(r"[^A-Za-z0-9_-]", "_", name) or "user"


def ipc_address(name):
    """Where a COS service listens: a Unix socket in the runtime folder on Linux, a named pipe on Windows.

    Args:
        name: the service, e.g. "lookupd" or "chat".

    Returns:
        A socket path (Linux) or a pipe name \\\\.\\pipe\\cos-NAME-USER (Windows).
    """
    if WINDOWS:
        return f"{PIPE_PREFIX}{name}-{user_tag()}"
    return os.path.join(runtime_base(), f"{name}.sock")


def ipc_connect(address, timeout):
    """Connect to a COS service at an ipc_address and return a binary file for its line-based requests.

    Linux opens the Unix socket with timeout applied to every read and write. Windows opens the named pipe as a file,
    waiting up to timeout seconds while all of the pipe's instances are busy; reads then wait for the service.

    Args:
        address: a socket path or a pipe name, from ipc_address.
        timeout: seconds, or None to wait as long as it takes.

    Returns:
        A file with write, flush, readline and close.

    Raises:
        OSError: nothing listens there, or it stayed busy.
    """
    if not WINDOWS:
        import socket
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(timeout)
        try:
            s.connect(address)
        except OSError:
            s.close()
            raise
        f = s.makefile("rwb")
        s.close()                         # the file keeps the connection open
        return f
    import _winapi, io, msvcrt
    end = time.time() + timeout if timeout is not None else float("inf")
    while True:
        try:                               # not open(), which reports a busy pipe as "invalid argument"
            handle = _winapi.CreateFile(address, _winapi.GENERIC_READ | _winapi.GENERIC_WRITE, 0, 0, _winapi.OPEN_EXISTING, 0, 0)
        except OSError as e:
            if e.winerror != _ERROR_PIPE_BUSY or time.time() > end:
                raise
            time.sleep(LOCK_POLL_SECONDS)
            continue
        raw = open(msvcrt.open_osfhandle(handle, os.O_RDWR | os.O_BINARY), "r+b", buffering=0)
        return io.BufferedRWPair(raw, raw)


class _SocketListener:
    """A Unix socket that only this user can connect to (ipc_listen on Linux)."""

    def __init__(self, address):
        import socket
        try:
            os.unlink(address)
        except FileNotFoundError:
            pass
        self.address, self.socket = address, socket.socket(socket.AF_UNIX)
        self.socket.bind(address)
        os.chmod(address, 0o600)
        self.socket.listen(8)
        self.inode = os.stat(address).st_ino

    def accept(self, timeout):
        """The next client's connection; TimeoutError when none comes within timeout seconds."""
        self.socket.settimeout(timeout)
        conn = self.socket.accept()[0]
        conn.settimeout(None)
        return conn

    def close(self):
        """Stop listening. The socket file is removed only while it is still this listener's: two services started at
        once leave the second one's in place."""
        self.socket.close()
        try:
            if os.stat(self.address).st_ino == self.inode:
                os.unlink(self.address)
        except FileNotFoundError:
            pass


class _PipeConnection:
    """One client of a named pipe, with the three socket methods COS's services use."""

    def __init__(self, handle):
        self.handle = handle

    def recv(self, size):
        """Up to size bytes, waiting for the first; b"" when the client closed its end."""
        import ctypes
        from ctypes import wintypes
        buf, got = ctypes.create_string_buffer(size), wintypes.DWORD()
        if not _pipe_api().ReadFile(self.handle, buf, size, ctypes.byref(got), None):
            return b""
        return buf.raw[:got.value]

    def sendall(self, data):
        """Write all of data; OSError when the client is gone."""
        import ctypes
        from ctypes import wintypes
        sent = wintypes.DWORD()
        if not _pipe_api().WriteFile(self.handle, data, len(data), ctypes.byref(sent), None):
            raise ctypes.WinError(ctypes.get_last_error())

    def close(self):
        """Close this end once the client has read what was sent; the client then reads the end of the file."""
        handle, self.handle = self.handle, None
        if handle is not None:
            _pipe_api().FlushFileBuffers(handle)
            _pipe_api().CloseHandle(handle)


class _PipeListener:
    """A named pipe that only this user, on this computer, can open (ipc_listen on Windows)."""

    def __init__(self, address):
        import queue, threading
        self.address, self.clients, self.closed = address, queue.Queue(), False
        self.waiting = self._instance(first=True)
        threading.Thread(target=self._wait_for_clients, daemon=True).start()

    def _instance(self, first=False):
        """One more instance of the pipe, for one more client. The first fails when another program has the name."""
        import ctypes
        k, attributes = _pipe_api(), _user_only_attributes()
        handle = k.CreateNamedPipeW(self.address, _PIPE_ACCESS_DUPLEX | (_FILE_FLAG_FIRST_PIPE_INSTANCE if first else 0),
                                    _PIPE_REJECT_REMOTE_CLIENTS, _PIPE_UNLIMITED_INSTANCES, _PIPE_BUFFER, _PIPE_BUFFER, 0,
                                    ctypes.byref(attributes))
        error = ctypes.get_last_error()
        k.LocalFree(attributes.lpSecurityDescriptor)
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(error)
        return handle

    def _wait_for_clients(self):
        """Queue every client that connects (a thread's work, since waiting for a client cannot be given a time limit)."""
        import ctypes
        while not self.closed:
            handle = self.waiting
            if _pipe_api().ConnectNamedPipe(handle, None) or ctypes.get_last_error() == _ERROR_PIPE_CONNECTED:
                self.waiting = self._instance()
                self.clients.put(_PipeConnection(handle))
            else:                                       # the client left before it was seen
                self.waiting = self._instance()
                _pipe_api().CloseHandle(handle)

    def accept(self, timeout):
        """The next client's connection; TimeoutError when none comes within timeout seconds."""
        import queue
        try:
            return self.clients.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError("no client") from None

    def close(self):
        """Stop listening: a last client of our own lets the waiting thread see that the listener is closed."""
        self.closed = True
        try:
            ipc_connect(self.address, 1).close()
        except OSError:
            pass


def ipc_listen(address):
    """Listen at an ipc_address, for this user's programs only.

    Args:
        address: a socket path (in a runtime_dir) or a pipe name, from ipc_address.

    Returns:
        A listener: accept(timeout) returns a connection with recv, sendall and close, or raises TimeoutError; close()
        stops listening.

    Raises:
        OSError: the address cannot be used; on Windows also when another program already listens there.
    """
    return (_PipeListener if WINDOWS else _SocketListener)(address)


def _pipe_api():
    """kernel32 with the types of the named pipe functions (HANDLEs are pointers on x64)."""
    import ctypes
    from ctypes import wintypes
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    pointer, dword, handle = ctypes.c_void_p, wintypes.DWORD, wintypes.HANDLE
    k.CreateNamedPipeW.argtypes = [wintypes.LPCWSTR, dword, dword, dword, dword, dword, dword, pointer]
    k.CreateNamedPipeW.restype = handle
    k.ConnectNamedPipe.argtypes = [handle, pointer]
    k.ReadFile.argtypes = [handle, pointer, dword, pointer, pointer]
    k.WriteFile.argtypes = [handle, ctypes.c_char_p, dword, pointer, pointer]
    k.FlushFileBuffers.argtypes = k.CloseHandle.argtypes = [handle]
    k.LocalFree.argtypes = [pointer]
    k.LocalFree.restype = pointer
    k.GetCurrentProcess.restype = handle
    return k


def _user_sid():
    """This user's security identifier as text (S-1-5-21-...)."""
    import ctypes
    from ctypes import wintypes
    k, a = _pipe_api(), ctypes.WinDLL("advapi32", use_last_error=True)
    a.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    a.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
                                      ctypes.POINTER(wintypes.DWORD)]
    a.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    token, size, text = wintypes.HANDLE(), wintypes.DWORD(), ctypes.c_void_p()
    if not a.OpenProcessToken(k.GetCurrentProcess(), _TOKEN_QUERY, ctypes.byref(token)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        a.GetTokenInformation(token, _TOKEN_USER, None, 0, ctypes.byref(size))
        buf = ctypes.create_string_buffer(size.value)
        if not a.GetTokenInformation(token, _TOKEN_USER, buf, size, ctypes.byref(size)) \
                or not a.ConvertSidToStringSidW(ctypes.cast(buf, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.byref(text)):
            raise ctypes.WinError(ctypes.get_last_error())
        sid = ctypes.wstring_at(text.value)
        k.LocalFree(text)
        return sid
    finally:
        k.CloseHandle(token)


def _user_only_attributes():
    """SECURITY_ATTRIBUTES that admit only this user; the caller frees lpSecurityDescriptor with LocalFree."""
    import ctypes
    from ctypes import wintypes

    class SecurityAttributes(ctypes.Structure):
        _fields_ = [("nLength", wintypes.DWORD), ("lpSecurityDescriptor", ctypes.c_void_p), ("bInheritHandle", wintypes.BOOL)]
    a, descriptor = ctypes.WinDLL("advapi32", use_last_error=True), ctypes.c_void_p()
    a.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD,
                                                                       ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    if not a.ConvertStringSecurityDescriptorToSecurityDescriptorW(f"D:P(A;;GA;;;{_user_sid()})", _SDDL_REVISION_1,
                                                                 ctypes.byref(descriptor), None):
        raise ctypes.WinError(ctypes.get_last_error())
    return SecurityAttributes(ctypes.sizeof(SecurityAttributes), descriptor, False)


def lock_file(fh, blocking=True):
    """Take an exclusive lock on an open file; it is let go by unlock_file or when the file closes.

    Uses flock on Linux and a one-byte msvcrt lock at the start of the file on Windows. Both are released by the
    system when the process ends, also when it is killed.

    Args:
        fh: a file opened for writing (or appending).
        blocking: wait for the lock when true; give up at once when false.

    Returns:
        True when the lock is held, False when blocking is false and another process holds it.
    """
    if WINDOWS:
        import msvcrt
        while True:
            try:
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                return True
            except OSError:
                if not blocking:
                    return False
                time.sleep(LOCK_POLL_SECONDS)
    import fcntl
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        return True
    except BlockingIOError:
        return False


def unlock_file(fh):
    """Let go of a lock taken by lock_file on the same open file."""
    if WINDOWS:
        import msvcrt
        fh.seek(0)
        try:
            msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
        return
    import fcntl
    fcntl.flock(fh, fcntl.LOCK_UN)


def spawn_detached(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kw):
    """Start a program that keeps running after this one, and after the terminal, ends.

    Linux: a new session (no controlling terminal, so closing the terminal does not stop it). Windows: its
    own process group and a console without a window, which the programs it starts share, broken away from the terminal's job when Windows
    allows it, so closing Windows Terminal does not end it either.

    Args:
        argv: the program and its arguments.
        stdin, stdout, stderr: as for subprocess.Popen; all default to the null device.
        **kw: other subprocess.Popen arguments (env, cwd, ...).

    Returns:
        The subprocess.Popen object.
    """
    if not WINDOWS:
        return subprocess.Popen(argv, stdin=stdin, stdout=stdout, stderr=stderr, start_new_session=True, **kw)
    flags = _CREATE_NEW_PROCESS_GROUP | _CREATE_NO_WINDOW
    try:
        return subprocess.Popen(argv, stdin=stdin, stdout=stdout, stderr=stderr,
                                creationflags=flags | _CREATE_BREAKAWAY_FROM_JOB, **kw)
    except PermissionError:                      # the job does not allow breakaway: still in the job
        return subprocess.Popen(argv, stdin=stdin, stdout=stdout, stderr=stderr, creationflags=flags, **kw)


def run_bounded(argv, timeout, **kw):
    """Run a program for at most TIMEOUT seconds; past that, end it together with every program it started.

    subprocess.run's timeout ends only the program itself: on Windows a launcher's child (the Python of a command's
    .exe, or Node) keeps running and keeps using the model server.

    Args:
        argv: the program and its arguments.
        timeout: seconds it may run.
        **kw: other subprocess.Popen arguments (stdin, stdout, stderr, cwd, env, ...).

    Returns:
        The program's exit code, or None when it ran out of time and was ended.
    """
    if WINDOWS:
        p = subprocess.Popen(argv, creationflags=_CREATE_NEW_PROCESS_GROUP, **kw)
    else:
        p = subprocess.Popen(argv, start_new_session=True, **kw)
    try:
        return p.wait(timeout)
    except subprocess.TimeoutExpired:
        if WINDOWS:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True)
        else:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        p.wait()
        return None


def script_argv(path):
    """How to run one of COS's commands by its path: the path itself on Linux (its #! line picks the interpreter); on
    Windows its .exe launcher when there is one, else the Python script through this Python (Windows has no #!)."""
    if not WINDOWS: return [path]
    if os.path.isfile(exe(path)): return [exe(path)]
    return [sys.executable, path]


def low_priority(argv):
    """ARGV run at low CPU priority, so a long job leaves the desktop responsive: (argv, extra subprocess.Popen
    arguments). Linux: under nice -n 10. Windows: the below-normal priority class."""
    if WINDOWS:
        return list(argv), {"creationflags": subprocess.BELOW_NORMAL_PRIORITY_CLASS}
    return ["nice", "-n", "10", *argv], {}


def _kernel32():
    """kernel32 with the argument and result types the functions below need (HANDLEs are pointers on x64)."""
    import ctypes
    from ctypes import wintypes
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.OpenProcess.restype = wintypes.HANDLE
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k.WaitForSingleObject.restype = wintypes.DWORD
    k.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    k.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                             ctypes.POINTER(wintypes.DWORD)]
    k.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    return k


def pid_alive(pid):
    """Whether a process with this id is running.

    (On Windows os.kill(pid, 0) would end the process, so the process is opened and waited on for zero time. On Linux
    a process that has ended but is not yet reaped, a zombie, still answers os.kill(pid, 0); it does not run.)

    Args:
        pid: the process id, an int.

    Returns:
        True when it runs.
    """
    if pid <= 0:
        return False
    if not WINDOWS:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        try:
            with open(f"/proc/{pid}/stat", "rb") as fh:
                return fh.read().rsplit(b")", 1)[1].split()[0] != b"Z"     # the state follows the program's name
        except (OSError, IndexError):
            return True
    k = _kernel32()
    h = k.OpenProcess(_SYNCHRONIZE, False, pid)
    if not h:
        return False
    try:
        return k.WaitForSingleObject(h, 0) == _WAIT_TIMEOUT
    finally:
        k.CloseHandle(h)


def _windows_pids():
    """Every process id on the machine (Toolhelp32 snapshot)."""
    import ctypes
    from ctypes import wintypes

    class PROCESSENTRY32W(ctypes.Structure):
        """One process in a Toolhelp32 snapshot (tlhelp32.h)."""
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", wintypes.LONG), ("dwFlags", wintypes.DWORD),
                    ("szExeFile", wintypes.WCHAR * 260)]

    k = _kernel32()
    k.Process32FirstW.argtypes = k.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    snap = k.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if not snap or snap == wintypes.HANDLE(-1).value:
        return []
    pids = []
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        more = k.Process32FirstW(snap, ctypes.byref(entry))
        while more:
            pids.append(entry.th32ProcessID)
            more = k.Process32NextW(snap, ctypes.byref(entry))
    finally:
        k.CloseHandle(snap)
    return pids


def _windows_image(pid):
    """The full path of a process's program, or None when it cannot be read (another user's, or ended)."""
    import ctypes
    from ctypes import wintypes
    k = _kernel32()
    h = k.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return None
    try:
        size = wintypes.DWORD(_MAX_PATH_CHARS)
        buf = ctypes.create_unicode_buffer(size.value)
        if not k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return None
        return buf.value
    finally:
        k.CloseHandle(h)


def pids_by_program(prefix):
    """This user's processes whose program path starts with prefix, e.g. every llama program in one LLAMA_DIR.

    Linux matches the first word of the command line (as `pgrep -f "^PREFIX"`); Windows matches the program's full
    path, ignoring case and slash direction.

    Args:
        prefix: the start of the program path, e.g. "/home/u/.local/opt/llama.cpp-b1/cpu/llama-b1/llama".

    Returns:
        A list of process ids (never this process).
    """
    if WINDOWS:
        want = os.path.normcase(os.path.normpath(prefix))
        images = ((pid, program_path(pid)) for pid in _windows_pids() if pid != os.getpid())
        return [pid for pid, image in images if image and os.path.normcase(os.path.normpath(image)).startswith(want)]
    pids = (int(name) for name in os.listdir("/proc") if name.isdigit() and int(name) != os.getpid())
    return [pid for pid in pids if (program_path(pid) or "").startswith(prefix)]


def program_path(pid):
    """The program a process runs: on Linux the first word of its command line, on Windows its program's full path.

    Args:
        pid: the process id.

    Returns:
        The path, or None when the process is gone or belongs to another user.
    """
    if WINDOWS:
        return _windows_image(pid)
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as fh:
            return fh.read().split(b"\0", 1)[0].decode(errors="replace") or None
    except OSError:
        return None


def command_line(pid):
    """A process's command line as one string, its arguments separated by spaces (for finding a flag in it, not for
    splitting it again), or None when it cannot be read: the process is gone or belongs to another user.

    Args:
        pid: the process id.

    Returns:
        The command line, or None.
    """
    if not WINDOWS:
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as fh:
                return fh.read().replace(b"\0", b" ").decode(errors="replace").strip()
        except OSError:
            return None
    import ctypes
    from ctypes import wintypes

    class UNICODE_STRING(ctypes.Structure):
        """A counted UTF-16 string (winternl.h); Length is in bytes."""
        _fields_ = [("Length", wintypes.USHORT), ("MaximumLength", wintypes.USHORT), ("Buffer", wintypes.LPWSTR)]

    query = ctypes.WinDLL("ntdll").NtQueryInformationProcess
    query.argtypes = [wintypes.HANDLE, wintypes.ULONG, ctypes.c_void_p, wintypes.ULONG, ctypes.POINTER(wintypes.ULONG)]
    query.restype = wintypes.LONG
    k = _kernel32()
    h = k.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return None
    try:
        size = wintypes.ULONG(0)
        query(h, _PROCESS_COMMAND_LINE_INFORMATION, None, 0, ctypes.byref(size))      # fails, giving the size it needs
        buf = ctypes.create_string_buffer(size.value)
        if not size.value or query(h, _PROCESS_COMMAND_LINE_INFORMATION, buf, size, ctypes.byref(size)) != 0:
            return None
        line = UNICODE_STRING.from_buffer(buf)
        return ctypes.wstring_at(line.Buffer, line.Length // 2)
    finally:
        k.CloseHandle(h)


def terminate(pid, force=False):
    """Ask a process to stop (SIGTERM), or end it at once when force is true (SIGKILL).

    Windows has no polite stop for a console program in another process group, so both end the process at once.

    Args:
        pid: the process id.
        force: end it without letting it clean up.

    Returns:
        True when the signal was sent, False when the process was gone or not ours.
    """
    if not WINDOWS:
        try:
            os.kill(pid, signal.SIGKILL if force else signal.SIGTERM)
            return True
        except (ProcessLookupError, PermissionError):
            return False
    k = _kernel32()
    h = k.OpenProcess(_PROCESS_TERMINATE, False, pid)
    if not h:
        return False
    try:
        return bool(k.TerminateProcess(h, 1))
    finally:
        k.CloseHandle(h)


def stay_awake():
    """Keep Windows from going to sleep by itself while this thread runs, for downloads and index builds that take hours.
    The screen still turns off, and closing the lid or choosing Sleep still works. Returns whether it is on: not on
    battery power (a power state Windows reports as unknown, as some desktops do, counts as mains), and not on Linux,
    where the desktop's own settings decide."""
    if not WINDOWS: return False
    import ctypes
    continuous, system_required, battery = 0x80000000, 0x1, 0
    power = (ctypes.c_ubyte * 12)()                              # SYSTEM_POWER_STATUS: its first byte is ACLineStatus
    k = ctypes.WinDLL("kernel32")
    k.SetThreadExecutionState.argtypes, k.SetThreadExecutionState.restype = [ctypes.c_uint32], ctypes.c_uint32
    if not k.GetSystemPowerStatus(power) or power[0] == battery: return False
    return k.SetThreadExecutionState(continuous | system_required) != 0


def free_ram_mib():
    """Memory available for new programs, in MiB (MemAvailable on Linux, ullAvailPhys on Windows), or None."""
    if WINDOWS:
        import ctypes
        from ctypes import wintypes

        class MEMORYSTATUSEX(ctypes.Structure):
            """GlobalMemoryStatusEx's result (sysinfoapi.h)."""
            _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
                        ("ullTotalPhys", ctypes.c_uint64), ("ullAvailPhys", ctypes.c_uint64),
                        ("ullTotalPageFile", ctypes.c_uint64), ("ullAvailPageFile", ctypes.c_uint64),
                        ("ullTotalVirtual", ctypes.c_uint64), ("ullAvailVirtual", ctypes.c_uint64),
                        ("ullAvailExtendedVirtual", ctypes.c_uint64)]

        status = MEMORYSTATUSEX()
        status.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return None
        return status.ullAvailPhys // (1024 * 1024)
    try:
        with open("/proc/meminfo") as fh:
            for line in fh:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) // 1024
    except (OSError, ValueError, IndexError):
        pass
    return None


def _xml_escape(text):
    """Text made safe inside an XML attribute or element."""
    return (text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;").replace("'", "&apos;"))


def toast_xml(title, body, open_path=None):
    """The Windows toast for notify: a title, a line of text, and an "Open" button when open_path is given.

    The button is a protocol action on the file's URI, so Windows opens the file with its default app and COS needs
    no handler of its own.

    Args:
        title: the bold first line.
        body: the text under it.
        open_path: a file to offer, or None.

    Returns:
        The toast's XML as a string.
    """
    actions = ""
    if open_path:
        uri = "file:///" + os.path.abspath(open_path).replace("\\", "/").lstrip("/")
        actions = (f'<actions><action content="Open note" activationType="protocol" '
                   f'arguments="{_xml_escape(uri)}"/></actions>')
    return (f'<toast><visual><binding template="ToastGeneric"><text>{_xml_escape(title)}</text>'
            f'<text>{_xml_escape(body)}</text></binding></visual>{actions}</toast>')


# shows the toast in COS_TOAST_XML under the AUMID in COS_TOAST_APP (values come through the environment, so no text
# from a title or answer is ever parsed as PowerShell)
_TOAST_SCRIPT = (
    "[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]>$null;"
    "[Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom,ContentType=WindowsRuntime]>$null;"
    "$x=New-Object Windows.Data.Xml.Dom.XmlDocument;$x.LoadXml($env:COS_TOAST_XML);"
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:COS_TOAST_APP)"
    ".Show([Windows.UI.Notifications.ToastNotification]::new($x))")


def notify(title, body, open_path=None):
    """Show a desktop notification without waiting for it; silently does nothing when the desktop cannot show one.

    Linux: notify-send, with an "Open note" action that opens open_path with xdg-open. Windows: a toast under COS's
    Start-menu AUMID (or Windows PowerShell's when COS has no shortcut), with an "Open note" button.

    Args:
        title: the notification's title.
        body: its text.
        open_path: a file the notification offers to open, or None.
    """
    try:
        if WINDOWS:
            app = COS_AUMID if os.path.exists(start_menu_shortcut()) else _POWERSHELL_AUMID
            env = dict(os.environ, COS_TOAST_XML=toast_xml(title, body, open_path), COS_TOAST_APP=app)
            spawn_detached(["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
                            "-Command", _TOAST_SCRIPT], env=env)
            return
        if open_path:
            script = ('a=$(notify-send -a COS -A open="Open note" "$1" "$2"); '
                      '[ "$a" = open ] && [ -n "$3" ] && xdg-open "$3"')
            spawn_detached(["sh", "-c", script, "sh", title, body, open_path])
        else:
            spawn_detached(["notify-send", "-a", "COS", title, body])
    except OSError:
        pass


def start_menu_shortcut():
    """Where the Windows installer puts COS's Start-menu shortcut (it carries COS_AUMID for toasts)."""
    return os.path.join(os.environ.get("APPDATA") or home("AppData", "Roaming"),
                        "Microsoft", "Windows", "Start Menu", "Programs", "COS", "COS.lnk")


def open_path(path):
    """Open a file or folder with the desktop's default app, without waiting (xdg-open, or the Windows shell).

    Returns:
        True when the request was handed over, False when there is no way to open it.
    """
    try:
        if WINDOWS:
            os.startfile(path)
        else:
            spawn_detached(["xdg-open", path])
        return True
    except OSError:
        return False


def replace_process(argv, env=None):
    """Run a program in place of this one and pass its exit code on.

    Linux replaces the process (exec), so signals and the terminal go straight to the program. Windows has no real
    exec: it runs the program as a child, ignores Ctrl+C itself (the console sends it to the child too, which decides
    what it means), and exits with the child's code.

    Args:
        argv: the program and its arguments; argv[0] is a path or a name found on PATH.
        env: the environment for the program; defaults to this one's.

    Returns:
        Never returns.
    """
    env = os.environ if env is None else env
    sys.stdout.flush()
    sys.stderr.flush()
    if not WINDOWS:
        os.execvpe(argv[0], argv, env)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    try:
        code = subprocess.call(argv, env=env)
    except OSError as e:
        print(f"{os.path.basename(argv[0])}: {e}", file=sys.stderr)
        code = 127
    sys.exit(code)


def path_list(*folders):
    """Folders joined with the system's PATH separator (':' on Linux, ';' on Windows), skipping empty ones."""
    return os.pathsep.join(f for f in folders if f)
