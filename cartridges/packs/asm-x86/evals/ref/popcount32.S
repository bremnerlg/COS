    .intel_syntax noprefix
    .text
    .globl popcount32
popcount32:
    xor eax, eax
1:  test edi, edi
    jz 2f
    lea ecx, [rdi - 1]
    and edi, ecx
    inc eax
    jmp 1b
2:  ret
