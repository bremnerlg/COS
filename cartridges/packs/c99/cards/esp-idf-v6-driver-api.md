# ESP-IDF v6.1 driver API cheat sheet (every snippet compile-checked against the installed v6.1 headers)
Old v4.x APIs (i2c_cmd_link_create, adc1_get_raw, timer_group "timer_init", legacy RMT) are removed or deprecated.
Always check return values with ESP_ERROR_CHECK(...). Headers: driver/*.h, esp_adc/*.h.

## GPIO output, input, interrupt (driver/gpio.h)
```c
gpio_config_t out = { .pin_bit_mask = 1ULL << GPIO_NUM_5, .mode = GPIO_MODE_OUTPUT, .pull_up_en = GPIO_PULLUP_DISABLE,
                      .pull_down_en = GPIO_PULLDOWN_DISABLE, .intr_type = GPIO_INTR_DISABLE };
ESP_ERROR_CHECK(gpio_config(&out));
ESP_ERROR_CHECK(gpio_set_level(GPIO_NUM_5, 1));            /* gpio_get_level(GPIO_NUM_0) reads */
gpio_config_t in = { .pin_bit_mask = 1ULL << GPIO_NUM_0, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE,
                     .pull_down_en = GPIO_PULLDOWN_DISABLE, .intr_type = GPIO_INTR_NEGEDGE };
ESP_ERROR_CHECK(gpio_config(&in));
ESP_ERROR_CHECK(gpio_install_isr_service(0));
ESP_ERROR_CHECK(gpio_isr_handler_add(GPIO_NUM_0, button_isr, (void *)(uintptr_t)GPIO_NUM_0));
static void IRAM_ATTR button_isr(void *arg) {               /* ISR: no printf, no blocking */
    uint32_t pin = (uint32_t)(uintptr_t)arg; BaseType_t woken = pdFALSE;
    xQueueSendFromISR(evt_q, &pin, &woken); portYIELD_FROM_ISR(woken); }
```

## I2C master, new driver (driver/i2c_master.h)
```c
i2c_master_bus_config_t bus_cfg = { .i2c_port = I2C_NUM_0, .sda_io_num = GPIO_NUM_21, .scl_io_num = GPIO_NUM_22,
    .clk_source = I2C_CLK_SRC_DEFAULT, .glitch_ignore_cnt = 7, .flags.enable_internal_pullup = true };
i2c_master_bus_handle_t bus;   ESP_ERROR_CHECK(i2c_new_master_bus(&bus_cfg, &bus));
i2c_device_config_t dev_cfg = { .dev_addr_length = I2C_ADDR_BIT_LEN_7, .device_address = 0x68, .scl_speed_hz = 400000 };
i2c_master_dev_handle_t dev;   ESP_ERROR_CHECK(i2c_master_bus_add_device(bus, &dev_cfg, &dev));
uint8_t reg = 0x75, val;       /* write register address, then read: */
ESP_ERROR_CHECK(i2c_master_transmit_receive(dev, &reg, 1, &val, 1, 100 /* timeout ms */));
/* also: i2c_master_transmit(dev, buf, len, ms), i2c_master_receive(dev, buf, len, ms), i2c_master_probe(bus, addr, ms) */
```
Internal pull-ups are weak (tens of kOhm): for 400 kHz use external 2.2k-4.7k pull-ups.

## ADC one-shot (esp_adc/adc_oneshot.h)
```c
adc_oneshot_unit_handle_t adc;  adc_oneshot_unit_init_cfg_t ucfg = { .unit_id = ADC_UNIT_1 };
ESP_ERROR_CHECK(adc_oneshot_new_unit(&ucfg, &adc));
adc_oneshot_chan_cfg_t ch = { .atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_DEFAULT };
ESP_ERROR_CHECK(adc_oneshot_config_channel(adc, ADC_CHANNEL_6, &ch));   /* ESP32: ADC1 channel 6 = GPIO34 (soc/adc_channel.h) */
int raw;  ESP_ERROR_CHECK(adc_oneshot_read(adc, ADC_CHANNEL_6, &raw));
```
ESP32 effective input ranges (esp32-wroom-32 datasheet PDF p.24): DB_0 100-950 mV, DB_2_5 100-1250 mV,
DB_6 150-1750 mV, DB_12 150-2450 mV (+-60 mV). Above ~2450 mV the reading is not accurate.
For millivolts use the calibration API in esp_adc/adc_cali.h / adc_cali_scheme.h. ADC2 is unusable while Wi-Fi runs.

## General-purpose timer with alarm (driver/gptimer.h)
```c
gptimer_handle_t tmr;
gptimer_config_t tcfg = { .clk_src = GPTIMER_CLK_SRC_DEFAULT, .direction = GPTIMER_COUNT_UP, .resolution_hz = 1000000 };
ESP_ERROR_CHECK(gptimer_new_timer(&tcfg, &tmr));
gptimer_event_callbacks_t cbs = { .on_alarm = on_alarm };          /* bool on_alarm(gptimer_handle_t,
ESP_ERROR_CHECK(gptimer_register_event_callbacks(tmr, &cbs, NULL));    const gptimer_alarm_event_data_t *, void *) */
gptimer_alarm_config_t al = { .alarm_count = 1000000, .reload_count = 0, .flags.auto_reload_on_alarm = true };
ESP_ERROR_CHECK(gptimer_set_alarm_action(tmr, &al));
ESP_ERROR_CHECK(gptimer_enable(tmr));  ESP_ERROR_CHECK(gptimer_start(tmr));     /* 1 s period at 1 MHz */
```
For simple periodic callbacks without hardware timers use esp_timer (esp_timer_create / esp_timer_start_periodic).

## LEDC PWM (driver/ledc.h)
```c
ledc_timer_config_t lt = { .speed_mode = LEDC_LOW_SPEED_MODE, .duty_resolution = LEDC_TIMER_13_BIT,
                           .timer_num = LEDC_TIMER_0, .freq_hz = 5000, .clk_cfg = LEDC_AUTO_CLK };
