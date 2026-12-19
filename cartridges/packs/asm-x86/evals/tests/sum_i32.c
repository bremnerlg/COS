#include <stdio.h>
#include <stdint.h>
int64_t sum_i32(const int32_t *a, uint64_t n);
int main(void)
{
    int32_t a[] = {1, -2, 3, 2147483647, 2147483647, -2147483647 - 1, 10};
    int64_t w[] = {0, 1, -1, 2, 2147483649LL, 4294967296LL, 2147483648LL, 2147483658LL};
    int f = 0;
    for (unsigned n = 0; n <= 7; n++) { int64_t g = sum_i32(a, n); if (g != w[n]) { printf("FAIL n=%u got %lld want %lld\n", n, (long long)g, (long long)w[n]); f++; } }
    printf("%d failures\n", f); return f != 0;
}
