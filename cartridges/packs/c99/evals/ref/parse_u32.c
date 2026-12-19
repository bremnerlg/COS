#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
bool parse_u32(const char *s, uint32_t *out)
{
    uint32_t v = 0;
    if (s == NULL || *s == '\0') return false;
    for (; *s; s++) {
        if (*s < '0' || *s > '9') return false;
        uint32_t d = (uint32_t)(*s - '0');
        if (v > (UINT32_MAX - d) / 10u) return false;
        v = v * 10u + d;
    }
    *out = v;
    return true;
}
