# shellcheck shell=bash
# core: logging, dry-run aware command runner, small helpers. Sourced by install.sh and the tests.
ENCY_DRY_RUN=${ENCY_DRY_RUN:-0}
ENCY_LOG=${ENCY_LOG:-/dev/null}

log()  { printf '%s\n' "$*" >&2; printf '%s %s\n' "$(date +%H:%M:%S)" "$*" >>"$ENCY_LOG" 2>/dev/null || true; }
warn() { log "WARNING: $*"; }
# ticked LIST WORD: WORD is one of the space-separated words in LIST (a checklist answer)
ticked() { case " $1 " in *" $2 "*) return 0 ;; esac; return 1; }
die()  { log "ERROR: $*"; exit 1; }

# run CMD...: execute, or only print it in dry-run mode
run() {
  if [ "$ENCY_DRY_RUN" = 1 ]; then log "[dry-run] $*"; return 0; fi
  log "+ $*"; "$@"
}

have() { command -v "$1" >/dev/null 2>&1; }

# need CMD...: fail with the missing names
need() {
  local c missing=()
  for c in "$@"; do have "$c" || missing+=("$c"); done
  [ ${#missing[@]} -eq 0 ] || die "missing required commands: ${missing[*]}"
}

# ver_ge A B: true if version A >= B (dotted numbers)
ver_ge() {
  [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -n1)" = "$2" ]
}

# retry N CMD...: run up to N times with a growing pause
retry() {
  local _tries=$1 _i=1; shift
  while :; do
    "$@" && return 0
    [ "$_i" -ge "$_tries" ] && return 1
    sleep "$((_i * ${ENCY_RETRY_SLEEP:-2}))"; _i=$((_i + 1))
  done
}

# human MIB: "2.6 GB" style size
human() { awk -v m="$1" 'BEGIN { if (m >= 1024) printf "%.1f GB", m / 1024; else printf "%d MB", m }'; }

# kv_get FILE KEY / kv_set FILE KEY VALUE: flat KEY=VALUE state and config files
kv_get() { [ -f "$1" ] && sed -n "s/^$2=//p" "$1" | tail -n1; return 0; }
# kv_has FILE KEY: the key is set in the file (even to an empty value)
kv_has() { [ -f "$1" ] && grep -q "^$2=" "$1"; }
kv_set() {
  local f=$1 k=$2 v=$3 tmp
  mkdir -p "$(dirname "$f")"; touch "$f"; tmp="$f.tmp.$$"
  grep -v "^$k=" "$f" >"$tmp" || true
  printf '%s=%s\n' "$k" "$v" >>"$tmp"; mv "$tmp" "$f"
}
