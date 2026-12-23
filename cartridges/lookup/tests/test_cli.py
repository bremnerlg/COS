"""cli: reading a cited source by its reference (lookup open)."""
import contextlib, io, unittest
from unittest import mock

from lk import cli, net, svc


class OpenReference(unittest.TestCase):
    def open(self, ref, paths):
        """lookup open REF against a lookupd that has only PATHS; returns (its output, the (path, start) it was asked for)."""
        asked = []
        def call(cmd, src, path, start, count):
            asked.append((path, start))
            if path not in paths: raise RuntimeError("lookupd: Cannot find entry")
            return {"title": path, "total": 80, "pass": [{"i": start, "h": "Intro", "x": "text", "k": "text"}]}
        out = io.StringIO()
        with mock.patch.object(svc, "start_lookupd"), mock.patch.object(net.d, "call", side_effect=call), \
             contextlib.redirect_stdout(out):
            cli.main(["open", ref])
        return out.getvalue(), asked

    def test_a_reference_with_a_space_for_its_hash_is_read_from_that_passage(self):
        out, asked = self.open("wp:Tacoma_Narrows_Bridge_(1940) 24", {"Tacoma_Narrows_Bridge_(1940)"})
        self.assertEqual(asked, [("Tacoma_Narrows_Bridge_(1940) 24", 0), ("Tacoma_Narrows_Bridge_(1940)", 22)])
        self.assertIn("#22", out)

    def test_a_path_that_ends_in_a_number_is_read_as_it_is(self):
        _, asked = self.open("wp:Apollo 11", {"Apollo 11"})
        self.assertEqual(asked, [("Apollo 11", 0)])
        _, asked = self.open("wp:Lake_Baikal#12", {"Lake_Baikal"})
        self.assertEqual(asked, [("Lake_Baikal", 10)])

    def test_a_reference_that_is_found_neither_way_is_reported(self):
        with self.assertRaises(RuntimeError): self.open("wp:No_such_page 3", set())
        with self.assertRaises(RuntimeError): self.open("wp:No_such_page#3", set())


if __name__ == "__main__":
    unittest.main()
