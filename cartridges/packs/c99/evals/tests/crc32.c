#include <stdio.h>
#include <stdint.h>
#include <stddef.h>
uint32_t crc32_update(uint32_t crc, const uint8_t *data, size_t len);
int main(void)
{
    const uint8_t a[] = "123456789", b[] = "The quick brown fox jumps over the lazy dog";
    uint32_t c1 = crc32_update(0xFFFFFFFFu, a, 9) ^ 0xFFFFFFFFu;
    uint32_t c2 = crc32_update(0xFFFFFFFFu, b, sizeof b - 1) ^ 0xFFFFFFFFu;
    uint32_t c3 = crc32_update(crc32_update(0xFFFFFFFFu, a, 4), a + 4, 5) ^ 0xFFFFFFFFu;   /* incremental */
    uint32_t c4 = crc32_update(0xFFFFFFFFu, a, 0) ^ 0xFFFFFFFFu;
    printf("%08lx %08lx %08lx %08lx\n", (unsigned long)c1, (unsigned long)c2, (unsigned long)c3, (unsigned long)c4);
    return !(c1 == 0xCBF43926u && c2 == 0x414FA339u && c3 == 0xCBF43926u && c4 == 0u);
}
