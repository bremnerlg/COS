    .text
    .global clz32
    .type clz32, @function
    .align 4
clz32:
    entry a1, 32
    nsau a2, a2
    retw.n
