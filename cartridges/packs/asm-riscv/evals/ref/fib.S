    .text
    .globl fib
fib:
    li t0, 0
    li t1, 1
1:  beqz a0, 2f
    add t2, t0, t1
    mv t0, t1
    mv t1, t2
    addi a0, a0, -1
    j 1b
2:  mv a0, t0
    ret
