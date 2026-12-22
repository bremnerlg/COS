"""card: every cited page gets an address the person can open, when its archive has one."""
import os, pathlib, tempfile, unittest

from lk import card, conf


class Links(unittest.TestCase):
    def test_wikimedia_archives_link_to_the_online_page(self):
        self.assertEqual(card.link({"src": "wp", "p": "Ohm's_law"}), "https://en.wikipedia.org/wiki/Ohm's_law")
        self.assertEqual(card.link({"src": "wikt", "p": "serendipity"}), "https://en.wiktionary.org/wiki/serendipity")
        self.assertEqual(card.link({"src": "wp", "p": "C++"}), "https://en.wikipedia.org/wiki/C%2B%2B")

    def test_stack_exchange_archives_link_to_the_question(self):
        self.assertEqual(card.link({"src": "so", "p": "questions/605845"}), "https://stackoverflow.com/questions/605845")
        self.assertEqual(card.link({"src": "ee", "p": "questions/12"}), "https://electronics.stackexchange.com/questions/12")

    def test_other_archives_have_no_link(self):
        self.assertEqual(card.link({"src": "ddgit", "p": "git-commit"}), "")

    def books_uri(self):
        """the books folder as a file: address, e.g. file:///home/u/Books or file:///C:/Users/U/Books"""
        return pathlib.Path(conf.BOOKS).as_uri()

    def test_a_book_links_to_its_file_at_the_page(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(f"{d}/bk")
            with open(f"{d}/bk/docs.tsv", "w") as f:
                f.write("156\tPractical Electronics\tPdfs/Practical Electronics.pdf\tpdf\ten\ttextbook\t1056\t0\n")
                f.write("7\tA Novel\tEpubs/novel.epub\tepub\ten\tbook\t10\t0\n")
            card._BOOKS.clear()
            card.book_file("156", index=d)
            self.assertEqual(card.link({"src": "bk", "p": "156/52"}), f"{self.books_uri()}/Pdfs/Practical%20Electronics.pdf#page=52")
            self.assertEqual(card.link({"src": "bk", "p": "7/3"}), f"{self.books_uri()}/Epubs/novel.epub")
            self.assertEqual(card.link({"src": "bk", "p": "999/1"}), "")
            card._BOOKS.clear()


if __name__ == "__main__":
    unittest.main()
