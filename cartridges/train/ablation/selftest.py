"""cos-train selftest: the PyTorch protection hooks against the pure-Python maths, on a toy model. Runs in the trainer's
venv; prints PASS or FAIL per check and exits 1 on any failure."""
import os, sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import torch  # noqa: E402
from ablation import hooks, maths  # noqa: E402


def main():
    """Run the checks on a toy two-layer model with a 6-dimensional residual stream."""
    torch.manual_seed(0)
    d = 6
    r = hooks.unit(torch.randn(d))
    writer = torch.nn.Linear(4, d, bias=False)
    results = []

    w = writer.weight.detach().clone()
    hooks.re_ablate(torch.nn.ModuleDict({"o_proj": writer}), r)
    expect = maths.orthogonalize_rows_out(w.tolist(), r.tolist())
    results.append(("re_ablate matches the maths", torch.allclose(writer.weight, torch.tensor(expect), atol=1e-5)))
    try:
        hooks.unit(torch.zeros(d))
        results.append(("unit refuses the zero vector", False))
    except ValueError:
        results.append(("unit refuses the zero vector", True))
    x = torch.randn(4)
    results.append(("an ablated writer cannot write along r", abs(float(r @ writer(x).detach())) < 1e-5))

    # one optimiser step that pushes along r, then project_updates restores r̂ᵀW = 0
    opt = torch.optim.SGD(writer.parameters(), lr=0.5)
    (-(r @ writer(x))).backward(); opt.step()
    drifted = abs(float(r @ writer(x).detach()))
    hooks.project_updates(torch.nn.ModuleDict({"o_proj": writer}), r)
    results.append(("a step drifts along r, project_updates removes it", drifted > 1e-3 and abs(float(r @ writer(x).detach())) < 1e-5))

    layer = torch.nn.Linear(d, d)
    handle = hooks.ablate_forward(layer, r)
    h = layer(torch.randn(3, d))
    handle.remove()
    results.append(("ablate_forward removes r from the output", float((h @ r).abs().max()) < 1e-5))

    acts = [torch.randn(2, d), torch.randn(1, d)]
    expect = maths.activation_penalty([row for a in acts for row in a.tolist()], r.tolist(), 0.3)
    results.append(("activation_penalty matches the maths", abs(float(hooks.activation_penalty(acts, r, 0.3)) - expect) < 1e-4))

    for name, ok in results: print(f"{'PASS' if ok else 'FAIL'}  {name}")
    print(f"{sum(ok for _, ok in results)}/{len(results)} passed")
    return 0 if all(ok for _, ok in results) else 1


if __name__ == "__main__":
    sys.exit(main())
