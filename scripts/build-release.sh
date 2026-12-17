#!/usr/bin/env bash
# build-release.sh [VERSION]: build cos-<version>.tar.gz, cos-<version>.tar.xz, bootstrap.sh and SHA256SUMS in dist/
set -euo pipefail
R=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$R"
[ -f VERSION ] || { echo "build-release: VERSION is missing" >&2; exit 1; }
VERSION=${1:-$(tr -d '[:space:]' <VERSION)}
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "build-release: bad version '$VERSION'" >&2; exit 2; }
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "build-release: needs a git checkout" >&2; exit 1; }
if [ "${ALLOW_DIRTY:-0}" != 1 ] && [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "build-release: working tree has uncommitted changes; commit them first or set ALLOW_DIRTY=1" >&2
  exit 1
fi
bootstrap_version=$(sed -n 's/^DEFAULT_VERSION="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' bootstrap.sh | head -n1)
[ "$bootstrap_version" = "$VERSION" ] || {
  echo "build-release: bootstrap.sh DEFAULT_VERSION ($bootstrap_version) must equal VERSION ($VERSION)" >&2; exit 1; }
for f in install.sh bootstrap.sh README.md LICENSE VERSION; do
  [ -f "$f" ] || { echo "build-release: missing $f" >&2; exit 1; }
done
mkdir -p dist
rm -f "dist/cos-$VERSION.tar.gz" "dist/cos-$VERSION.tar.xz" dist/bootstrap.sh dist/SHA256SUMS
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive --format=tar --prefix="cos-$VERSION/" HEAD -- \
  README.md LICENSE VERSION install.sh bootstrap.sh bin lib manifests pi-agent cartridges templates docs >"$tmp/cos.tar"
gzip -9n -c "$tmp/cos.tar" >"dist/cos-$VERSION.tar.gz"
have_xz=0
if command -v xz >/dev/null 2>&1; then
  xz -9 -c "$tmp/cos.tar" >"dist/cos-$VERSION.tar.xz"
  have_xz=1
fi
cp bootstrap.sh dist/bootstrap.sh
(
  cd dist
  if [ "$have_xz" = 1 ]; then
    sha256sum "cos-$VERSION.tar.gz" "cos-$VERSION.tar.xz" bootstrap.sh >SHA256SUMS
  else
    sha256sum "cos-$VERSION.tar.gz" bootstrap.sh >SHA256SUMS
  fi
)
echo "built COS $VERSION:"
ls -lh dist
cat dist/SHA256SUMS
