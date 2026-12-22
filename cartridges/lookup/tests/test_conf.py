"""conf: settings come from the environment, then the installer's env file."""
import os, tempfile, unittest
from unittest import mock

from lk import conf


class EnvFile(unittest.TestCase):
    def test_reads_quoted_and_plain_values_and_skips_the_rest(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write('LLAMA_DIR="/opt/llama/vulkan"\nLLAMA_DEVICE=Vulkan1\nexport LLAMA_DIR LLAMA_DEVICE\n# note\n')
        try:
            self.assertEqual(conf.env_file(f.name), {"LLAMA_DIR": "/opt/llama/vulkan", "LLAMA_DEVICE": "Vulkan1"})
        finally:
            os.unlink(f.name)
        self.assertEqual(conf.env_file("/nonexistent/env"), {})

    def test_environment_wins_over_the_file_then_the_default(self):
        with mock.patch.dict(conf._ENV, {"LOOKUP_BOOKS": "/from/file"}, clear=True):
            with mock.patch.dict(os.environ, {"LOOKUP_BOOKS": "/from/env"}):
                self.assertEqual(conf.setting("LOOKUP_BOOKS", "/default"), "/from/env")
            with mock.patch.dict(os.environ, {}, clear=True):
                self.assertEqual(conf.setting("LOOKUP_BOOKS", "/default"), "/from/file")
                self.assertEqual(conf.setting("MISSING", "/default"), "/default")

    def test_the_server_key_can_be_set_with_cos_server_key(self):
        with mock.patch.dict(conf._ENV, {"COS_SERVER_KEY": "/from/file.key"}, clear=True):
            with mock.patch.dict(os.environ, {"COS_SERVER_KEY": "/from/env.key"}):
                self.assertEqual(conf.setting("COS_SERVER_KEY", "/default.key"), "/from/env.key")
            with mock.patch.dict(os.environ, {}, clear=True):
                self.assertEqual(conf.setting("COS_SERVER_KEY", "/default.key"), "/from/file.key")


@unittest.skipIf(conf.cosplat.WINDOWS, "Linux folder modes; the Windows folder is checked in cartridges/lib/tests")
class RuntimeFolder(unittest.TestCase):
    def test_the_fallback_is_private_and_refuses_links_or_open_folders(self):
        import stat
        with tempfile.TemporaryDirectory() as d:
            run = os.path.join(d, "cos-123")
            with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": ""}), \
                    mock.patch.object(conf.cosplat, "runtime_base", lambda: run):
                self.assertEqual(conf.ensure_runtime_dir(), run)
                self.assertEqual(stat.S_IMODE(os.stat(run).st_mode), 0o700)
                os.chmod(run, 0o755)
                with self.assertRaises(RuntimeError): conf.ensure_runtime_dir()
                os.rmdir(run); os.mkdir(os.path.join(d, "real"))
                os.symlink(os.path.join(d, "real"), run)
                with self.assertRaises(RuntimeError): conf.ensure_runtime_dir()


class DataFolders(unittest.TestCase):
    def test_archive_and_index_folders(self):
        with mock.patch.dict(conf._ENV, {"LOOKUP_ZIMS": "/file/zims", "LOOKUP_INDEX": "/file/index"}, clear=True):
            with mock.patch.dict(os.environ, {}, clear=True):          # the installer's folders
                self.assertEqual(conf.data_folder("LOOKUP_ZIMS", "kiwix"), "/file/zims")
                self.assertEqual(conf.data_folder("LOOKUP_INDEX", "index"), "/file/index")
            with mock.patch.dict(os.environ, {"LOOKUP_ZIMS": "/env/zims"}, clear=True):
                self.assertEqual(conf.data_folder("LOOKUP_ZIMS", "kiwix"), "/env/zims")
            # a caller's own books folder never gets the installed archives
            with mock.patch.dict(os.environ, {"LOOKUP_BOOKS": "/my/books"}, clear=True), mock.patch.object(conf, "BOOKS", "/my/books"):
                self.assertEqual(conf.data_folder("LOOKUP_ZIMS", "kiwix"), "/my/books/kiwix")
        with mock.patch.dict(conf._ENV, {}, clear=True), mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch.object(conf, "BOOKS", "/data"):
            self.assertEqual(conf.data_folder("LOOKUP_INDEX", "index"), "/data/index")


if __name__ == "__main__":
    unittest.main()
