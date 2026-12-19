#include <stdio.h>
#include <stdint.h>
uint32_t popcount32(uint32_t x);
int main(void)
{
    uint32_t in[] = {0u, 1u, 0xFFu, 0x80000001u, 0xFFFFFFFFu, 0x12345678u}, w[] = {0, 1, 8, 2, 32, 13};
    int f = 0;
    for (int i = 0; i < 6; i++) { uint32_t g = popcount32(in[i]); if (g != w[i]) { printf("FAIL popcount(0x%08lx)=%lu\n", (unsigned long)in[i], (unsigned long)g); f++; } }
    printf("%d failures\n", f); return f != 0;
}
