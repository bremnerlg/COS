#include <stdio.h>
#include <stdint.h>
uint32_t clz32(uint32_t x);
int main(void)
{
    uint32_t x[] = {0, 1, 0x80000000u, 0x00010000u, 0xFFFFFFFFu, 0x0000FFFFu}, w[] = {32, 31, 0, 15, 0, 16};
    int f = 0;
    for (int i = 0; i < 6; i++) { uint32_t g = clz32(x[i]); if (g != w[i]) { printf("FAIL clz(0x%08lx)=%lu\n", (unsigned long)x[i], (unsigned long)g); f++; } }
    printf("%d failures\n", f); return f != 0;
}
