# shellcheck shell=bash
# fetch: resumable downloads with checksum, local seed directory, Kiwix "latest dump" lookup.

sha256_of() { if have sha256sum; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }

# sha_ok FILE SHA: true if SHA is empty/"-" (unknown) or matches
sha_ok() { [ -z "$2" ] || [ "$2" = - ] || [ "$(sha256_of "$1")" = "$2" ]; }

# kiwix_sha URL: the sha256 Kiwix publishes next to an archive (URL.sha256); empty when there is none
kiwix_sha() { { curl -fsL --max-time 60 "$1.sha256" 2>/dev/null || wget -qO- "$1.sha256" 2>/dev/null; } | awk 'NR == 1 && $1 ~ /^[0-9a-f]{64}$/ { print $1 }'; }

# url_ok URL: the server answers 200 to a HEAD request (follows redirects)
url_ok() {
  if have curl; then curl -fsIL --http1.1 --max-time 30 "$1" >/dev/null 2>&1
  else wget -q --spider --timeout=30 "$1" >/dev/null 2>&1; fi
}

# fetch URL DEST [SHA]: resume-capable download to DEST, verified; a seed copy in $ENCY_SEED_DIR wins
fetch() {
  local url=$1 dest=$2 sha=${3:-} name seed
  name=$(basename "$dest")
  if [ -f "$dest" ] && sha_ok "$dest" "$sha"; then log "ok (present): $name"; return 0; fi
  seed="${ENCY_SEED_DIR:-}/$name"
  if [ -n "${ENCY_SEED_DIR:-}" ] && [ -f "$seed" ]; then
    run mkdir -p "$(dirname "$dest")" || return 1
    run cp "$seed" "$dest" || return 1
  else
    [ -n "$url" ] && [ "$url" != - ] || die "no download source for $name (put it in a seed dir: --seed DIR)"
    run mkdir -p "$(dirname "$dest")" || return 1
    if have curl; then retry 5 run curl -fL --http1.1 -C - --retry 3 -o "$dest.part" "$url" || die "download failed: $url"
    else retry 5 run wget -c -O "$dest.part" "$url" || die "download failed: $url"; fi
    run mv "$dest.part" "$dest" || return 1
  fi
  [ "$ENCY_DRY_RUN" = 1 ] && return 0
  if ! sha_ok "$dest" "$sha"; then
    mv "$dest" "$dest.bad" || true
    die "checksum mismatch for $name (kept as $name.bad)"
  fi
  return 0
}

# kiwix_latest DIR_URL PREFIX: newest "PREFIX_YYYY-MM.zim" in a download.kiwix.org listing (stdin = HTML if no URL)
kiwix_latest() {
  local html
  if [ "$1" = - ]; then html=$(cat); else html=$(curl -fsL --max-time 60 "$1" 2>/dev/null || wget -qO- "$1" 2>/dev/null); fi
  printf '%s\n' "$html" | grep -oE "\"$2_[0-9]{4}-[0-9]{2}\.zim\"" | tr -d '"' | sort -u | tail -n1
}
