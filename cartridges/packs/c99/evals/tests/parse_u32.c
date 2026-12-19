#include <stdio.h>
#include <stdint.h>
#include <stdbool.h>
bool parse_u32(const char *s, uint32_t *out);
int main(void)
{
    struct { const char *s; bool ok; uint32_t v; } t[] = {
        {"0", true, 0}, {"7", true, 7}, {"007", true, 7}, {"4294967295", true, 4294967295u},
        {"4294967296", false, 0}, {"99999999999", false, 0}, {"", false, 0}, {"12a", false, 0},
        {"-1", false, 0}, {" 5", false, 0}, {"+5", false, 0}, {"123456789", true, 123456789u} };
    int fails = 0;
    for (unsigned i = 0; i < sizeof t / sizeof t[0]; i++) {
        uint32_t v = 12345u; bool ok = parse_u32(t[i].s, &v);
        if (ok != t[i].ok || (ok && v != t[i].v)) { printf("FAIL \"%s\": got ok=%d v=%lu\n", t[i].s, ok, (unsigned long)v); fails++; }
    }
    printf("%d failures\n", fails); return fails != 0;
}
