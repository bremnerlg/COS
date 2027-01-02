"""How a message names the next step: as a cos-train command in a terminal, or as the /train or /pref command inside
COS. The Pi extensions run cos-train with --in-cos, which sets COS_TRAIN_IN_COS for this process and the run it
starts, so their messages name the command the person can type where they are. A step that COS has no command for is
always named as its cos-train command."""
import os

ENV = "COS_TRAIN_IN_COS"
STEPS = {   # step: (cos-train words, the command inside COS or None)
    "feedback": ("feedback list", "/train list"),
    "synthesize": ("review next --slot SLOT", "/train synthesize"),
    "test": ("rules test", "/pref test"),
    "run": ("job run", None),
    "show": ("job show", "/train status"),
    "import": ("job import", None),
    "eval": ("eval", None),
    "rollback": ("rollback", "/train undo"),
    "venv": ("venv", None),
    "train": ("run start", "/train run"),
    "status": ("run status", "/train status"),
    "deploy": ("run deploy", "/train deploy"),
    "cancel": ("cancel", "/train cancel"),
}


WITH_ARGS = {"test"}   # steps whose command inside COS takes the args too (/pref test RULE; /train finds its ids)


def cmd(step, *args):
    """The command that runs step, as the person would type it: the command in COS (with args only for WITH_ARGS),
    else cos-train with its words and args."""
    terminal, in_cos = STEPS[step]
    if in_cos and os.environ.get(ENV) == "1":
        return " ".join([in_cos] + [str(a) for a in args]) if step in WITH_ARGS else in_cos
    return " ".join(["cos-train", terminal] + [str(a) for a in args])
