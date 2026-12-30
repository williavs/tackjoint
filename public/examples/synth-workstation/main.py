# Synth workstation: 8-key playable desk synthesizer for Raspberry Pi Pico (MicroPython).
# Play the 8-note C major keyboard, cycle 4 synth patches, latch notes with Hold,
# run the chord Arpeggiator, and shape octave, tempo and waveform across 5 live displays.
from machine import Pin, I2C, SPI, ADC, PWM
from i2c_lcd import I2cLcd
import framebuf, math, neopixel, ssd1306, tm1637, max7219, time

DEMO_AFTER_MS = 2500

i2c = I2C(0, scl=Pin(9), sda=Pin(8), freq=400000)
lcd = I2cLcd(i2c, 0x27, 2, 16)
oled = ssd1306.SSD1306_I2C(128, 64, i2c)
spi = SPI(1, baudrate=10_000_000, sck=Pin(10), mosi=Pin(11))
mats = [max7219.Matrix8x8(spi, Pin(12), 1), max7219.Matrix8x8(spi, Pin(13), 1)]
for m in mats:
    m.brightness(5)
digits = tm1637.TM1637(clk=Pin(14), dio=Pin(15))
note_bar = neopixel.NeoPixel(Pin(5), 8)
arp_bar = neopixel.NeoPixel(Pin(6), 8)

voice = PWM(Pin(16))
voice.duty_u16(0)
gate_led = Pin(7, Pin.OUT, value=0)

arp_sw = Pin(0, Pin.IN, Pin.PULL_UP)
hold_sw = Pin(1, Pin.IN, Pin.PULL_UP)
patch_btn = Pin(4, Pin.IN, Pin.PULL_UP)
key_pins = [Pin(p, Pin.IN, Pin.PULL_UP) for p in (2, 3, 22, 21, 20, 19, 18, 17)]

wave_adc = ADC(26)
rate_adc = ADC(27)
oct_adc = ADC(28)

NOTE_NAMES = ("C", "D", "E", "F", "G", "A", "B", "C")
BASE_HZ = (262, 294, 330, 349, 392, 440, 494, 523)
KEY_COLS = ((235, 45, 35), (240, 130, 20), (230, 210, 20), (35, 215, 70), (20, 205, 190), (35, 125, 245), (145, 65, 245), (235, 55, 180))
PATCHES = ("LEAD", "BASS", "CHORD", "BELL")
WAVES = ("SINE", "TRI ", "SAW ", "PULS")
ARP_STEPS = (0, 2, 4, 7)
DEMO_NOTES = (0, 2, 4, 7, 4, 2, 5, 4)

spec_buf = bytearray(16)
spec_fb = framebuf.FrameBuffer(spec_buf, 16, 8, framebuf.MONO_HLSB)

patch_idx = 0
latched_key = -1
arp_step = 0
demo_mode = False
demo_idx = 0
had_input = False
phase = 0
shown_l0 = ""
shown_l1 = ""
shown_dig = ""
cur_hz = 0
cur_duty = 0
chime_until = 0
chime_hz = 0

t_boot = last_step = last_ui = time.ticks_ms()
was_patch = 1
was_keys = [1] * 8


def set_voice(hz, duty):
    global cur_hz, cur_duty
    if hz <= 0 or duty <= 0:
        if cur_duty != 0:
            voice.duty_u16(0)
            cur_duty = 0
            cur_hz = 0
        return
    if hz != cur_hz:
        voice.freq(hz)
        cur_hz = hz
    if duty != cur_duty:
        voice.duty_u16(duty)
        cur_duty = duty


def write_lcd(l0, l1):
    global shown_l0, shown_l1
    s0 = (l0 + "                ")[:16]
    s1 = (l1 + "                ")[:16]
    if s0 != shown_l0:
        lcd.move_to(0, 0)
        lcd.putstr(s0)
        shown_l0 = s0
    if s1 != shown_l1:
        lcd.move_to(0, 1)
        lcd.putstr(s1)
        shown_l1 = s1


