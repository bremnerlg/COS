#include <stdio.h>
#include <stdint.h>
#include <string.h>
void reverse_u8(uint8_t *a, uint32_t n);
int main(void)
{
    uint8_t a[] = {1, 2, 3, 4, 5}, b[] = {9, 8, 7, 6}, c[] = {42}, e[1] = {7};
    reverse_u8(a, 5); reverse_u8(b, 4); reverse_u8(c, 1); reverse_u8(e, 0);
    int ok = memcmp(a, (uint8_t[]){5, 4, 3, 2, 1}, 5) == 0 && memcmp(b, (uint8_t[]){6, 7, 8, 9}, 4) == 0 && c[0] == 42 && e[0] == 7;
    printf("a=%u%u%u%u%u b=%u%u%u%u\n", a[0], a[1], a[2], a[3], a[4], b[0], b[1], b[2], b[3]);
    return ok ? 0 : 1;
}
