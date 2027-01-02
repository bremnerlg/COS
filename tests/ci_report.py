#!/usr/bin/env python3
"""Run test suites in CI and report each failing one as a GitHub annotation, so a failure can be read from the run's
check annotations (public through the API) as well as from its log.

  python3 tests/ci_report.py unittest DIR...    python -m unittest discover -s tests -t . in each DIR
  python3 tests/ci_report.py node FILE...       node --test on each FILE
  python3 tests/ci_report.py run TITLE CMD...   any command (an install, a smoke test), from the repo's root

Exits 1 when any suite failed. Standard library only (it also runs on the Windows runner).
"""
import os, re, subprocess, sys

REPORT_CHARS = 6000          # most characters of a failing suite's output put in its annotation
# the lines naming a failure: unittest, node --test, a Python traceback's last line, tests/run.sh's FAIL and "failed at"
FAILURE_LINE = re.compile(r"^(?:FAIL|ERROR): .*$|^not ok .*$|^\w*(?:Error|Exception)\b.*$|^\s*FAIL \w+.*$|^\s*failed at .*$",
                          re.M)


def annotate(title, text):
    """Print a GitHub error annotation (its message escaped as the workflow commands require)."""
    msg = text[:REPORT_CHARS].replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(f"::error title={title}::{msg}", flush=True)


def run(title, argv, cwd):
    """Run one suite; on failure annotate its failing tests (the lines naming them) and its output's end."""
    try:
        p = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    except OSError as e:                                     # the program itself is missing
        annotate(title, f"could not start {argv[0]}: {e}")
        return False
    out = p.stdout + p.stderr
    print(f"::group::{title} (exit {p.returncode})\n{out}\n::endgroup::", flush=True)
    if p.returncode == 0: return True
    names = "\n".join(dict.fromkeys(m.group(0).strip()[:300] for m in FAILURE_LINE.finditer(out)))
    annotate(title, f"{names}\n----\n{out[-REPORT_CHARS // 2:]}")
    return False


def main(kind, targets):
    """Run every target of one kind (or, for run, the one command TITLE CMD...); returns the exit code."""
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if kind == "run":
        return 0 if run(targets[0], targets[1:], root) else 1
    ok = True
    for t in targets:
        if kind == "unittest":
            ok &= run(t, [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-t", "."], os.path.join(root, t))
        else:
            ok &= run(t, ["node", "--test", t], root)
    return 0 if ok else 1


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] not in ("unittest", "node", "run"): sys.exit(__doc__)
    if sys.argv[1] == "run" and len(sys.argv) < 4: sys.exit(__doc__)
    sys.exit(main(sys.argv[1], sys.argv[2:]))
