#include <stdio.h>
#include <stdint.h>
int32_t dot3(const int32_t *a, const int32_t *b);
int main(void)
{
    int32_t a[] = {1, 2, 3}, b[] = {4, -5, 6}, c[] = {-7, 0, 100000}, d[] = {3, 9, 20000};
    int32_t r1 = dot3(a, b), r2 = dot3(c, d), r3 = dot3(a, a);
    printf("%ld %ld %ld\n", (long)r1, (long)r2, (long)r3);
    return !(r1 == 12 && r2 == 1999999979 && r3 == 14);
}
