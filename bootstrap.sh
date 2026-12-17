#!/usr/bin/env bash
# bootstrap.sh: download a COS release tarball, verify its checksum, extract it and run its install.sh.
# Usage: curl -fsSL https://github.com/bremnerlg/COS/releases/latest/download/bootstrap.sh | bash
#        bash bootstrap.sh [install.sh options]
# Environment: COS_VERSION (release version to fetch), COS_REPO (default bremnerlg/COS),
#              COS_TARBALL (local tarball; skips the download and checksum check).
set -euo pipefail
DEFAULT_VERSION="0.1.0"
REPO=${COS_REPO:-bremnerlg/COS}
VERSION=${COS_VERSION:-$DEFAULT_VERSION}
TARBALL=${COS_TARBALL:-}
TMP=""
cleanup() { [ -z "$TMP" ] || rm -rf "$TMP"; }
trap cleanup EXIT
have() { command -v "$1" >/dev/null 2>&1; }
sha_of() { if have sha256sum; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }
download() {
  local url=$1 dest=$2
  if have curl; then curl -fsSL --retry 3 -o "$dest" "$url"
  elif have wget; then wget -qO "$dest" "$url"
  else echo "bootstrap: needs curl or wget" >&2; exit 1
  fi
}
TMP=$(mktemp -d "${TMPDIR:-/tmp}/cos-install.XXXXXX")
archive="$TMP/cos-$VERSION.tar.gz"
if [ -n "$TARBALL" ]; then
  [ -f "$TARBALL" ] || { echo "bootstrap: no such tarball: $TARBALL" >&2; exit 1; }
  cp "$TARBALL" "$archive"
else
  base="https://github.com/$REPO/releases/download/v$VERSION"
  download "$base/cos-$VERSION.tar.gz" "$archive"
  download "$base/SHA256SUMS" "$TMP/SHA256SUMS"
  expected=$(awk -v f="cos-$VERSION.tar.gz" '$2 == f || $2 == ("*" f) { print $1; exit }' "$TMP/SHA256SUMS")
  [ -n "$expected" ] || { echo "bootstrap: no checksum for cos-$VERSION.tar.gz in SHA256SUMS" >&2; exit 1; }
  actual=$(sha_of "$archive")
  [ "$actual" = "$expected" ] || { echo "bootstrap: checksum mismatch for cos-$VERSION.tar.gz" >&2; exit 1; }
fi
mkdir -p "$TMP/src"
tar -xzf "$archive" -C "$TMP/src"
dir=$(find "$TMP/src" -maxdepth 1 -mindepth 1 -type d | head -n1)
[ -n "$dir" ] && [ -f "$dir/install.sh" ] || { echo "bootstrap: tarball has no install.sh" >&2; exit 1; }
if [ ! -t 0 ] && (: </dev/tty) 2>/dev/null; then
  bash "$dir/install.sh" "$@" </dev/tty
else
  bash "$dir/install.sh" "$@"
fi
