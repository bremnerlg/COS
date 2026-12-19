#include <stdio.h>
#include <stdint.h>
int16_t sat_add16(int16_t a, int16_t b);
int main(void)
{
    struct { int16_t a, b, w; } t[] = { {1, 2, 3}, {32767, 1, 32767}, {-32768, -1, -32768}, {30000, 30000, 32767},
        {-30000, -30000, -32768}, {32767, -32768, -1}, {-5, 5, 0}, {100, -200, -100} };
    int f = 0;
    for (unsigned i = 0; i < 8; i++) { int16_t g = sat_add16(t[i].a, t[i].b); if (g != t[i].w) { printf("FAIL %d+%d=%d\n", t[i].a, t[i].b, g); f++; } }
    printf("%d failures\n", f); return f != 0;
}
