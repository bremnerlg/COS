#!/usr/bin/env bash
# Runs tests/run.sh, the hardware report and a dry-run install (./install.sh --yes --dry-run) in a fresh container for each
# distro family the installer supports. Needs podman or docker; the repo is mounted read-only.
# PACKAGES=1 also installs every package list for real (base, voice, and the Vulkan packages for Intel and AMD), which
# proves each package name exists on that distro. Usage: [PACKAGES=1] tests/containers.sh [IMAGE...]
# Exit code = number of images that failed.
set -uo pipefail
R=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ce=$(command -v podman || command -v docker) || { echo "needs podman or docker"; exit 2; }
[ $# -gt 0 ] || set -- docker.io/library/debian:13 docker.io/library/ubuntu:24.04 registry.fedoraproject.org/fedora:43 \
  docker.io/rockylinux/rockylinux:9 docker.io/library/archlinux:latest registry.opensuse.org/opensuse/tumbleweed docker.io/library/alpine:3.22

# prep IMAGE: what a fresh image lacks to run the tests (the installer's own packages come from manifests/packages.tsv):
# a C++ compiler for the lookup cache tests, and git for the test that reads pi-agent/AGENTS.md's history from the
# mounted repo (owned by another user inside the container, hence safe.directory)
prep() {
  case "${1##*/}" in
    debian*|ubuntu*) echo "apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 procps curl ca-certificates xz-utils make g++ git libzim-dev libxapian-dev >/dev/null" ;;
    fedora*) echo "dnf install -y -q python3 procps-ng util-linux tar xz findutils diffutils make gawk gcc-c++ git libzim-devel xapian-core-devel >/dev/null" ;;
    rocky*) echo "dnf install -y -q epel-release dnf-plugins-core >/dev/null && dnf config-manager --set-enabled crb && dnf install -y -q python3 python3.12 procps-ng util-linux tar xz findutils diffutils make gawk gcc-c++ git xapian-core-devel >/dev/null" ;;
    arch*) echo "pacman -Sy --noconfirm --needed python procps-ng curl diffutils make gcc git libzim xapian-core >/dev/null" ;;
    opensuse*|tumbleweed*|leap*) echo "zypper -n -q install python3 procps curl tar xz gzip util-linux findutils diffutils make gawk gcc-c++ git libzim-devel libxapian-devel >/dev/null" ;;
    alpine*) echo "apk add -q bash python3 procps util-linux curl tar xz findutils coreutils grep sed diffutils make g++ git libzim-dev xapian-core-dev" ;;
  esac
}

failed=0
for img in "$@"; do
  out=$("$ce" run --rm -e TERM=dumb -e DEBIAN_FRONTEND=noninteractive -v "$R:/repo:ro" "$img" sh -c "$(prep "$img") && git config --global --add safe.directory /repo && cd /repo && bash tests/run.sh; t=\$?;
    ./install.sh check && ENCY_CONFIG=/tmp/a.env ./install.sh --yes --dry-run >/tmp/i.log 2>&1; i=\$?
    grep -E '^== |^\[dry-run\] sudo|llama.cpp|ERROR' /tmp/i.log | sed 's/^/  /'; p=0
    if [ '${PACKAGES:-0}' = 1 ]; then ENCY_REPO=/repo bash -c '. lib/core.sh; . lib/sys.sh; . lib/steps.sh; f=\$(os_family)
      pkg_prepare \$f; \$(pkg_cmd \$f) \$(pkg_list \$f) \$(pkg_list \$f voice-packages.tsv) \$(gpu_packages \$f intel) \$(gpu_packages \$f amd)' >/tmp/p.log 2>&1 || { p=1; tail -n 15 /tmp/p.log; }; fi
    echo \"tests=\$t install=\$i packages=\$p\"; [ \$t = 0 ] && [ \$i = 0 ] && [ \$p = 0 ]" 2>&1)
  rc=$?
  printf '=== %s: %s\n%s\n' "$img" "$([ $rc = 0 ] && echo ok || echo FAILED)" "$(printf '%s\n' "$out" | grep -vE '^  (WARNING|\+ |\[dry-run\] (mkdir|cp|rm|ln|curl|mv|tar|env|make))' | tail -n 40)"
  [ $rc = 0 ] || failed=$((failed + 1))
done
echo "images failed: $failed"; exit "$failed"
