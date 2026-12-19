[Notes for x86-64 assembly, Linux / System V ABI]
Procedure (do these in order):
1. Functions: write the function in plain C in ref.c and call asm_explain (arch "x86-64-intel" for Intel,
   "x86-64" for AT&T) with it: gcc's output is correct. Start func.S from it (Intel files begin with
   `.intel_syntax noprefix`; do not mix AT&T operands into an Intel file).
2. Instructions, flags, encodings: isa arch=x86 mnemonic=<name>. ABI, syscalls: kb_search.
3. Write test.c whose main() calls the function on several inputs (including edge cases) and returns 0 only
   if all are right. Run verify path=func.S test=test.c; fix until PASS. Programs: verify path=prog.S.
Standalone Linux program (no libc) skeleton, Intel syntax, 64-bit syscall registers ONLY:
    .intel_syntax noprefix
    .globl _start
    .text
_start: mov eax, 1          # write(fd = rdi, buf = rsi, len = rdx)
        mov edi, 1
        lea rsi, [rip + msg]
        mov edx, MSGLEN
        syscall
        mov eax, 60         # exit(status = rdi)
        mov edi, STATUS
        syscall
    .section .rodata
msg: .ascii "...\n"         # MSGLEN = number of bytes, including the newline
Never use rbx/ecx/ebx syscall arguments (that is the 32-bit int 0x80 ABI).
Key facts: function args rdi, rsi, rdx, rcx, r8, r9; return rax; callee-saved rbx, rbp, r12-r15; rsp 16-byte
aligned at calls; syscall args rdi, rsi, rdx, r10, r8, r9; INC/DEC keep CF.
Answer: the code, what was verified, sources; end with "ANSWER: ..." when asked.
