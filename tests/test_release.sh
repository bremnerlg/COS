# release packaging: version metadata, bootstrap installer and tarball layout

t_version_and_bootstrap_match() {
  local v; v=$(tr -d '[:space:]' <"$ENCY_REPO/VERSION")
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  has "$(sed -n 's/^DEFAULT_VERSION="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$ENCY_REPO/bootstrap.sh")" "$v"
  has "$(main --version)" "COS $v"
  bash -n "$ENCY_REPO/bootstrap.sh"; bash -n "$ENCY_REPO/scripts/build-release.sh"
}

t_bootstrap_runs_tarball_installer_with_options() {
  local w="$TMP/pkg" out
  mkdir -p "$w/cos-test"
  printf '#!/usr/bin/env bash\nprintf "install %%s\\n" "$*"\n' >"$w/cos-test/install.sh"; chmod +x "$w/cos-test/install.sh"
  tar -czf "$TMP/cos-test.tar.gz" -C "$w" cos-test
  out=$(COS_VERSION=test COS_TARBALL="$TMP/cos-test.tar.gz" bash "$ENCY_REPO/bootstrap.sh" --yes --dry-run 2>&1)
  has "$out" "install --yes --dry-run"
}
