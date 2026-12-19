    .text
    .global fib
    .type fib, @function
    .align 4
fib:
    entry a1, 32
    movi a3, 0
    movi a4, 1
    beqz a2, 2f
1:  add a5, a3, a4
    mov a3, a4
    mov a4, a5
    addi a2, a2, -1
    bnez a2, 1b
2:  mov a2, a3
    retw.n
