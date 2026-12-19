    .text
    .global reverse_u8
    .type reverse_u8, @function
    .align 4
reverse_u8:
    entry a1, 32
    beqz a3, 2f
    add a4, a2, a3
    addi a4, a4, -1
1:  bgeu a2, a4, 2f
    l8ui a5, a2, 0
    l8ui a6, a4, 0
    s8i a6, a2, 0
    s8i a5, a4, 0
    addi a2, a2, 1
    addi a4, a4, -1
    j 1b
2:  retw.n
