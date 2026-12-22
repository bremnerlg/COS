"""Append-only JSON-lines files: training's state is a log of records, never rewritten in place except to forget one."""
import fcntl, json, os, time


def read(path):
    """The records in a JSON-lines file, oldest first; a line that is not JSON is skipped, a missing file is empty."""
    try:
        with open(path, encoding="utf8") as f:
            lines = f.read().splitlines()
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if isinstance(r, dict): out.append(r)
    return out


def append(path, record):
    """Add one record (its folder is made private to the user on first use)."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with open(path, "a", encoding="utf8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def rewrite(path, records):
    """Replace the file's records at once (forgetting one); the file is never left half written."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf8") as f:
        for r in records: f.write(json.dumps(r, ensure_ascii=False) + "\n")
    os.replace(tmp, path)


def try_lock(path):
    """Take the exclusive lock file PATH without waiting: the open file holding it (the lock is let go when it closes,
    also when the process dies), or None when another process holds it."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    f = open(path, "a")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        f.close()
        return None
    return f


def held(path):
    """True while another process holds the lock file PATH (try_lock)."""
    if not os.path.exists(path): return False
    f = try_lock(path)
    if f is None: return True
    f.close()
    return False


def now():
    """The current local time as ISO 8601 with its offset, to the second."""
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def new_id(prefix, existing):
    """prefix-N, one more than the highest N among the existing ids."""
    n = [int(i.split("-", 1)[1]) for i in existing if i.startswith(prefix + "-") and i.split("-", 1)[1].isdigit()]
    return f"{prefix}-{max(n, default=0) + 1}"
