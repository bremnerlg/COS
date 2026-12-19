# x86-64 Linux assembly essentials: System V ABI, syscalls, Intel vs AT&T (verified)

## System V AMD64 calling convention (ABI 0.99, kb_page "System V" 17-21)
- Integer/pointer arguments: rdi, rsi, rdx, rcx, r8, r9, then the stack. Floating point: xmm0-xmm7.
- Return: rax (and rdx for 128-bit values); floating point in xmm0 (and xmm1).
- Callee-saved (preserve them): rbx, rbp, r12, r13, r14, r15, rsp. Everything else is caller-saved
  (rax, rcx, rdx, rsi, rdi, r8-r11, xmm0-xmm15).
- Stack: rsp is 16-byte aligned at every `call` instruction, so at function entry rsp % 16 == 8.
  Before calling another function, adjust rsp so it is 16-byte aligned again (e.g. `sub rsp, 8` or a push).
- Red zone: the 128 bytes below rsp may be used by leaf functions without moving rsp (not in the kernel).
- Variadic calls (printf): al = number of vector registers used (0 if none).
- Writing a 32-bit register zero-extends into the 64-bit register (mov eax, 1 clears the top of rax);
  writing 8/16-bit registers does not.

## Linux system calls (from /usr/include/x86_64-linux-gnu/asm/unistd_64.h)
- 64-bit: number in rax, args in rdi, rsi, rdx, r10, r8, r9 (r10, not rcx!), `syscall`; result in rax
  (negative errno on error); syscall destroys rcx and r11.
- Numbers: read 0, write 1, open 2, close 3, mmap 9, getpid 39, exit 60, exit_group 231, openat 257.
- 32-bit `int 0x80` ABI (different numbers!): eax = number, args ebx, ecx, edx, esi, edi, ebp;
  write 4, exit 1, read 3, open 5, close 6. Never mix the two tables.

## Intel vs AT&T syntax (GNU as accepts both; gcc -S emits AT&T)
| | Intel (`.intel_syntax noprefix`) | AT&T (default) |
|---|---|---|
| operand order | dest, src: `add rax, rbx` | src, dest: `addq %rbx, %rax` |
| registers / immediates | `rax`, `5` | `%rax`, `$5` |
| memory | `[rbx + rcx*4 + 8]` | `8(%rbx,%rcx,4)` |
| size | `DWORD PTR [rdi]` | suffix b/w/l/q: `movl (%rdi), %eax` |
| sign/zero extend | `movsx`, `movsxd`, `movzx` | `movsbl`, `movslq`, `movzbl`, ... |
| sign-extend rax | `cdqe`, `cqo` | `cltq`, `cqto` |
NASM syntax is Intel-like but uses `section .text`, `global f`, `[rel label]`; asm-run detects it (needs nasm).

## Flags you must get right (Intel SDM: isa x86 <mnemonic>)
- INC/DEC do not change CF; ADD/SUB/CMP set CF, ZF, SF, OF, AF, PF. LEA and MOV change no flags.
- Unsigned compares use CF (jb/jae/ja/jbe, setb, cmova); signed compares use SF/OF (jl/jge/jg/jle, cmovl).
- One-operand MUL/IMUL r/m64: RDX:RAX = RAX * operand. DIV/IDIV r/m64: divides RDX:RAX (set rdx first:
  `xor edx, edx` for unsigned, `cqo` for signed); quotient in RAX, remainder in RDX; #DE on zero/overflow.
- TEST a, b = AND without storing; use `test rdi, rdi` + `jz` to check for zero.

## Verified example (same function in both syntaxes; both pass)
```asm
    .intel_syntax noprefix
    .text
    .globl dot_i32
dot_i32:                    # int64_t dot_i32(const int32_t *a, const int32_t *b, uint64_t n)
    xor     eax, eax
    test    rdx, rdx
    jz      2f
1:  movsxd  rcx, DWORD PTR [rdi]
    movsxd  r8, DWORD PTR [rsi]
    imul    rcx, r8
    add     rax, rcx
    add     rdi, 4
    add     rsi, 4
    dec     rdx
    jnz     1b
2:  ret
```
```asm
    .text
    .globl dot_i32
dot_i32:
    xorl    %eax, %eax
    testq   %rdx, %rdx
    jz      2f
1:  movslq  (%rdi), %rcx
    movslq  (%rsi), %r8
    imulq   %r8, %rcx
    addq    %rcx, %rax
    addq    $4, %rdi
    addq    $4, %rsi
    decq    %rdx
    jnz     1b
2:  ret
```
Standalone program (no libc): define `_start`, use write (rax=1) then exit (rax=60, status in edi); test with verify.

## Common mistakes
- Using rcx for the 4th syscall argument (it is r10), or 32-bit syscall numbers with `syscall`.
- Calling a function with a misaligned stack (crashes inside libc on movaps).
- Clobbering rbx/rbp/r12-r15 without saving them. Forgetting `xor edx, edx` / `cqo` before DIV/IDIV.
- In AT&T, `mov $label, %rax` loads the address, `mov label, %rax` loads memory: prefer `lea label(%rip), %rax`.
