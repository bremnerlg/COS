    .intel_syntax noprefix
    .text
    .globl my_strlen
my_strlen:
    mov rax, rdi
1:  cmp BYTE PTR [rax], 0
    je 2f
    inc rax
    jmp 1b
2:  sub rax, rdi
    ret
