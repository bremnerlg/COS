#include <stdio.h>
#include <stdint.h>
uint64_t my_strlen(const char *s);
int main(void)
{
    const char *t[] = {"", "a", "hello", "0123456789abcdef0123456789abcdef!"}; uint64_t w[] = {0, 1, 5, 33};
    int f = 0;
    for (int i = 0; i < 4; i++) { uint64_t g = my_strlen(t[i]); if (g != w[i]) { printf("FAIL \"%s\" got %llu\n", t[i], (unsigned long long)g); f++; } }
    printf("%d failures\n", f); return f != 0;
}
