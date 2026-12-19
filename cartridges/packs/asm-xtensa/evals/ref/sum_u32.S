    .text
    .global sum_u32
    .type sum_u32, @function
    .align 4
sum_u32:
    entry a1, 32
    movi a4, 0
    beqz a3, 2f
1:  l32i a5, a2, 0
    add a4, a4, a5
    addi a2, a2, 4
    addi a3, a3, -1
    bnez a3, 1b
2:  mov a2, a4
    retw.n
