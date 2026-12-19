    .intel_syntax noprefix
    .globl _start
    .text
_start:
    mov eax, 1
    mov edi, 1
    lea rsi, [rip + msg]
    mov edx, 3
    syscall
    mov eax, 60
    mov edi, 3
    syscall
    .section .rodata
msg: .ascii "Hi\n"
