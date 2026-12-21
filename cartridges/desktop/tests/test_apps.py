"""apps: installed applications from the .desktop entries, resolved by name without guessing."""
import unittest

from dk import apps
from tests.fake import FakeDesktop


class Index(FakeDesktop):
    def test_listed_apps_include_web_apps_and_skip_hidden_entries_and_links(self):
        names = {a.name for a in apps.index()}
        self.assertTrue({"Files", "Spotify", "YouTube", "Google Maps", "Google Photos"} <= names)
        self.assertNotIn("Hidden Helper", names)
        self.assertNotIn("Settings Link", names)
        self.assertTrue(next(a for a in apps.index() if a.name == "YouTube").webapp)

    def test_names_resolve_exactly_by_case_by_id_and_by_keyword(self):
        for name, want in (("Files", "Files"), ("files", "Files"), ("SPOTIFY", "Spotify"), ("the spotify app", "Spotify"),
                           ("nautilus", "Files"), ("folder manager", "Files"), ("youtube", "YouTube")):
            with self.subTest(name=name):
                app, _ = apps.resolve(name)
                self.assertIsNotNone(app)
                self.assertEqual(app.name, want)

    def test_an_ambiguous_name_returns_candidates_and_no_app(self):
        app, candidates = apps.resolve("google")
        self.assertIsNone(app)
        self.assertEqual(sorted(a.name for a in candidates), ["Google Maps", "Google Photos"])

    def test_an_unknown_name_returns_nothing(self):
        self.assertEqual(apps.resolve("the flux capacitor"), (None, []))

    def test_aliases_are_cached_and_include_the_id_and_program_name(self):
        app = next(a for a in apps.index() if a.name == "Files")
        self.assertIn("nautilus", app.aliases)
        self.assertIs(app.aliases, app.aliases)


if __name__ == "__main__":
    unittest.main()
