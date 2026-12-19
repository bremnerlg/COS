# RISC-V assembly essentials: RV32 (ESP32-C3) and RV64 (verified with the toolchain and QEMU)

## Registers and calling convention (RISC-V psABI)
| reg | ABI name | role | saved by |
|---|---|---|---|
| x0 | zero | always 0 | - |
| x1 | ra | return address | caller |
| x2 | sp | stack pointer, 16-byte aligned | callee |
| x3 / x4 | gp / tp | global / thread pointer: do not use | - |
| x5-x7, x28-x31 | t0-t2, t3-t6 | temporaries | caller |
| x8 | s0 / fp | frame pointer or saved | callee |
| x9, x18-x27 | s1, s2-s11 | saved registers | callee |
| x10-x11 | a0-a1 | arguments 1-2 and return value(s) | caller |
| x12-x17 | a2-a7 | arguments 3-8 | caller |
- Integer/pointer args go in a0..a7, results in a0 (and a1 for 2xXLEN values). On RV32 a 64-bit argument takes
  an even/odd register pair. Extra arguments go on the stack.
- A function that calls another must save ra (and any s-registers it uses) on the stack first.
- ESP32-C3 = RV32IMC + Zicsr + Zifencei: no floating point, no B (bitmanip) extension; compressed instructions on.

## Immediates and ranges
- I-type immediates (ADDI, ANDI, ORI, XORI, SLTI, loads, JALR): 12-bit signed, -2048..2047.
- LUI / AUIPC: 20-bit upper immediate (value << 12). Constants beyond 12 bits: `li` expands to LUI + ADDI.
- Branches (BEQ, BNE, BLT, BGE, BLTU, BGEU): +-4 KiB; JAL: +-1 MiB; use `call` / `tail` for far targets.
- Shifts: SLLI/SRLI/SRAI 0..31 on RV32, 0..63 on RV64 (RV64 also has SLLIW/SRLIW/SRAIW for 32-bit values).
- RV64: `*W` instructions (ADDW, ADDIW, SUBW, MULW, ...) compute on the low 32 bits and SIGN-EXTEND the result to
  64 bits; LW sign-extends, LWU zero-extends; LD/SD move 64 bits.

## Pseudo-instructions (assembler expands them)
| pseudo | real instruction(s) |
|---|---|
| nop | addi x0, x0, 0 |
| li rd, imm | addi (small) or lui + addi (32-bit), longer sequences on RV64 |
| la rd, sym | auipc + addi |
| mv rd, rs | addi rd, rs, 0 |
| not rd, rs | xori rd, rs, -1 |
| neg rd, rs | sub rd, x0, rs |
| seqz / snez rd, rs | sltiu rd, rs, 1 / sltu rd, x0, rs |
| beqz / bnez rs, L | beq / bne rs, x0, L |
| bgt / ble rs, rt, L | blt / bge with operands swapped |
| j L | jal x0, L |
| jr rs / ret | jalr x0, 0(rs) / jalr x0, 0(ra) |
| call f / tail f | auipc + jalr (ra) / auipc + jalr (x0) |

## M extension: multiply and divide
- MUL: low XLEN bits. MULH / MULHU / MULHSU: upper XLEN bits of signed x signed / unsigned x unsigned /
  signed rs1 x unsigned rs2 (RISC-V ISA manual PDF p.84).
- DIV / DIVU / REM / REMU never trap: division by zero gives quotient = all bits set (-1) and remainder = dividend;
  signed overflow (most negative / -1) gives quotient = dividend, remainder = 0 (manual PDF p.85).

## Verified example (passes on the emulated ESP32-C3)
```asm
    .text
    .globl sum_sq
    .type sum_sq, @function
sum_sq:                     # int32_t sum_sq(const int32_t *a /*a0*/, uint32_t n /*a1*/)
    li      t0, 0
1:  beqz    a1, 2f
    lw      t1, 0(a0)
    mul     t1, t1, t1
    add     t0, t0, t1
    addi    a0, a0, 4
    addi    a1, a1, -1
    j       1b
2:  mv      a0, t0          # result in a0
    ret
    .globl twice_helper
    .type twice_helper, @function
twice_helper:               # int32_t twice_helper(int32_t x) { return helper(helper(x)); }
    addi    sp, sp, -16     # keep sp 16-byte aligned
    sw      ra, 12(sp)      # call overwrites ra: save it
    call    helper
    call    helper
    lw      ra, 12(sp)
    addi    sp, sp, 16
    ret
```
Run it with verify (arch rv32 or rv64, plus a test .c). See what gcc does with asm_explain arch=rv32.

## Common mistakes
- Forgetting to save ra before `call` (the function then returns into itself forever).
- Misaligned sp (must stay a multiple of 16) or restoring registers in the wrong order.
- Expecting DIV by zero to trap. Using `lw` where `lwu` is needed on RV64 (sign extension).
- Writing `addi` with an immediate outside -2048..2047 (use `li` into a register first).
