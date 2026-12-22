"""The questions COS's Windows installer asks a person at a terminal: the models, the archives, the folders, and whether
to build the indexes. Every question offers the current choice, which Enter keeps. Standard library only."""
import os, sys

SLOT_NAMES = {"core": "C3P0, the main assistant", "fast": "WALL-E, the fast one",
              "abl": "COS, with fewer refusals", "uabl": "Skynet, with the fewest refusals"}
PAGE = 20                                                 # archives shown at once


def person_present():
    """Whether a person can answer: standard input is a console. Windows calls the null device a terminal too, so there
    the console itself is asked."""
    if not sys.stdin or not sys.stdin.isatty(): return False
    if os.name != "nt": return True
    import ctypes, msvcrt
    mode = ctypes.c_ulong()
    return bool(ctypes.windll.kernel32.GetConsoleMode(ctypes.c_void_p(msvcrt.get_osfhandle(sys.stdin.fileno())),
                                                      ctypes.byref(mode)))


def ask(question, default="", read=input):
    """The person's answer to QUESTION, or DEFAULT for Enter."""
    return read(f"{question} [{default}]: " if default else f"{question}: ").strip() or default


def ask_yes(question, default, read=input):
    """Whether the person says yes to QUESTION."""
    while True:
        answer = ask(question + " (y/n)", "y" if default else "n", read).lower()
        if answer in ("y", "yes", "n", "no"): return answer.startswith("y")


def ask_folder(question, default, must_exist, read=input):
    """A folder's full path, or "" when the person leaves it empty. ~ is the home folder; quotes, as Explorer's "Copy as
    path" puts them, are dropped."""
    while True:
        answer = ask(question, default, read).strip('"')
        if not answer or answer == "-": return ""
        path = os.path.abspath(os.path.expanduser(answer))
        if os.path.isdir(path) or not must_exist: return path
        print(f"  there is no folder {path} (- for none)")


def ask_model(slot, rows, current, memory, read=input):
    """The model for one slot: a row's id, or "skip"."""
    print(f"\n{SLOT_NAMES[slot]}:")
    print("  0. none")
    for n, row in enumerate(rows, 1):
        fits = "" if memory >= int(row[4]) else "; larger than this GPU's memory, so slower"
        print(f"  {n}. {row[2]}, {int(row[3]) / 1024:.1f} GB download{fits}")
    ids = ["skip"] + [r[0] for r in rows]
    default = ids.index(current) if current in ids else 0
    while True:
        answer = ask("  number", str(default), read)
        if answer.isdigit() and int(answer) < len(ids): return ids[int(answer)]


def ask_archives(rows, current, read=input):
    """The keys of the Kiwix archives to have, from the rows of manifests/kiwix.tsv."""
    print("\nOffline archives COS searches and quotes (downloaded from kiwix.org):")
    known = [r[0] for r in rows]
    shown = 0
    while shown < len(rows):
        for row in rows[shown:shown + PAGE]:
            print(f"  {'*' if row[0] in current else ' '} {row[0]:<7}{row[3]}")
        shown += PAGE
        if shown < len(rows) and ask("  Enter shows more, q goes on to the choice", "", read).lower() == "q": break
    while True:
        answer = ask("  keys to have, separated by spaces (- for none)", " ".join(current) or "-", read)
        keys = [] if answer == "-" else answer.replace(",", " ").split()
        unknown = [k for k in keys if k not in known]
        if not unknown: return keys
        print(f"  not in the list: {', '.join(unknown)}")


def run(choices, given, models, archives, memory, read=input):
    """Ask about everything in CHOICES (slots, data, books, archives, index, voice) that was not GIVEN on the command line, and
    return the new choices. MODELS and ARCHIVES are the manifests' rows, MEMORY the MiB a model may use."""
    out = dict(choices)
    if "slots" not in given:
        print("The assistants, each with its own model; one is loaded at a time:")
        out["slots"] = {slot: ask_model(slot, [m for m in models if m[1] == slot], choices["slots"].get(slot, "skip"), memory, read)
                        for slot in SLOT_NAMES}
    if "data" not in given:
        print("\nThe data folder holds the archives, the indexes and COS's notebook.")
        out["data"] = ask_folder("  folder", choices["data"], False, read) or choices["data"]
    if "archives" not in given: out["archives"] = ask_archives(archives, choices["archives"], read)
    if "books" not in given:
        print("\nYour books (PDF, EPUB, Markdown and more) are read where they are and never changed.")
        out["books"] = ask_folder("  folder (- for none)", choices["books"], True, read)
    if "index" not in given and (out["archives"] or out["books"]):
        out["index"] = ask_yes("\nBuild the search indexes now? Hours for Wikipedia and Stack Overflow; `cos-index` does it later",
                               choices["index"], read)
    if "voice" not in given:
        print("\nVoice: COS types what you say (alt+v), speaks its replies, and listens for its name while it is open.")
        out["voice"] = ask_yes("Install voice?", choices["voice"], read)
    return out
