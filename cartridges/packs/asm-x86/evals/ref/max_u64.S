    .text
    .globl max_u64
max_u64:
    movq (%rdi), %rax
1:  decq %rsi
    je 2f
    addq $8, %rdi
    movq (%rdi), %rdx
    cmpq %rax, %rdx
    cmova %rdx, %rax
    jmp 1b
2:  ret