ESP_ERROR_CHECK(ledc_timer_config(&lt));
ledc_channel_config_t lc = { .speed_mode = LEDC_LOW_SPEED_MODE, .channel = LEDC_CHANNEL_0, .timer_sel = LEDC_TIMER_0,
                             .intr_type = LEDC_INTR_DISABLE, .gpio_num = 18, .duty = 0, .hpoint = 0 };
ESP_ERROR_CHECK(ledc_channel_config(&lc));
ESP_ERROR_CHECK(ledc_set_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, 4096));   /* 4096 / 2^13 = 50 % */
ESP_ERROR_CHECK(ledc_update_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0));
```

## UART (driver/uart.h)
```c
uart_config_t u = { .baud_rate = 115200, .data_bits = UART_DATA_8_BITS, .parity = UART_PARITY_DISABLE,
                    .stop_bits = UART_STOP_BITS_1, .flow_ctrl = UART_HW_FLOWCTRL_DISABLE, .source_clk = UART_SCLK_DEFAULT };
ESP_ERROR_CHECK(uart_driver_install(UART_NUM_1, 2048 /* rx buf */, 0, 0, NULL, 0));
ESP_ERROR_CHECK(uart_param_config(UART_NUM_1, &u));
ESP_ERROR_CHECK(uart_set_pin(UART_NUM_1, 17 /* TX */, 16 /* RX */, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE));
uart_write_bytes(UART_NUM_1, "hi\n", 3);
int n = uart_read_bytes(UART_NUM_1, buf, sizeof buf, pdMS_TO_TICKS(100));
```

## SPI master (driver/spi_master.h)
```c
spi_bus_config_t sb = { .mosi_io_num = 23, .miso_io_num = 19, .sclk_io_num = 18, .quadwp_io_num = -1,
                        .quadhd_io_num = -1, .max_transfer_sz = 64 };
ESP_ERROR_CHECK(spi_bus_initialize(SPI2_HOST, &sb, SPI_DMA_CH_AUTO));
spi_device_interface_config_t sd = { .clock_speed_hz = 1000000, .mode = 0, .spics_io_num = 5, .queue_size = 4 };
spi_device_handle_t spi;  ESP_ERROR_CHECK(spi_bus_add_device(SPI2_HOST, &sd, &spi));
spi_transaction_t t = { .length = 16 /* BITS */, .tx_buffer = txb, .rx_buffer = rxb };
ESP_ERROR_CHECK(spi_device_transmit(spi, &t));
```

## FreeRTOS on ESP-IDF, logging, timing
- `xTaskCreate(fn, "name", 4096 /* stack in BYTES on ESP-IDF */, arg, 5, &handle);` `xTaskCreatePinnedToCore(..., core)`.
- `vTaskDelay(pdMS_TO_TICKS(10));` queues: `xQueueCreate(8, sizeof(T))`, `xQueueSend/Receive(q, &v, ticks)`,
  `xQueueSendFromISR(q, &v, &woken)` + `portYIELD_FROM_ISR(woken)` in ISRs.
- Critical sections: `static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED; portENTER_CRITICAL(&mux); ... portEXIT_CRITICAL(&mux);`
- `ESP_LOGI(TAG, "x=%d", x);` (also ESP_LOGE/W/D), `esp_timer_get_time()` = microseconds since boot (int64_t).
- `nvs_flash_init()` before Wi-Fi/NVS use. ISR functions and data they touch: IRAM_ATTR / DRAM_ATTR.
