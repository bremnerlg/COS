"""Ablation protection: keeping an abliterated model's refusal direction removed while it is fine-tuned.
maths.py is pure Python (tested everywhere); hooks.py applies the same operations to PyTorch models (the trainer's venv)."""
