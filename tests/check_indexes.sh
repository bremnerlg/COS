#!/usr/bin/env bash
# check_indexes.sh: every prebuilt lookup index manifests/indexes.tsv lists can be downloaded from INDEX_URL
# (versions.env), at the size the manifest records. The release job runs it, so a release never sends the installer
# to a missing asset; run it after uploading a new set (docs/INSTALL.md, "Prebuilt lookup indexes").
# Exit code = the number of assets missing or of the wrong size.
set -uo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
. "$repo/manifests/versions.env"
n=0; bad=0
while IFS=$'\t' read -r key _ _ asset _ bytes; do
  n=$((n + 1))
  # the size of the last answer after the redirects (a release asset is served from GitHub's object storage)
  got=$(curl -fsIL --max-time 60 "$INDEX_URL/$asset" 2>/dev/null | awk 'tolower($1) == "content-length:" { n = $2 } END { print n + 0 }')
  if [ "$got" != "$bytes" ]; then echo "$key: $asset from $INDEX_URL: $got bytes, the manifest says $bytes"; bad=$((bad + 1)); fi
done < <(grep -v '^#' "$repo/manifests/indexes.tsv")
echo "prebuilt lookup indexes: $n listed, $bad missing or of the wrong size"
exit "$bad"
