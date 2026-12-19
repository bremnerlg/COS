#include <stdio.h>
#include <stdint.h>
uint32_t strlen_u(const char *s);
int main(void)
{
    const char *t[] = {"", "a", "hello", "0123456789abcdefghij"}; uint32_t w[] = {0, 1, 5, 20};
    int f = 0;
    for (int i = 0; i < 4; i++) { uint32_t g = strlen_u(t[i]); if (g != w[i]) { printf("FAIL \"%s\" got %lu\n", t[i], (unsigned long)g); f++; } }
    printf("%d failures\n", f); return f != 0;
}
