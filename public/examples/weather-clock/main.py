# Desk weather clock: time, climate and a temperature trend on a small OLED,
# an 8-light bar that shows the temperature, dimmed by the room light.
# Back / Next buttons change the page. Drivers: ssd1306, bme280 (float), ds1307 (DS3231 uses the same time registers).
from machine import Pin, I2C, ADC
import framebuf, neopixel, time
import ssd1306, bme280, ds1307

i2c = I2C(0, scl=Pin(7), sda=Pin(6), freq=400000)
oled = ssd1306.SSD1306_I2C(128, 64, i2c)
air = bme280.BME280(i2c=i2c, address=0x76)
clock = ds1307.DS1307(i2c)
bar = neopixel.NeoPixel(Pin(12), 8)
back = Pin(13, Pin.IN, Pin.PULL_UP)
nxt = Pin(9, Pin.IN, Pin.PULL_UP)
light = ADC(Pin(1))

MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
PAGES = 3
page = 0
history = []          # one temperature a second, newest last
glyph = framebuf.FrameBuffer(bytearray(8), 8, 8, framebuf.MONO_HLSB)


def big(text, x, y, scale):
    # the 8x8 font, drawn `scale` times larger
    for ch in text:
        glyph.fill(0)
        glyph.text(ch, 0, 0, 1)
        for gy in range(8):
            for gx in range(8):
                if glyph.pixel(gx, gy):
                    oled.fill_rect(x + gx * scale, y + gy * scale, scale, scale, 1)
        x += 8 * scale


def dots():
    for i in range(PAGES):
        if i == page:
            oled.fill_rect(104 + i * 8, 58, 5, 5, 1)
        else:
            oled.rect(104 + i * 8, 58, 5, 5, 1)


def show_clock(t):
    y, mo, d, _, h, mi, s = t[:7]
    big("%02d:%02d" % (h, mi), 4, 4, 3)
    oled.fill_rect(4, 32, s * 2, 3, 1)          # the seconds, as a growing line
    oled.text("%d %s %d" % (d, MONTHS[mo - 1], y), 4, 42)


def show_climate(temp, hpa, rh):
    big("%.1fC" % temp, 4, 4, 3)
    oled.text("%d%% humidity" % rh, 4, 34)
    oled.text("%d hPa" % hpa, 4, 46)


def show_trend():
    oled.text("last %ds" % len(history), 0, 0)
    if not history:
        return
    lo, hi = min(history), max(history)
    oled.text("%.1f" % hi, 88, 0)
    span = max(hi - lo, 1.0)
    lo = (lo + hi - span) / 2
    for i, v in enumerate(history):
        oled.vline(i, 54 - int((v - lo) / span * 40), 2, 1)
    oled.hline(0, 56, len(history), 1)


def light_bar(temp, room):
    # 15 C lights one, 29 C lights all eight; blue when cool, red when warm
    n = max(1, min(8, round((temp - 15) / 2) + 1))
    level = 0.3 + 0.7 * room
    for i in range(8):
        if i < n:
            warm = i / 7
            bar[i] = (int(255 * warm * level), int(60 * level), int(255 * (1 - warm) * level))
        else:
            bar[i] = (0, 0, 0)
    bar.write()


was_back = was_next = 1
last_sample = time.ticks_ms() - 1000
while True:
    b, n = back.value(), nxt.value()
    if was_next and not n:
        page = (page + 1) % PAGES
        print("page", page)
    if was_back and not b:
        page = (page - 1) % PAGES
        print("page", page)
    was_back, was_next = b, n

    temp, pa, rh = air.read_compensated_data()
    if time.ticks_diff(time.ticks_ms(), last_sample) >= 1000:
        last_sample = time.ticks_ms()
        history.append(temp)
        if len(history) > 128:
            history.pop(0)
    room = light.read_u16() / 65535
    oled.contrast(int(40 + 215 * room))
    light_bar(temp, room)

    oled.fill(0)
    if page == 0:
        show_clock(clock.datetime())
    elif page == 1:
        show_climate(temp, pa / 100, rh)
    else:
        show_trend()
    dots()
    oled.show()
    time.sleep_ms(50)
