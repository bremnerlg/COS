"""paths: the model server paths and port follow the environment variables qwen-server uses."""
import os, subprocess, sys, unittest


class Paths(unittest.TestCase):
    def test_xdg_state_home_and_qwen_port_are_used(self):
        repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        env = {**os.environ, "XDG_STATE_HOME": "/tmp/cos-xdg-state-test", "QWEN_PORT": "12345"}
        out = subprocess.check_output([sys.executable, "-c",
                                       "from ct import paths; print(paths.PROFILE_STATE); print(paths.LIVE_PORT)"],
                                      cwd=repo, env=env, text=True)
        self.assertEqual(out.splitlines(), [os.path.join("/tmp/cos-xdg-state-test", "qwen-server", "profile"), "12345"])


if __name__ == "__main__":
    unittest.main()
