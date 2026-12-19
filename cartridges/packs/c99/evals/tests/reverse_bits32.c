#include <stdio.h>
#include <stdint.h>
uint32_t reverse_bits32(uint32_t x);
int main(void)
{
    uint32_t in[] = {0u, 1u, 0x80000000u, 0x0000000Fu, 0x12345678u, 0xFFFFFFFFu}, w[] = {0u, 0x80000000u, 1u, 0xF0000000u, 0x1E6A2C48u, 0xFFFFFFFFu};
    int f = 0;
    for (int i = 0; i < 6; i++) { uint32_t g = reverse_bits32(in[i]); if (g != w[i]) { printf("FAIL 0x%08lx -> 0x%08lx\n", (unsigned long)in[i], (unsigned long)g); f++; } }
    printf("%d failures\n", f); return f != 0;
}
