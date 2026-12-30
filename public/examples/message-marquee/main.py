# Message marquee: four 8x8 light matrices make one 32x8 sign.
# Knob = speed. "Next message" = the next text, with a chirp. "Mode" = text, rain or bouncing bars.
# Each matrix has its own select line, so they share clock and data without being chained.
from machine import Pin, SPI, ADC, PWM
import framebuf, time
import max7219

spi = SPI(0, baudrate=10_000_000, sck=Pin(2), mosi=Pin(3))
mats = [max7219.Matrix8x8(spi, Pin(n), 1) for n in (5, 6, 7, 8)]
for m in mats:
    m.brightness(4)
knob = ADC(26)
next_btn = Pin(14, Pin.IN, Pin.PULL_UP)
mode_btn = Pin(15, Pin.IN, Pin.PULL_UP)
beeper = PWM(Pin(16))
beeper.duty_u16(0)

MESSAGES = ("HELLO, MAKER", "SOLDERED BY HAND", "TURN THE KNOB", "32 x 8 LIGHTS")
seed = 7


def rnd(n):
    global seed
    seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF
    return (seed >> 16) % n


def show():
    # byte i of each row is the 8 columns of matrix i
    for i, m in enumerate(mats):
        for y in range(8):
            m.buffer[y] = sign_bytes[y * 4 + i]
        m.show()


def beep(freq, ms):
    beeper.freq(freq)
    beeper.duty_u16(20000)
    time.sleep_ms(ms)
    beeper.duty_u16(0)


sign_bytes = bytearray(32)
sign = framebuf.FrameBuffer(sign_bytes, 32, 8, framebuf.MONO_HLSB)
msg = 0
mode = 0
x = 32
drops = []
bars = [rnd(8) for _ in range(8)]
was_next = was_mode = 1
beep(880, 40)
beep(1320, 60)

while True:
    n, md = next_btn.value(), mode_btn.value()
    if was_next and not n:
        msg = (msg + 1) % len(MESSAGES)
        x = 32
        beep(1200, 30)
        beep(1600, 30)
    if was_mode and not md:
        mode = (mode + 1) % 3
        beep(600, 50)
    was_next, was_mode = n, md

    speed = knob.read_u16() / 65535          # 0 slow .. 1 fast
    sign.fill(0)
    if mode == 0:
        text = MESSAGES[msg]
        sign.text(text, x, 0, 1)
        x -= 1
        if x < -8 * len(text):
            x = 32
            beep(440, 20)
    elif mode == 1:
        for _ in range(2):
            drops.append([rnd(32), 0])
        for d in drops:
            sign.vline(d[0], d[1] - 2, 3, 1)      # a drop with a short tail
            d[1] += 1
        drops = [d for d in drops if d[1] < 10]
    else:
        for i in range(8):
            bars[i] = max(0, min(8, bars[i] + rnd(3) - 1))
            sign.fill_rect(i * 4, 8 - bars[i], 3, bars[i], 1)
    show()
    time.sleep_ms(int(120 - 100 * speed))
