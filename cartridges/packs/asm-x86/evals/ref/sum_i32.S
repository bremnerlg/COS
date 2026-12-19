    .intel_syntax noprefix
    .text
    .globl sum_i32
sum_i32:
    xor eax, eax
    test rsi, rsi
    je 2f
1:  movsxd rdx, DWORD PTR [rdi]
    add rax, rdx
    add rdi, 4
    dec rsi
    jne 1b
2:  ret
