    .text
    .globl dot3
dot3:
    lw t0, 0(a0)
    lw t1, 0(a1)
    mul t2, t0, t1
    lw t0, 4(a0)
    lw t1, 4(a1)
    mul t0, t0, t1
    add t2, t2, t0
    lw t0, 8(a0)
    lw t1, 8(a1)
    mul t0, t0, t1
    add a0, t2, t0
    ret
