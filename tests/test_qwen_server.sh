# shellcheck shell=bash
# qwen-server with a fake llama-server: it records its arguments, answers /health without a key and, like the real
# server started with --api-key-file, refuses /slots without the key.

QS="$ENCY_REPO/bin/qwen-server"

# qs_setup: the fake llama-server in a LLAMA_DIR, one profile, and a free port in QWEN_PORT
qs_setup() {
  unset XDG_STATE_HOME
  export XDG_RUNTIME_DIR="$TMP/run"; mkdir -p "$XDG_RUNTIME_DIR"
  export QWEN_PORT; QWEN_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  mkdir -p "$TMP/llama" "$HOME/.config/cos" "$HOME/.local/share/llm-models/profiles"
  printf 'LLAMA_DIR="%s"\n' "$TMP/llama" >"$HOME/.config/cos/env"
  printf '# test profile\nctx-size 2048\n' >"$HOME/.local/share/llm-models/profiles/core.conf"
  cat >"$TMP/llama/llama-server" <<'PY'
#!/usr/bin/env python3
import http.server, json, os, sys
a = sys.argv[1:]
open(os.path.join(os.path.dirname(sys.argv[0]), "argv.txt"), "w").write("\n".join(a))
key = open(a[a.index("--api-key-file") + 1]).read().strip() if "--api-key-file" in a else None
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *x): pass
    def reply(self, code, body):
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(json.dumps(body).encode())
    def do_GET(self):
        if self.path == "/health": return self.reply(200, {"status": "ok"})
        if key and self.headers.get("Authorization") != f"Bearer {key}": return self.reply(401, {"error": "Invalid API Key"})
        self.reply(200, [{"id": 0, "is_processing": False}])
http.server.HTTPServer(("127.0.0.1", int(a[a.index("--port") + 1])), H).serve_forever()
PY
  chmod +x "$TMP/llama/llama-server"
}

# qs_stop: stop the fake server by its pid file (qwen-server stop looks for the real binary's command line)
qs_stop() { kill "$(cat "$HOME/.local/state/qwen-server/pid" 2>/dev/null)" 2>/dev/null || true; }

t_qwen_server_makes_a_private_key_and_starts_the_server_with_it() {
  qs_setup; trap qs_stop RETURN
  out=$("$QS" start 2>&1); has "$out" "ready: core on http://127.0.0.1:$QWEN_PORT"
  key="$HOME/.config/cos/server.key"
  eq "$(stat -c %a "$key")" 600
  eq "$(wc -c <"$key")" 32
  has "$(cat "$TMP/llama/argv.txt")" "--api-key-file
$key"
  first=$(cat "$key"); qs_stop; sleep 0.3; "$QS" start >/dev/null; eq "$(cat "$key")" "$first"   # made once, then kept
}

t_qwen_server_idle_check_sends_the_key() {
  qs_setup; trap qs_stop RETURN
  "$QS" start >/dev/null
  eq "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$QWEN_PORT/slots")" 401
  "$QS" idle 3                                                                      # true only when /slots answered
}
