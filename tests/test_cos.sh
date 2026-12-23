# shellcheck shell=bash
# cos with a stub qwen-server (quick, slow or failing) and a stub Pi that prints what it was given.

COS="$ENCY_REPO/bin/cos"

# cos_setup SECONDS EXIT: a qwen-server that takes SECONDS and exits with EXIT, and a Pi that echoes its arguments
cos_setup() {
  mkdir -p "$HOME/.local/bin"
  printf '#!/usr/bin/env bash\nsleep %s\necho "ready: core"\n[ %s = 0 ] || echo "not starting core: no memory"\nexit %s\n' \
    "$1" "$2" "$2" >"$HOME/.local/bin/qwen-server"
  printf '#!/usr/bin/env bash\necho "pi $*"\n' >"$TMP/pi"
  chmod +x "$HOME/.local/bin/qwen-server" "$TMP/pi"
  export COS_PI="$TMP/pi"
}

t_cos_says_a_model_is_loading_only_when_it_takes_a_while() {
  cos_setup 0 0
  out=$("$COS" -p hello 2>"$TMP/err"); eq "$out" "pi -p hello"; eq "$(cat "$TMP/err")" ""
  cos_setup 4 0
  out=$("$COS" -p hello 2>"$TMP/err"); eq "$out" "pi -p hello"; has "$(cat "$TMP/err")" "cos: loading the model"
}

t_cos_stops_with_the_servers_reason_when_it_cannot_start() {
  cos_setup 0 3
  if out=$("$COS" -p hello 2>&1); then echo "cos must fail when the server does not start"; return 1; fi
  has "$out" "not starting core: no memory"; fails grep -q "^pi " <<<"$out"
}