def write_digits(txt):
    global shown_dig
    s = (txt + "    ")[:4]
    if s != shown_dig:
        digits.show(s)
        shown_dig = s


def wave_y(x, w_idx, amp, ph):
    t = ((x * 3 + ph) & 63) / 64.0
    if w_idx == 0:
        v = math.sin(t * 6.28318)
    elif w_idx == 1:
        v = 1.0 - 4.0 * abs(t - 0.5)
    elif w_idx == 2:
        v = 2.0 * t - 1.0
    else:
        v = 1.0 if t < 0.35 else -1.0
    return int(37 - v * amp)


def draw_scope(w_idx, active, hz, oct_num):
    oled.fill(0)
    oled.text(PATCHES[patch_idx], 0, 0, 1)
    oled.text(WAVES[w_idx], 46, 0, 1)
    oled.text("O%d" % oct_num, 92, 0, 1)
    oled.hline(0, 10, 128, 1)
    amp = 18 if active else 5
    py = wave_y(0, w_idx, amp, phase)
    for x in range(4, 128, 4):
        ny = wave_y(x, w_idx, amp, phase)
        oled.line(x - 4, py, x, ny, 1)
        py = ny
    if active and hz > 0:
        bar_w = min(124, max(8, (hz - 120) // 7))
        oled.fill_rect(2, 58, bar_w, 4, 1)
    else:
        oled.hline(0, 60, 128, 1)
    oled.show()


def draw_spectrum(key_idx, w_idx, active):
    spec_fb.fill(0)
    center = (key_idx * 2 + 1) if key_idx >= 0 else 7
    richness = w_idx + 1
    for col in range(16):
        if active:
            dist = abs(col - center)
            base = max(1, 8 - dist * 2 + ((col + phase // 4) % richness) - 1)
            h = min(8, max(1, base))
        else:
            h = 1 + ((col + phase // 8) % 2)
        spec_fb.vline(col, 8 - h, h, 1)
    for i, m in enumerate(mats):
        for y in range(8):
            m.buffer[y] = spec_buf[y * 2 + i]
        m.show()


def update_bars(key_idx, arp_on, step_i):
    for i in range(8):
        if i == key_idx:
            note_bar[i] = KEY_COLS[i]
        elif key_idx >= 0 and abs(i - key_idx) == 1:
            c = KEY_COLS[key_idx]
            note_bar[i] = (c[0] // 8, c[1] // 8, c[2] // 8)
        else:
            note_bar[i] = (0, 0, 12) if demo_mode and i == (step_i % 8) else (0, 0, 0)
    note_bar.write()

    for i in range(8):
        if arp_on or demo_mode:
            arp_bar[i] = (25, 200, 140) if i == (step_i % 8) else ((8, 30, 25) if i <= (step_i % 8) else (0, 0, 0))
        elif key_idx >= 0:
            arp_bar[i] = (40, 120, 230) if i <= key_idx else (0, 0, 0)
        else:
            arp_bar[i] = (0, 0, 0)
    arp_bar.write()


def read_knobs():
    ov = oct_adc.read_u16() / 65535.0
    rv = rate_adc.read_u16() / 65535.0
    wv = wave_adc.read_u16() / 65535.0
    oct_num = 3 if ov < 0.33 else (4 if ov < 0.67 else 5)
    bpm = 90 + int(rv * 150)
    w_idx = min(3, int(wv * 3.99))
    return oct_num, bpm, w_idx


oct_n0, bpm0, w0 = read_knobs()
write_lcd("P1:LEAD   LIVE", "READY  OCT:%d" % oct_n0)
write_digits("b%3d" % bpm0)
draw_scope(w0, False, 0, oct_n0)
draw_spectrum(-1, w0, False)
update_bars(-1, False, 0)

while True:
    now = time.ticks_ms()
    arp_on = arp_sw.value() == 0
    hold_on = hold_sw.value() == 0
    oct_num, bpm, w_idx = read_knobs()

    pv = patch_btn.value()
    p_edge = was_patch and not pv
    was_patch = pv

    pressed = -1
    k_edge = False
    for i, kp in enumerate(key_pins):
        kv = kp.value()
        if was_keys[i] and not kv:
            k_edge = True
        was_keys[i] = kv
        if not kv:
            pressed = i

    if p_edge or k_edge or arp_on or hold_on:
        if not had_input and (p_edge or k_edge or arp_on or hold_on):
            had_input = True
            demo_mode = False

    if p_edge:
        patch_idx = (patch_idx + 1) % 4
        chime_hz = 660 + patch_idx * 140
        chime_until = time.ticks_add(now, 90)
        print("patch:%s" % PATCHES[patch_idx])

    if not hold_on:
        latched_key = -1
    elif pressed >= 0:
        latched_key = pressed

    if not had_input and not demo_mode and time.ticks_diff(now, t_boot) >= DEMO_AFTER_MS:
        demo_mode = True
        last_step = now
        demo_idx = 0

    step_ms = max(110, 60000 // (bpm * 2))
    if time.ticks_diff(now, last_step) >= step_ms:
        last_step = now
        arp_step = (arp_step + 1) % 8
        if demo_mode:
            demo_idx = (demo_idx + 1) % len(DEMO_NOTES)

    root_key = pressed if pressed >= 0 else latched_key
    active_key = -1
    hz = 0

    if demo_mode:
        active_key = DEMO_NOTES[demo_idx]
        hz = BASE_HZ[active_key]
    elif root_key >= 0 or arp_on:
        base_k = root_key if root_key >= 0 else 0
        offset = ARP_STEPS[arp_step % 4] if (arp_on or patch_idx == 2) else 0
        deg = base_k + offset
        active_key = deg % 8
        extra_oct = deg // 8
        mult = 0.5 if oct_num == 3 else (1.0 if oct_num == 4 else 2.0)
        if patch_idx == 1:
            mult *= 0.5
        elif patch_idx == 3 and (arp_step & 1):
            mult *= 2.0
        hz = int(BASE_HZ[active_key] * mult * (2 ** extra_oct))

    duty = (14000, 20000, 26000, 10000)[w_idx]
    if time.ticks_diff(chime_until, now) > 0:
        set_voice(chime_hz, 20000)
        gate_led.value(1)
    elif hz > 0:
        gate_on = True if not (arp_on or demo_mode) else ((time.ticks_diff(now, last_step) * 4) < step_ms * 3)
        set_voice(hz if gate_on else 0, duty if gate_on else 0)
        gate_led.value(1 if gate_on else 0)
    else:
        set_voice(0, 0)
        gate_led.value(0)

    if time.ticks_diff(now, last_ui) >= 75:
        last_ui = now
        phase = (phase + (10 if hz > 0 else 3)) & 63
        mode_tag = "DEMO" if demo_mode else ("ARP " if arp_on else ("HOLD" if hold_on else "LIVE"))
        l0 = "P%d:%-6s %s" % (patch_idx + 1, PATCHES[patch_idx], mode_tag)
        if hz > 0 and active_key >= 0:
            n_oct = oct_num + (1 if active_key == 7 else 0)
            l1 = "%s%d %4dHz %s" % (NOTE_NAMES[active_key], n_oct, hz, WAVES[w_idx])
            write_digits("%4d" % min(9999, hz))
        else:
            l1 = "READY  OCT:%d %s" % (oct_num, WAVES[w_idx][:3])
            write_digits("b%3d" % bpm)
        write_lcd(l0, l1)
        draw_scope(w_idx, hz > 0, hz, oct_num)
        draw_spectrum(active_key, w_idx, hz > 0)
        update_bars(active_key, arp_on, arp_step)

    time.sleep_ms(20)
