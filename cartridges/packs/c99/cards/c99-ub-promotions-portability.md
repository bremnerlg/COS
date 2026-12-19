# C99: integer promotions, undefined behaviour, portability (claims verified with gcc + UBSan)

## Integer promotions and the usual arithmetic conversions (C99 6.3.1.1, 6.3.1.8; kb_search module c99)
- Every operand narrower than int (char, signed/unsigned char, short, uint8_t, uint16_t, bit-fields) is
  converted to int (if int can hold all its values) before arithmetic. So `(uint8_t)250 + (uint8_t)10`
  is the int 260 (no wrap to 4), and sizeof(a + b) == sizeof(int).
- Then, if one operand is unsigned int and the other int, the int is converted to unsigned:
  `-1 < 1u` is FALSE (-1 becomes UINT_MAX). `-1 < (long)1u` is true. Compare signed and unsigned only after a cast.
- TRAP: `uint16_t a = 65535, b = 65535; a * b` multiplies two ints: 65535 * 65535 overflows int: undefined
  behaviour (UBSan: "signed integer overflow"). Write `(uint32_t)a * b`.
- `~x` on a uint8_t is computed in int: `~(uint8_t)0x80` == -129; cast back: `(uint8_t)~x` == 0x7F.
- Unsigned arithmetic wraps modulo 2^N (defined): `0u - 1u == UINT_MAX`.

## Undefined behaviour (anything may happen; the optimizer assumes it never does)
- Signed integer overflow (+, -, *, ++, INT_MIN / -1, INT_MIN % -1, -INT_MIN).
- Shifting by a negative amount or by >= the width of the promoted type (`1 << 32` with 32-bit int).
- Left-shifting a negative value, or shifting a 1 into (or past) the sign bit of int, e.g. `3 << 30` with 32-bit int
  (shift unsigned values instead: `3u << 30`).
- Division or remainder by zero.
- Reading an uninitialised automatic variable; using a pointer to an object whose lifetime ended.
- Out-of-bounds array access or pointer arithmetic beyond one past the end; dereferencing NULL.
- Modifying an object twice (or reading and modifying it) without a sequence point: `i = i++ + 1;`, `a[i] = i++;`.
- Accessing an object through an incompatible pointer type (strict aliasing): use memcpy or a union to reinterpret.
- Modifying a string literal; using the value of a function that ended without `return` (non-void).
- Converting an out-of-range floating value to an integer type.

## Implementation-defined (documented by the compiler, not portable)
- Whether plain `char` is signed; the result of right-shifting a negative value; converting an out-of-range
  value to a SIGNED integer type; sizes of int/long/pointers (use <stdint.h> exact-width types for hardware).

## C99 vs later standards (gcc -std=c99 -Wpedantic flags these)
Not in C99 (C11+): `_Static_assert`/`static_assert`, anonymous structs/unions, `_Generic`, `_Alignas`/`_Alignof`,
`<stdatomic.h>`, `<threads.h>`, `_Noreturn`, `gets` removal. In C99: `//` comments, `<stdint.h>`, `<stdbool.h>`,
`<inttypes.h>`, designated initializers, compound literals, `inline`, VLAs (avoid on embedded), mixed declarations,
`long long`, `restrict`, `snprintf`, `__func__`, flexible array members.

## printf / scanf with fixed-width types (<inttypes.h>)
`printf("%" PRIu32 " %" PRId64 " 0x%08" PRIX32 "\n", u32, i64, reg);` and `%zu` for size_t.
Without <inttypes.h>, cast: `printf("%lu", (unsigned long)u32)`.

## volatile, atomics and ISRs
- `volatile` forces every access to happen (memory-mapped registers, variables shared with an ISR), but does NOT
  make read-modify-write atomic or order other memory accesses. Protect shared multi-byte data with a critical
  section (ESP-IDF: portENTER_CRITICAL(&mux) / portEXIT_CRITICAL(&mux)) or disable interrupts.
- Write hardware masks with unsigned constants: `(1u << n)`, `UINT32_C(0x80000000)`.

## Verified examples
```c
uint32_t r = (uint32_t)a * b;              /* no int overflow for uint16_t a, b */
int32_t  s = (int32_t)((int64_t)x + y);    /* widen before adding when overflow is possible, then check range */
bool     neg_lt = (long long)i < (long long)u;   /* safe signed/unsigned compare */
```
Check any snippet with verify (compiles strict C99, runs with UBSan/ASan when it has main()).
