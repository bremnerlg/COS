[Notes for RISC-V assembly, RV32 (ESP32-C3 = RV32IMC) and RV64]
Procedure (do these in order):
1. Write the function in plain C in ref.c and call asm_explain (arch "rv32" or "rv64") with it: gcc's output
   is correct. Start func.S from it.
2. Instruction semantics, encodings, pseudo-instructions: isa arch=riscv mnemonic=<name>. ABI and ranges:
   kb_search.
3. Write test.c whose main() calls the function on several inputs and returns 0 only if all are right.
   Run verify path=func.S test=test.c arch=rv32 (or rv64); fix until PASS.
Register discipline (common bugs): a0..a7 hold the ARGUMENTS on entry: do not overwrite an argument (e.g.
`li a0, 0`) while you still need it; keep sums and counters in t0..t6; advance pointers yourself
(`addi a0, a0, 4` for int32 arrays); put the result in a0 only at the end.
Key facts: return address in ra: save it on the stack (sp 16-byte aligned) before any call; callee-saved
s0-s11; I-type immediates -2048..2047; `li` with a 32-bit constant = lui + addi; DIV by zero does not trap.
Answer: the code, what was verified, sources; end with "ANSWER: ..." when asked.
