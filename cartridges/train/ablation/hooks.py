"""Ablation protection for PyTorch models (runs in the trainer's venv, on Colab or locally). Each function mirrors one
in maths.py, which the tests check it against on a toy model (cos-train selftest).

  refusal_direction(model, layer, refused, answered, tok)  r̂ from the mean residual activations at one layer
  project_updates(model, r, names)      after each optimiser step, W ← (I − r̂r̂ᵀ)W for the residual writers (for LoRA,
                                        B ← (I − r̂r̂ᵀ)B, so r̂ᵀBA = 0)
  activation_penalty(acts, r, weight)   λ Σ (r̂ᵀh)², added to the loss
  ablate_forward(module, r)             a forward hook that removes r̂ from a module's output
  re_ablate(model, r, names)            orthogonalise the residual writers again after training
"""
import torch


def unit(v):
    """v scaled to length 1 (ValueError for the zero vector, as maths.unit does)."""
    n = v.norm()
    if n == 0: raise ValueError("the zero vector has no direction")
    return v / n


@torch.no_grad()
def refusal_direction(model, layer, refused, answered, tokenizer):
    """r̂ at one decoder layer: the unit difference in means of the last-token hidden states for refused and answered
    prompts (lists of strings)."""
    def mean_state(prompts):
        states = []
        for p in prompts:
            ids = tokenizer.apply_chat_template([{"role": "user", "content": p}], add_generation_prompt=True,
                                                return_tensors="pt").to(model.device)
            out = model(ids, output_hidden_states=True)
            states.append(out.hidden_states[layer][0, -1].float())
        return torch.stack(states).mean(0)
    return unit(mean_state(refused) - mean_state(answered))


def _project_rows(w, r):
    """(I − r̂r̂ᵀ) W for a weight whose first dimension is the residual stream (nn.Linear stores out × in)."""
    r = r.to(w.dtype).to(w.device)
    w.sub_(torch.outer(r, r @ w))


@torch.no_grad()
def project_updates(model, r, names=("o_proj", "down_proj", "out_proj")):
    """Remove r̂ from what every residual writer can write: its LoRA B factor when it has one, else its weight. Call
    after each optimiser step (a TrainerCallback's on_step_end)."""
    for name, mod in model.named_modules():
        if not any(name.endswith(n) for n in names): continue
        lora_b = getattr(mod, "lora_B", None)
        if lora_b is not None:
            for b in lora_b.values(): _project_rows(b.weight, r)
        elif hasattr(mod, "weight") and mod.weight.dim() == 2 and mod.weight.shape[0] == r.shape[0]:
            _project_rows(mod.weight, r)


def activation_penalty(acts, r, weight):
    """λ Σ (r̂ᵀh)² over a list of activation tensors (..., d)."""
    return weight * sum(((a.float() @ r.float()) ** 2).sum() for a in acts)


def ablate_forward(module, r):
    """Register a forward hook that removes r̂ from the module's output; returns the handle (handle.remove() undoes it)."""
    def hook(_m, _inp, out):
        h = out[0] if isinstance(out, tuple) else out
        rr = r.to(h.dtype).to(h.device)
        h = h - (h @ rr).unsqueeze(-1) * rr
        return (h, *out[1:]) if isinstance(out, tuple) else h
    return module.register_forward_hook(hook)


@torch.no_grad()
def re_ablate(model, r, names=("o_proj", "down_proj", "out_proj")):
    """Orthogonalise the residual writers' weights against r̂ again (after merging an adapter, or training a clean base)."""
    for name, mod in model.named_modules():
        if any(name.endswith(n) for n in names) and hasattr(mod, "weight") and mod.weight.dim() == 2 \
                and mod.weight.shape[0] == r.shape[0]:
            _project_rows(mod.weight, r)
