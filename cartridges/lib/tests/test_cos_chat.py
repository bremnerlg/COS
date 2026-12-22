"""cos-chat on either system: its server, its private socket or pipe, and a stub COS that speaks Pi's RPC protocol. The
details of the protocol are tested in tests/test_cos_chat.sh."""
import json, os, shutil, subprocess, sys, tempfile, unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
CHAT = os.path.join(REPO, "bin", "cos-chat")
STUB = '''import json, sys
def emit(r): sys.stdout.write(json.dumps(r) + "\\n"); sys.stdout.flush()
for line in sys.stdin:
    c = json.loads(line)
    emit({"id": c.get("id"), "type": "response", "success": True, "data": {"sessionFile": "s.jsonl"}})
    if c["type"] == "prompt":
        emit({"type": "agent_start"})
        emit({"type": "message_start", "message": {"role": "assistant"}})
        emit({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": "You said " + c["message"]}})
        emit({"type": "message_end", "message": {"role": "assistant"}})
        emit({"type": "agent_settled", "aborted": False})
'''


class CosChat(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, ignore_errors=True)
        stub = os.path.join(self.d, "fake cos")
        with open(stub, "w") as f: f.write(f"#!{sys.executable}\n" + STUB)
        os.chmod(stub, 0o755)
        os.mkdir(os.path.join(self.d, "run"), 0o700)
        # USERNAME names the pipe, so a chat server that is really running is left alone
        self.env = {**os.environ, "COS_CHAT_COS": stub, "XDG_RUNTIME_DIR": os.path.join(self.d, "run"), "LOCALAPPDATA": self.d,
                    "USERNAME": f"test-{os.getpid()}", "COS_CHAT_IDLE_EXIT": "1", "PYTHONUTF8": "1"}

    def chat(self, *args):
        """(exit code, output) of cos-chat ARGS"""
        p = subprocess.run([sys.executable, CHAT, *args], env=self.env, capture_output=True, text=True, encoding="utf8", timeout=60)
        return p.returncode, p.stdout + p.stderr

    def test_the_first_question_starts_the_server_and_later_ones_share_it(self):
        self.assertEqual(self.chat("abort"), (0, ""))                             # nothing runs: nothing to stop
        self.assertEqual(self.chat("ask", "¿qué tal?"), (0, "You said ¿qué tal?\n"))
        records = [json.loads(l) for l in self.chat("ask", "--stream", "again")[1].splitlines()]
        self.assertEqual([r["type"] for r in records], ["delta", "done"])
        self.assertEqual(records[-1], {"type": "done", "text": "You said again", "session": "s.jsonl"})
        self.assertIn('"busy": false', self.chat("state")[1])


if __name__ == "__main__":
    unittest.main()
