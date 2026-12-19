[Notes for Xtensa assembly, ESP32 (LX6), windowed ABI used by ESP-IDF]
Procedure (do these in order):
1. Write the function in plain C in ref.c. Call asm_explain arch=xtensa with that C code: gcc's output is
   correct ESP32 assembly. Start func.S from it (keep `.align 4`, `entry sp, 32` / `entry a1, 32`, `retw.n`).
2. Instruction details, ranges, ESP32 support: isa arch=xtensa mnemonic=<name>. ABI: kb_search.
3. Write test.c whose main() calls the function on several inputs (including 0 and edge cases) and returns 0
   only if all are right. Run verify path=func.S test=test.c arch=xtensa (emulated ESP32); fix until PASS.
Xtensa syntax is NOT ARM or RISC-V: immediates have no '#'; there is no `mov aN, #imm` (use `movi aN, imm`),
no `ldr/str` (use l32i/s32i, l8ui/s8i), no plain `ret` in ESP-IDF code (use `retw.n`), no `cmp` (branches
compare directly: beq/bne/blt/bltu/bge/bgeu as, at, label; beqz/bnez as, label).
ABI: arguments arrive in a2..a7, the result goes in a2; never use a0 (return address) or a1 (stack pointer)
as scratch; free scratch registers: a3..a15 after you have read the arguments. To call another function
with call8: arguments in a10.., result in a10. ADDI is only -128..127, MOVI -2048..2047, SRLI only 0..15.
ESP32 has MULL, QUOS/QUOU/REMS/REMU, NSAU, MIN/MAX/MINU/MAXU, LOOP/LOOPNEZ, single-precision FPU.
Answer: the code, what was verified, sources; end with "ANSWER: ..." when asked.
