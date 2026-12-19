#include <stdio.h>
#include <stdint.h>
uint32_t sum_u32(const uint32_t *a, uint32_t n);
int main(void)
{
    uint32_t a[] = {1, 2, 3, 0xFFFFFFFFu, 10};
    uint32_t r0 = sum_u32(a, 0), r3 = sum_u32(a, 3), r5 = sum_u32(a, 5);
    printf("%lu %lu %lu\n", (unsigned long)r0, (unsigned long)r3, (unsigned long)r5);
    return !(r0 == 0 && r3 == 6 && r5 == 15);
}
