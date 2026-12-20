"""ablation.maths: the projection abliteration applies, checked by hand on small vectors (hooks.py is checked against
these functions by cos-train selftest, in the trainer's environment)."""
import unittest

from ablation import maths


class Maths(unittest.TestCase):
    def test_the_direction_is_the_unit_difference_in_means(self):
        r = maths.refusal_direction([[2, 0], [4, 0]], [[0, 0], [0, 0]])
        self.assertEqual(r, [1.0, 0.0])
        with self.assertRaises(ValueError): maths.refusal_direction([[1, 1]], [[1, 1]])

    def test_projecting_out_leaves_nothing_along_r(self):
        r = maths.unit([3, 4])
        v = maths.project_out([2, 1], r)
        self.assertAlmostEqual(maths.dot(v, r), 0.0)
        self.assertAlmostEqual(v[0], 2 - 0.4 * 3)                       # (2,1)·(0.6,0.8) = 2, minus 2·(0.6, 0.8)

    def test_an_orthogonalized_writer_cannot_write_along_r_for_any_input(self):
        r = maths.unit([1, 2, 2])
        w = [[1, 0], [2, 1], [0, 3]]                                    # 3-dim residual stream, 2 inputs
        w2 = maths.orthogonalize_rows_out(w, r)
        for x in ([1, 0], [0, 1], [3, -2]):
            self.assertAlmostEqual(maths.projection(maths.matvec(w2, x), r), 0.0)
        self.assertNotAlmostEqual(maths.projection(maths.matvec(w, [1, 0]), r), 0.0)

    def test_penalty_and_coverage(self):
        r = [1.0, 0.0]
        self.assertAlmostEqual(maths.activation_penalty([[2, 5], [-1, 0]], r, 0.5), 0.5 * (4 + 1))
        self.assertAlmostEqual(maths.coverage([0, -2], [0, 1]), 1.0)
        self.assertAlmostEqual(maths.coverage([1, 0], [0, 1]), 0.0)
