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
        if self.path == "/health":
            if os.path.exists(os.path.join(os.path.dirname(sys.argv[0]), "loading")): return self.reply(503, {"status": "loading"})
            return self.reply(200, {"status": "ok"})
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
  has "$(cat "$TMP/llama/argv.txt")" "--slot-save-path
$XDG_RUNTIME_DIR/qwen-server-slots"
  eq "$(stat -c %a "$XDG_RUNTIME_DIR/qwen-server-slots")" 700
  first=$(cat "$key"); qs_stop; sleep 0.3; "$QS" start >/dev/null; eq "$(cat "$key")" "$first"   # made once, then kept
}

t_qwen_server_idle_check_sends_the_key() {
  qs_setup; trap qs_stop RETURN
  "$QS" start >/dev/null
  eq "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$QWEN_PORT/slots")" 401
  "$QS" idle 3                                                                      # true only when /slots answered
}

t_qwen_server_waits_for_a_loading_profile_and_switch_is_a_noop_when_healthy() {
  qs_setup; trap qs_stop RETURN
  mkdir -p "$HOME/.local/state/qwen-server"; touch "$TMP/llama/loading"
  "$TMP/llama/llama-server" --port "$QWEN_PORT" --api-key-file /dev/null >/dev/null 2>&1 &
  local first=$!
  echo "$first" >"$HOME/.local/state/qwen-server/pid"; echo core >"$HOME/.local/state/qwen-server/profile"
  for _ in $(seq 50); do curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$QWEN_PORT/health" && break; sleep 0.1; done
  ( sleep 0.3; rm -f "$TMP/llama/loading" ) &
  out=$("$QS" start core 2>&1)
  has "$out" "already running (core, pid $first)"; kill -0 "$first"
  eq "$(cat "$HOME/.local/state/qwen-server/pid")" "$first"
  out=$("$QS" switch core 2>&1)
  has "$out" "already running (core, pid $first)"; kill -0 "$first"
  eq "$(cat "$HOME/.local/state/qwen-server/pid")" "$first"
}

t_qwen_server_forces_no_prompt_cache_on_any_lora_profile() {
  qs_setup; trap qs_stop RETURN
  local p="$HOME/.local/share/llm-models/profiles"
  printf '# tuned profile\nctx-size 2048\ncache-ram 3072\ncache-prompt\nlora /adapters/a.gguf\n' >"$p/tuned-test.conf"
  "$QS" start tuned-test >/dev/null
  local argv; argv=$(cat "$TMP/llama/argv.txt")
  has "$argv" "--no-cache-prompt"
  eq "$(printf '%s\n' "$argv" | grep -c '^--no-cache-prompt$')" 1
  eq "$(printf '%s\n' "$argv" | grep -A1 '^--cache-ram$' | tail -1)" 0
  eq "$(printf '%s\n' "$argv" | grep -c '^--cache-ram$')" 1
  ! printf '%s\n' "$argv" | grep -qx -- '--cache-prompt'
  ! printf '%s\n' "$argv" | grep -q '3072'
  qs_stop; sleep 0.3
  printf '# base profile\nctx-size 2048\ncache-ram 3072\n' >"$p/base-test.conf"
  "$QS" start base-test >/dev/null
  argv=$(cat "$TMP/llama/argv.txt")
  eq "$(printf '%s\n' "$argv" | grep -A1 '^--cache-ram$' | tail -1)" 3072
  ! printf '%s\n' "$argv" | grep -qx -- '--no-cache-prompt'
}

t_qwen_server_starts_without_nvidia_smi_and_handles_odd_vram() {
  qs_setup; trap qs_stop RETURN
  mkdir -p "$TMP/no-smi-bin"
  local c p
  for c in env bash mkdir chmod stat id cat head base64 tr curl grep awk seq sleep nohup pgrep flock ls sed rm dirname python3; do
    p=$(type -P "$c" 2>/dev/null) || continue
    ln -s "$p" "$TMP/no-smi-bin/$c"
  done
  out=$(PATH="$TMP/no-smi-bin" "$QS" start core 2>&1)
  has "$out" "ready: core on http://127.0.0.1:$QWEN_PORT"
  qs_stop; sleep 0.3
  stub nvidia-smi 'echo N/A'
  out=$("$QS" start core 2>&1); has "$out" "ready: core"; ! printf '%s\n' "$out" | grep -q "only N/A"
  qs_stop; sleep 0.3
  stub nvidia-smi 'echo 100'
  out=$("$QS" start core 2>&1); has "$out" "only 100 MiB VRAM free"; has "$out" "ready: core"
}

t_qwen_server_waits_as_long_as_the_profile_allows() {   # a profile's "# load-seconds N" replaces the default wait
  qs_setup; trap qs_stop RETURN
  local p="$HOME/.local/share/llm-models/profiles"
  printf '# slow profile\n# load-seconds 2\nctx-size 2048\n' >"$p/slow.conf"; touch "$TMP/llama/loading"
  local t0=$SECONDS
  if out=$("$QS" start slow 2>&1); then echo "a start that times out must fail"; return 1; fi
  has "$out" "timed out waiting for the model to load"; [ $((SECONDS - t0)) -lt 30 ]
  qs_stop; sleep 0.3
  ( sleep 3; rm -f "$TMP/llama/loading" ) &
  printf '# slow profile\n# load-seconds 20\nctx-size 2048\n' >"$p/slow.conf"
  out=$("$QS" start slow 2>&1); has "$out" "ready: slow"; }

t_qwen_server_stops_a_server_of_an_earlier_build() {     # after an upgrade LLAMA_DIR names the new build's folder
  qs_setup; mkdir -p "$TMP/old" "$HOME/.local/state/qwen-server"
  cp "$(type -P sleep)" "$TMP/old/llama-server"; "$TMP/old/llama-server" 60 & local old=$!
  echo "$old" >"$HOME/.local/state/qwen-server/pid"
  cp "$(type -P sleep)" "$TMP/old/other"; "$TMP/old/other" 60 & local other=$!
  has "$("$QS" stop 2>&1)" "stopped"
  for _ in $(seq 30); do kill -0 "$old" 2>/dev/null || break; sleep 0.2; done
  ! kill -0 "$old" 2>/dev/null
  echo "$other" >"$HOME/.local/state/qwen-server/pid"; "$QS" stop >/dev/null   # a recorded pid that is no llama-server
  kill -0 "$other"; kill "$other"; }
