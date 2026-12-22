"""build (lookup-build): what publish accepts, what counts as up to date, and which steps all runs."""
import json, os, shutil, tempfile, unittest
from unittest import mock

from lk import build, conf

DOCS = "1\tBook\tfile.pdf\ten\tgeneral\t1\t0\t0\n"


class Build(unittest.TestCase):
    """A books source and an archive source (se) in a temporary folder, with the compiled tools and the model faked."""

    def setUp(self):
        self.d = os.path.join(tempfile.mkdtemp(), "with a space")
        self.addCleanup(shutil.rmtree, os.path.dirname(self.d))
        self.index, self.build = os.path.join(self.d, "index"), os.path.join(self.d, "build")
        sources = {"bk": {"kind": "bk", "prefix": "-"}, "ee": {"kind": "se", "prefix": "electronics"}}
        for target, name, value in ((conf, "INDEX", self.index), (conf, "ZIMS", self.path("zims")), (conf, "BOOKS", self.path("books")),
                                    (conf, "MODELS", self.path("models")), (conf, "SOURCES", sources),
                                    (build, "BUILD", self.build), (build, "stop_lookupd", mock.Mock()), (build, "print", mock.Mock())):
            p = mock.patch.object(target, name, value, create=name == "print")
            p.start(); self.addCleanup(p.stop)

    def path(self, *parts):
        return os.path.join(self.d, *parts)

    def put(self, *parts, data=b""):
        """a file in the temporary folder"""
        os.makedirs(os.path.dirname(self.path(*parts)), exist_ok=True)
        with open(self.path(*parts), "wb") as f: f.write(data)

    def put_books(self, folder):
        """the keyword index of the books in FOLDER (build or index)"""
        self.put(folder, "bk", "books.xapian", data=b"index"); self.put(folder, "bk", "docs.tsv", data=DOCS.encode())

    def archive(self, name, uuid):
        """a file with a ZIM header"""
        self.put("zims", name, data=b"ZIM\x04\0\0\0\0" + uuid * 16)

    def published(self, *parts):
        return os.path.exists(os.path.join(self.index, *parts))

    def test_publish_refuses_incomplete_vectors_and_removes_stale_ones(self):
        self.put_books("build")
        self.put("build", "bk", "ids.u32", data=b"\1\0\0\0"); self.put("build", "bk", "vec1.bin", data=bytes(47))
        with self.assertRaisesRegex(build.BuildError, "vectors incomplete"): build.do_publish("bk")
        self.assertFalse(self.published("bk", "books.xapian"))
        self.put("build", "bk", "vec1.bin", data=bytes(48))
        build.do_publish("bk")
        self.assertTrue(build.current("bk"))
        with open(self.path("index", "bk", "manifest.json")) as f: m = json.load(f)
        self.assertEqual((m["vectors"], m["documents"], m["archive"], m["archive_uuid"]), (1, 1, "Books library", None))
        self.put("index", "bk", "manifest.json", data=json.dumps({**m, "vectors": 2}).encode())
        self.assertFalse(build.current("bk"), "a manifest that disagrees with the files")
        build.remove(self.path("build", "bk"), build.VECTOR_FILES)
        build.do_publish("bk")
        self.assertEqual([self.published("bk", f) for f in ("vec1.bin", "ids.u32", "books.xapian")], [False, False, True])
        self.assertFalse(build.current("bk"), "an index with no vectors")

    def test_publish_refuses_books_that_were_never_built(self):
        with self.assertRaisesRegex(build.BuildError, "not built yet"): build.do_publish("bk")
        self.assertFalse(os.path.exists(os.path.join(self.index, "bk")))

    def test_publish_refuses_a_build_of_another_archive_version(self):
        self.archive("electronics_2026-01.zim", b"a"); self.archive("electronics_2026-07.zim", b"b")
        self.put("build", "ee", "meta.bin", data=bytes(24)); self.put("build", "ee", "zim.uuid", data=(b"a" * 16).hex().encode())
        with self.assertRaisesRegex(build.BuildError, "another archive version"): build.do_publish("ee")
        self.put("build", "ee", "zim.uuid", data=(b"b" * 16).hex().encode())      # the newest archive counts
        build.do_publish("ee")
        self.assertTrue(build.published_keyword("ee")); self.assertFalse(build.current("ee"))

    def run_all(self, keys=()):
        """the steps do_all runs, with the pass and the embedding faked"""
        calls = []

        def fake_pass(key):
            calls.append(f"pass {key}"); self.put("build", key, "text.tsv", data=bytes(9 if key == "bk" else 5))
            if key == "bk": self.put_books("build")
            else: self.put("build", key, "meta.bin", data=bytes(24)); self.put("build", key, "zim.uuid", data=(b"a" * 16).hex().encode())

        def fake_embed(embed_keys):
            for key in embed_keys:
                calls.append(f"embed {key}"); self.put("build", key, "ids.u32", data=bytes(4)); self.put("build", key, "vec1.bin", data=bytes(48))
        with mock.patch.object(build, "do_pass", fake_pass), mock.patch.object(build, "do_embed", fake_embed): build.do_all(list(keys))
        return calls

    def test_all_resumes_embedding_without_another_pass(self):
        self.put_books("index"); self.put_books("build"); self.put("build", "bk", "text.tsv")
        self.assertEqual(self.run_all(["bk"]), ["embed bk"])
        self.assertTrue(build.current("bk"))
        self.assertEqual(self.run_all(["bk"]), [])                                  # up to date: nothing to do

    def test_all_makes_every_source_searchable_before_embedding_and_skips_missing_archives(self):
        os.makedirs(self.path("books"))
        self.assertEqual(self.run_all(), ["pass bk", "embed bk"])                   # ee has no archive
        shutil.rmtree(self.index)
        self.archive("electronics_2026-07.zim", b"a")
        self.assertEqual(self.run_all(), ["pass bk", "pass ee", "embed ee", "embed bk"])     # the smaller text first

    def test_a_missing_archive_asked_for_by_name_is_an_error(self):
        with mock.patch("sys.stderr"):
            self.assertEqual(build.main(["pass", "ee"]), 1)
            self.assertEqual(build.main(["pass", "nothing"]), 1)

    def test_clean_keeps_the_scratch_text_until_the_index_is_published(self):
        self.put_books("build"); self.put("build", "bk", "text.tsv")
        build.do_clean("bk"); self.assertTrue(os.path.exists(self.path("build", "bk", "text.tsv")))
        self.put("build", "bk", "ids.u32", data=bytes(4)); self.put("build", "bk", "vec1.bin", data=bytes(48))
        build.do_publish("bk"); build.do_clean("bk")
        self.assertFalse(os.path.exists(self.path("build", "bk", "text.tsv"))); self.assertTrue(build.current("bk"))


if __name__ == "__main__":
    unittest.main()
