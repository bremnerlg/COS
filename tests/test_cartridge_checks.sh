# shellcheck shell=bash
# Cartridge checkers: crun must fail on a nonzero program exit, and verify must propagate an assembly check failure.

t_crun_fails_a_program_that_returns_nonzero() {
  command -v gcc >/dev/null && command -v bwrap >/dev/null || { echo "skipped: gcc or bwrap is not installed"; return 0; }
  printf 'int main(void) { return 3; }\n' >"$TMP/nonzero.c"
  out=$("$ENCY_REPO/cartridges/bin/crun" "$TMP/nonzero.c" 2>&1) && { echo "crun succeeded for exit 3"; return 1; }
  has "$out" "FAIL: exit code 3"
  printf 'int main(void) { return 0; }\n' >"$TMP/zero.c"
  out=$("$ENCY_REPO/cartridges/bin/crun" "$TMP/zero.c" 2>&1)
  has "$out" "RAN: exit code 0"
}

t_verify_propagates_an_assembly_check_failure() {
  command -v gcc >/dev/null || { echo "skipped: gcc is not installed"; return 0; }
  printf '.text\n.globl foo\nfoo:\n  definitely_not_an_instruction %%eax\n' >"$TMP/bad.S"
  out=$("$ENCY_REPO/cartridges/bin/verify" --arch x86-64 "$TMP/bad.S" 2>&1) && { echo "verify succeeded on bad assembly"; return 1; }
  has "$out" "assembler errors"
  printf '.text\n.globl foo\nfoo:\n  xor %%eax, %%eax\n  ret\n' >"$TMP/good.S"
  out=$("$ENCY_REPO/cartridges/bin/verify" --arch x86-64 "$TMP/good.S" 2>&1)
  has "$out" "assembled only"
}
