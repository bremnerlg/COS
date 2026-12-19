#include <stdio.h>
#include <stdint.h>
uint64_t max_u64(const uint64_t *a, uint64_t n);
int main(void)
{
    uint64_t a[] = {5, 0xFFFFFFFFFFFFFFFFull, 7}, b[] = {3, 9, 2, 9, 1}, c[] = {42};
    uint64_t r1 = max_u64(a, 3), r2 = max_u64(b, 5), r3 = max_u64(c, 1), r4 = max_u64(b, 1);
    printf("%llu %llu %llu %llu\n", (unsigned long long)r1, (unsigned long long)r2, (unsigned long long)r3, (unsigned long long)r4);
    return !(r1 == 0xFFFFFFFFFFFFFFFFull && r2 == 9 && r3 == 42 && r4 == 3);
}
