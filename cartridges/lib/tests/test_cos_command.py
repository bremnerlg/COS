"""bin/cos hands Pi the installer's settings (~/.config/cos/env), which the extensions read from the environment."""
import importlib.machinery, importlib.util, os, unittest
from unittest import mock

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))


def load_cos():
    """bin/cos as a module (it has no .py extension), without running it."""
    loader = importlib.machinery.SourceFileLoader("cos_command", os.path.join(REPO, "bin", "cos"))
    with mock.patch("sys.dont_write_bytecode", True):
        module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(module)
    return module


class CosCommand(unittest.TestCase):
    """cos with Pi, the model server and the env file replaced."""

    def pi_env(self, environ):
        """The environment cos starts Pi with, when the env file names an igpu tier and ENVIRON is set."""
        cos = load_cos()
        with mock.patch.object(cos, "pi_command", return_value=["pi"]), \
                mock.patch.object(cos, "start_server"), \
                mock.patch.object(cos.cosplat, "env_file", return_value={"COS_TIER": "igpu", "LOOKUP_BOOKS": "/books"}), \
                mock.patch.object(cos.cosplat, "replace_process") as run, \
                mock.patch.dict(os.environ, environ):
            for name in {"COS_TIER", "LOOKUP_BOOKS"} - set(environ): os.environ.pop(name, None)
            cos.main(["-p", "hello"])
        self.assertEqual(run.call_args.args[0], ["pi", "-p", "hello"])
        return run.call_args.kwargs["env"]

    def test_pi_gets_the_installers_settings(self):
        env = self.pi_env({})
        self.assertEqual((env["COS_TIER"], env["LOOKUP_BOOKS"]), ("igpu", "/books"))

    def test_the_persons_environment_wins_over_the_env_file(self):
        self.assertEqual(self.pi_env({"COS_TIER": "gpu"})["COS_TIER"], "gpu")


if __name__ == "__main__":
    unittest.main()
