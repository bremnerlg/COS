"""ct: COS's training tools behind `cos-train` (feedback, tested rules, datasets, jobs, evaluation, deployment).

cartridges/lib (cosplat, the platform layer for Linux and Windows) is put on the import path here, so every module can
import cosplat."""
import os, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "lib"))
