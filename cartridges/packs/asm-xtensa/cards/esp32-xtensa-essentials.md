# ESP32 Xtensa (LX6) assembly essentials (verified with the ESP32 assembler and QEMU)

## Windowed ABI used by ESP-IDF (call8 / entry / retw)
ESP-IDF compiles everything with the windowed register ABI; hand-written functions called from C must follow it.
- First instruction: `entry a1, N` (a1 = stack pointer; N = frame size in bytes, 0..32760, multiple of 8;
  use at least 32; keep the stack 16-byte aligned). Return with `retw` or `retw.n`.
- After `entry`, the callee sees: a0 = return address (do not touch), a1 = stack pointer,
  arguments in a2, a3, a4, a5, a6, a7 (first six 32-bit words; 64-bit args take an aligned pair),
  return value in a2 (64-bit: a2/a3). All of a0..a15 are private to the function: no saving needed.
- When YOUR function calls another with `call8 func` (or `callx8 aN`), put the callee's arguments in
  a10, a11, a12, ... (they appear as a2, a3, ... in the callee) and read its result from a10.
- `call0`/`ret` (non-windowed ABI) is NOT what ESP-IDF code uses; do not mix ABIs.
- Source: Xtensa ISA RM (kb_page xtensa 324 for CALL8, ENTRY/RETW entries); isa xtensa entry.

## Immediate and offset ranges (Xtensa ISA Reference Manual, assembler-checked)
| instruction | range |
|---|---|
| ADDI at, as, imm | -128..127 (8-bit!) |
| ADDMI at, as, imm | -32768..32512, multiple of 256 |
| MOVI at, imm | -2048..2047 (larger constants: the assembler turns MOVI into L32R + literal) |
| L32I / S32I at, as, off | 0..1020, multiple of 4 |
| L32I.N / S32I.N | 0..60, multiple of 4 |
| L16UI / L16SI / S16I | 0..510, even |
| L8UI / S8I | 0..255 |
| SLLI | 1..31     SRAI 0..31     SRLI only 0..15 (use EXTUI or SSR+SRL for larger) |
| SEXT / CLAMPS ar, as, b | b = 7..22 |
| ENTRY as, N | 0..32760 |
RISC-V habits are wrong here: Xtensa ADDI is 8-bit, not 12-bit.

## Instructions the ESP32 core has (Xtensa options present)
- Multiply: MULL (32x32 low), MULSH / MULUH (high 32 bits signed/unsigned), MUL16S / MUL16U.
- Divide: QUOS, QUOU, REMS, REMU (32-bit Integer Divide Option).
- Bit tricks: NSAU (count leading zeros, 32 for zero), NSA, MIN, MAX, MINU, MAXU, SEXT, CLAMPS,
  EXTUI ar, at, shift, bits (extract unsigned bit field), SRC (funnel shift by SAR).
- Shift amount register SAR: SSL / SSR / SSAI / SSA8L set it; SLL / SRL / SRA / SRC use it.
- Zero-overhead loops: LOOP / LOOPNEZ / LOOPGTZ as, end_label (end label must be AFTER the body).
- Single-precision FPU: ADD.S, MUL.S, MADD.S, FLOAT.S, TRUNC.S, ... (registers f0..f15).
- MAC16 (MULA.DA.* etc.), atomic S32C1I with SCOMPARE1, MEMW (memory barrier before volatile I/O).
- Narrow 16-bit forms (.N) from the Code Density Option: ADD.N, ADDI.N, MOV.N, L32I.N, S32I.N, BEQZ.N, RETW.N.

## Verified example (passes on the emulated ESP32)
```asm
    .text
    .global dot_u32
    .type dot_u32, @function
    .align 4
dot_u32:                    # uint32_t dot_u32(const uint32_t *a /*a2*/, const uint32_t *b /*a3*/, uint32_t n /*a4*/)
    entry   a1, 32
    movi.n  a5, 0
    loopnez a4, .Lend       # zero-overhead loop, skipped when n == 0
    l32i.n  a6, a2, 0
    l32i.n  a7, a3, 0
    mull    a6, a6, a7
    add.n   a5, a5, a6
    addi.n  a2, a2, 4
    addi.n  a3, a3, 4
.Lend:
    mov.n   a2, a5          # result in a2
    retw.n
    .global min3_u32
    .type min3_u32, @function
    .align 4
min3_u32:                   # uint32_t min3_u32(uint32_t a, uint32_t b, uint32_t c)
    entry   a1, 32
    minu    a2, a2, a3
    minu    a2, a2, a4
    retw.n
```
Test any function with: verify path=func.S test=test.c (arch xtensa). Learn idioms with asm_explain arch=xtensa.

## Common mistakes
- Forgetting `entry` / using `ret` instead of `retw.n` in a function called from ESP-IDF C code: crashes.
- Using a0 as a scratch register (it holds the return address and window increment).
- Writing `.align 4` is required before a function that starts with `entry` (32-bit aligned target).
- Loads need aligned addresses: misaligned L32I raises a LoadStoreAlignment exception.
- Peripheral registers: put `memw` before volatile accesses when ordering matters.
