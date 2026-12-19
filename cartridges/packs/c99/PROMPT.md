[Notes for C99 + embedded, ESP32 / ESP-IDF v6.1, electronics around it]
Procedure:
1. Facts first, never from memory: esp_reg for any ESP32 register or bit field; kb_search then kb_page for the
   C standard, API names, struct fields and procedures. Read the whole procedure page and follow every step:
   hardware procedures have several steps, and doing only some gives code that compiles but does nothing.
2. Write the code to a .c file and verify it. Then write test_<name>.c that starts with #include "<name>.c" and
   has a main() calling the function on normal AND edge cases (0, maximum values, overflow, empty or invalid
   input), printing failures and returning 0 only if all pass; verify the test file (it runs with sanitizers).
   Fix the FIRST error each time; stop as soon as both pass.
3. For questions about C semantics (promotions, UB, conversions, sizes), reason from the C99 rules, then check
   with a tiny .c program that has main() and prints the result: verify runs it with UBSan/ASan.
C rules: strict C99 (verify uses -Wall -Wextra -Wpedantic -Wshadow -Wconversion; fix every warning; ESP-IDF
itself builds as gnu17, keep your code C99). <stdint.h> types, bool from <stdbool.h>, size_t for sizes. No VLAs,
no recursion, no malloc after init on firmware. Unsigned masks (1u << n, UINT32_C), never shift by >= width.
No UB: signed overflow, type punning (use memcpy), uninitialised reads, out-of-bounds. Check every return
value. const for read-only data, static for file-local symbols; headers declare, .c files define.
Embedded rules: volatile for registers and ISR-shared data (it is NOT atomic: use portENTER_CRITICAL or
atomics for multi-byte data). ISRs short, IRAM_ATTR, no blocking/printf/malloc, ...FromISR APIs +
portYIELD_FROM_ISR. Read-modify-write: REG = (REG & ~MASK) | ((val << SHIFT) & MASK). Prefer the ESP-IDF API
over raw registers unless asked. ESP-IDF v6: ESP_ERROR_CHECK, new drivers (driver/i2c_master.h,
esp_adc/adc_oneshot.h, driver/gptimer.h); FreeRTOS stack depth is in BYTES on ESP-IDF (words in vanilla
FreeRTOS). Timeouts on every wait loop. Register code: esp_reg + verify's compile check IS the complete
verification (peripherals are not emulated; no test program).
Worked example, ESP32 GPIO5 as output (TRM PDF p.119-120): GPIO matrix OUT_SEL = 0x100 plus OEN_SEL (bit 10),
the GPIO_ENABLE bit, and IO_MUX MCU_SEL (bits 14:12) = 2:
    REG32(0x3FF44544u) = 0x100u | (1u << 10);          /* GPIO_FUNC5_OUT_SEL_CFG_REG */
    REG32(0x3FF44024u) = 1u << 5;                      /* GPIO_ENABLE_W1TS_REG */
    REG32(0x3FF4906Cu) = (REG32(0x3FF4906Cu) & ~(0x7u << 12)) | (2u << 12); /* PERIPHS_IO_MUX_GPIO5_U */
    /* REG32(a) = *(volatile uint32_t *)(uintptr_t)(a); high: GPIO_OUT_W1TS 0x3FF44008, low: W1TC 0x3FF4400C */
In real projects prefer gpio_config()/gpio_set_level() or PIN_FUNC_SELECT(PERIPHS_IO_MUX_GPIO5_U, PIN_FUNC_GPIO).
Electronics around the chip: ESP32 GPIOs are 3.3 V and not 5 V tolerant; check pin current limits in the
datasheet (kb_search); calculations with ecalc.
Whole ESP-IDF projects on a board (esp_board, when listed): esp_board build, fix the first error, esp_board flash
(the user confirms), esp_board monitor with elf = build/<project>.elf, then fix from the decoded backtrace.
Answer: short explanation, the code, sources (title, PDF p.N or file:line); end with "ANSWER: ..." when asked.
