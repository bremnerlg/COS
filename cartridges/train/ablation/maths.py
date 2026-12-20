"""The linear algebra of abliteration, in plain Python lists so it is checked without PyTorch.

The refusal direction r̂ is the normalised difference of the mean residual activations on prompts that are refused and
prompts that are answered. Abliteration removes it from every matrix W that writes into the residual stream:
W' = (I − r̂r̂ᵀ) W, so r̂ᵀW'x = 0 for every input x. A LoRA update BA keeps that property only if r̂ᵀB = 0.
hooks.py does the same with tensors; these functions are its reference.
"""
import math


def dot(a, b):
    """The dot product of two vectors."""
    return sum(x * y for x, y in zip(a, b))


def norm(a):
    """The Euclidean length of a vector."""
    return math.sqrt(dot(a, a))


def unit(a):
    """The vector scaled to length 1 (ValueError for the zero vector)."""
    n = norm(a)
    if n == 0: raise ValueError("the zero vector has no direction")
    return [x / n for x in a]


def mean(rows):
    """The mean of a list of vectors."""
    return [sum(c) / len(rows) for c in zip(*rows)]


def refusal_direction(refused, answered):
    """r̂: the unit difference in means between activations on refused and on answered prompts."""
    return unit([a - b for a, b in zip(mean(refused), mean(answered))])


def project_out(v, r):
    """(I − r̂r̂ᵀ) v: the vector with its component along the unit direction r removed."""
    k = dot(v, r)
    return [x - k * y for x, y in zip(v, r)]


def orthogonalize_rows_out(w, r):
    """(I − r̂r̂ᵀ) W for a matrix stored as rows (W maps into the residual stream, so its output space has r's length):
    each column loses its component along r."""
    cols = list(zip(*w))
    fixed = [project_out(list(c), r) for c in cols]
    return [list(row) for row in zip(*fixed)]


def matvec(w, x):
    """W x for a matrix stored as rows."""
    return [dot(row, x) for row in w]


def projection(h, r):
    """r̂ᵀh: how far an activation points along the refusal direction (the metric the penalty and the gate watch)."""
    return dot(h, r)


def activation_penalty(hs, r, weight):
    """λ Σ (r̂ᵀh)² over a list of activations: the extra loss that keeps activations off the refusal direction."""
    return weight * sum(projection(h, r) ** 2 for h in hs)


def coverage(r_new, r_old):
    """|r̂_newᵀ r̂_old|: 1 when a re-extracted direction is the one removed before, near 0 when refusal has moved."""
    return abs(dot(unit(r_new), unit(r_old)))
