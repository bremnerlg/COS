"""How a message names the next step: as a cos-train command in a terminal, or as a /training command inside COS.
The Pi extension runs cos-train with --in-cos, which sets COS_TRAIN_IN_COS for this process and the training worker it
starts, so their messages name the command the person can type where they are."""
import os

ENV = "COS_TRAIN_IN_COS"
STEPS = {   # step: (cos-train words, /training words)
    "feedback": ("feedback list", "feedback"),
    "draft": ("rules from-feedback", "draft"),
    "test": ("rules test", "test"),
    "run": ("job run", "run"),
    "show": ("job show", "jobs"),
    "import": ("job import", "import"),
    "eval": ("eval", "eval"),
    "rollback": ("rollback", "rollback"),
    "venv": ("venv", "venv"),
}


def cmd(step, *args):
    """The command that runs step with args, as the person would type it: /training ... in COS, else cos-train ..."""
    terminal, in_cos = STEPS[step]
    words = ["/training", in_cos] if os.environ.get(ENV) == "1" else ["cos-train", terminal]
    return " ".join(words + [str(a) for a in args])
