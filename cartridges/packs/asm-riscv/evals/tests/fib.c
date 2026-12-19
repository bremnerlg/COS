#include <stdio.h>
#include <stdint.h>
uint32_t fib(uint32_t n);
int main(void)
{
    uint32_t n[] = {0, 1, 2, 10, 20, 47}, w[] = {0, 1, 1, 55, 6765, 2971215073u};
    int f = 0;
    for (int i = 0; i < 6; i++) { uint32_t g = fib(n[i]); if (g != w[i]) { printf("FAIL fib(%lu)=%lu\n", (unsigned long)n[i], (unsigned long)g); f++; } }
    printf("%d failures\n", f); return f != 0;
}
